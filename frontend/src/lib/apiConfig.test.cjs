const { test } = require("node:test")
const assert = require("node:assert/strict")
const ts = require("typescript")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const out = ts.transpileModule(readFileSync(join(__dirname, "apiConfig.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const m = { exports: {} }; new Function("exports", "module", out)(m.exports, m)
const { resolveApiConfiguration } = m.exports
const staging = "https://exclusivelife-staging-138e70a865bc.herokuapp.com"

test("Named preview routes API/auth, Socket.io origin, PDF and Team to staging without env", () => {
  assert.deepEqual(resolveApiConfiguration("preview--quotation-generation.lovable.app"), {
    apiOrigin: staging, apiBaseUrl: `${staging}/api`, pdfOrigin: staging, teamApiBaseUrl: `${staging}/api`,
  })
})
test("Preview overrides a configured production API", () => {
  assert.equal(resolveApiConfiguration("preview--quotation-generation.lovable.app", "https://production.example").apiOrigin, staging)
})
test("Exact embedded editor hostname routes every service to staging with or without env", () => {
  for (const environment of [undefined, "", "https://production.example"]) {
    assert.deepEqual(resolveApiConfiguration("6e9c9db2-5106-42d1-9189-e6c560ce8768.lovableproject.com", environment), {
      apiOrigin: staging, apiBaseUrl: `${staging}/api`, pdfOrigin: staging, teamApiBaseUrl: `${staging}/api`,
    })
  }
})

test("Embedded editor hostname id-preview-- routes every service to staging regardless of env", () => {
  const host = "id-preview--6e9c9db2-5106-42d1-9189-e6c560ce8768.lovable.app";
  const expected = {
    apiOrigin: staging, apiBaseUrl: `${staging}/api`, pdfOrigin: staging, teamApiBaseUrl: `${staging}/api`,
  };
  assert.deepEqual(resolveApiConfiguration(host, undefined), expected);
  assert.deepEqual(resolveApiConfiguration(host, ""), expected);
  assert.deepEqual(resolveApiConfiguration(host, "http://localhost:5002"), expected);
  assert.deepEqual(resolveApiConfiguration(host, "https://production.example"), expected);
})
test("All other hostnames preserve environment origins and existing PDF and Team defaults", () => {
  for (const host of ["quotation-generation.lovable.app", "localhost", "preview--quotation-generation.lovable.app.example.com", "6e9c9db2-5106-42d1-9189-e6c560ce8768.lovableproject.com.example.com", "other.lovableproject.com", ""]) {
    assert.deepEqual(resolveApiConfiguration(host, "https://production.example"), {
      apiOrigin: "https://production.example", apiBaseUrl: "https://production.example/api",
      pdfOrigin: "https://njs.exclusivelife.co.bw", teamApiBaseUrl: "http://localhost:5002/api",
    })
  }
})
test("Other hosts keep localhost fallback without environment configuration", () => {
  assert.equal(resolveApiConfiguration("localhost").apiOrigin, "http://localhost:5002")
  assert.equal(resolveApiConfiguration("quotation-generation.lovable.app", "").apiBaseUrl, "http://localhost:5002/api")
})