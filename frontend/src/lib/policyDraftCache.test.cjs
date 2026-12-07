const { test } = require("node:test")
const assert = require("node:assert/strict")
const ts = require("typescript")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const out = ts.transpileModule(readFileSync(join(__dirname, "policyDraftCache.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const m = { exports: {} }; new Function("exports", "module", out)(m.exports, m)
const { createDraftCache, mergeDrafts, slimRecord, canAutosave, keyFor, LEGACY_KEY } = m.exports

const memoryStore = (limit = Infinity) => {
  const data = new Map()
  return {
    data,
    get length() { return data.size },
    key: (i) => Array.from(data.keys())[i] ?? null,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    removeItem: (k) => data.delete(k),
    setItem: (k, v) => { if (String(v).length > limit) { const e = new Error("QuotaExceededError"); e.name = "QuotaExceededError"; throw e } data.set(k, String(v)) },
  }
}
const doc = (data) => JSON.stringify({ id: JSON.stringify({ name: "id.pdf", type: "application/pdf", data }) })
const isDraft = (d) => String(d.status || "draft").toLowerCase() === "draft"

test("quota failure still updates the in-memory list the UI reads", () => {
  const store = memoryStore(10)
  const owner = { userId: "u1", token: "t" }
  const cache = createDraftCache(() => store, () => owner)
  const warn = console.warn; console.warn = () => {}
  cache.write([{ id: "POL-1", status: "PENDING_APPROVAL", form: { documents: doc("x".repeat(500)) } }])
  console.warn = warn
  assert.equal(cache.read()[0].status, "PENDING_APPROVAL")
  assert.match(cache.read()[0].form.documents, /xxxx/, "memory keeps full document data")
})

test("pipeline PENDING_APPROVAL replaces a stale local draft", () => {
  const merged = mergeDrafts(
    [{ id: "POL-1", status: "draft", updatedAt: "2026-12-07T10:00:00Z" }],
    [{ id: "POL-1", status: "PENDING_APPROVAL", assignedToName: "Admin A", updatedAt: "2026-12-07T09:00:00Z" }],
    isDraft,
  )
  assert.equal(merged[0].status, "PENDING_APPROVAL")
  assert.equal(merged[0].assignedToName, "Admin A")
})

test("a slimmed local copy never shadows the server record", () => {
  const merged = mergeDrafts(
    [{ id: "POL-1", status: "draft", _slim: true, updatedAt: "2026-12-08" }],
    [{ id: "POL-1", status: "draft", form: { documents: doc("AAA") }, updatedAt: "2026-12-07" }],
    isDraft,
  )
  assert.equal(merged[0]._slim, undefined)
})

test("localStorage copy is slimmed and marked, memory is not", () => {
  const store = memoryStore()
  const cache = createDraftCache(() => store, () => ({ userId: "u1", token: "t" }))
  cache.write([{ id: "POL-1", form: { documents: doc("BASE64") } }])
  const stored = JSON.parse(store.getItem(keyFor("u1")))
  assert.equal(stored[0]._slim, true)
  assert.doesNotMatch(stored[0].form.documents, /BASE64/)
  assert.match(stored[0].form.documents, /id\.pdf/)
  assert.equal(cache.read()[0]._slim, undefined)
  assert.equal(slimRecord({ id: "a", form: { documents: "{}" } })._slim, undefined)
})

test("cache is isolated per user and cleared on logout", () => {
  const store = memoryStore()
  store.setItem(LEGACY_KEY, "[]")
  const owner = { userId: "u1", token: "t1" }
  const cache = createDraftCache(() => store, () => owner)
  cache.write([{ id: "POL-1" }])
  assert.equal(store.getItem(LEGACY_KEY), null, "unscoped cache removed")
  owner.userId = "u2"; owner.token = "t2"
  assert.deepEqual(cache.read(), [], "another account sees nothing")
  owner.userId = "u1"; owner.token = "t1"
  cache.clear()
  assert.deepEqual(cache.read(), [])
  assert.equal(store.getItem(keyFor("u1")), null)
})

test("no autosave once submit starts or after submission", () => {
  assert.equal(canAutosave("draft", false), true)
  assert.equal(canAutosave("RETURNED", false), true)
  assert.equal(canAutosave("draft", true), false)
  assert.equal(canAutosave("PENDING_APPROVAL", false), false)
  assert.equal(canAutosave("approved", false), false)
})
