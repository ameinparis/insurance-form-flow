const { test } = require("node:test")
const assert = require("node:assert/strict")
const ts = require("typescript")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")

const src = ts.transpileModule(readFileSync(join(__dirname, "usePolicyFunding.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const response = (body, ok = true) => ({ ok, json: async () => body })
const settle = () => new Promise(resolve => setImmediate(resolve))

// Execute the real hook with a small deterministic lifecycle harness; no network or session data.
function harness(fetch) {
  const slots = []
  let cursor = 0
  const pendingEffects = []
  const same = (a, b) => a && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const react = {
    useState(initial) {
      const index = cursor++
      if (!slots[index]) slots[index] = { value: initial }
      return [slots[index].value, value => { slots[index].value = value }]
    },
    useRef(initial) {
      const index = cursor++
      if (!slots[index]) slots[index] = { current: initial }
      return slots[index]
    },
    useCallback(fn, deps) {
      const index = cursor++
      if (!same(slots[index]?.deps, deps)) slots[index] = { value: fn, deps }
      return slots[index].value
    },
    useEffect(fn, deps) {
      const index = cursor++
      if (!same(slots[index]?.deps, deps)) {
        slots[index]?.cleanup?.()
        slots[index] = { deps }
        pendingEffects.push(() => { slots[index].cleanup = fn() })
      }
    },
  }
  const exports = {}
  new Function("require", "exports", "fetch", "localStorage", src)(
    name => name === "react" ? react : { API_BASE_URL: "https://fixture.invalid/api" },
    exports, fetch, { getItem: () => null },
  )
  return {
    render(id) {
      cursor = 0
      const result = exports.usePolicyFunding(id)
      pendingEffects.splice(0).forEach(fn => fn())
      return result
    },
  }
}

test("Unissued policies do not request funding or permit confirmation", async () => {
  let calls = 0
  const h = harness(async () => { calls++; return response({}) })
  const funding = h.render(undefined)
  await assert.rejects(funding.confirm(), /approved client policy/)
  assert.equal(calls, 0)
  assert.equal(funding.data, null)
  assert.equal(funding.loading, false)
})

test("Confirmation uses the policy ID, writes once, then reads back the saved confirmation", async () => {
  const calls = []
  let saved = false
  const h = harness(async (url, options) => {
    calls.push([url, options.method || "GET", options.body])
    if (options.method === "POST") saved = true
    return response(saved ? { status: "confirmed", confirmedBy: "root-admin", confirmedAt: "2026-05-01T12:00:00Z" } : { status: "awaiting", canConfirm: true })
  })
  h.render("policy-A"); await settle()
  await h.render("policy-A").confirm()
  assert.deepEqual(calls.map(c => c[1]), ["GET", "POST", "GET"])
  assert.equal(calls[1][0], "https://fixture.invalid/api/policies/policy-A/funding/confirm")
  assert.equal(calls[1][2], '{"confirmed":true}')
  assert.equal(h.render("policy-A").data.confirmedBy, "root-admin")
})

test("Switching policies cannot expose a previous policy's late funding response", async () => {
  let release
  const h = harness(async url => url.includes("policy-A")
    ? new Promise(resolve => { release = resolve })
    : response({ status: "awaiting", canConfirm: false }))
  h.render("policy-A")
  const switching = h.render("policy-B")
  assert.equal(switching.data, null)
  await settle()
  release(response({ status: "confirmed", confirmedBy: "old-admin" })); await settle()
  assert.equal(h.render("policy-B").data.status, "awaiting")
})

test("A failed confirmation readback clears old data and reports that verification is incomplete", async () => {
  let reads = 0
  const h = harness(async (_url, options) => {
    if (options.method === "POST") return response({ status: "confirmed" })
    reads++
    return reads === 1 ? response({ status: "awaiting", canConfirm: true }) : response({ message: "Read unavailable" }, false)
  })
  h.render("policy-A"); await settle()
  await assert.rejects(h.render("policy-A").confirm(), /saved, but funding status could not be reloaded/)
  const result = h.render("policy-A")
  assert.equal(result.data, null)
  assert.equal(result.error, "Read unavailable")
})

test("An existing confirmation is read back after a rejected duplicate without another success", async () => {
  const h = harness(async (_url, options) => options.method === "POST"
    ? response({ message: "Funds have already been confirmed for this policy" }, false)
    : response({ status: "confirmed", confirmedBy: "original-admin", canConfirm: false }))
  h.render("policy-A"); await settle()
  await assert.rejects(h.render("policy-A").confirm(), /already been confirmed/)
  assert.equal(h.render("policy-A").data.confirmedBy, "original-admin")
})