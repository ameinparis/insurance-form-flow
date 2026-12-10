const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMonthlyProcessingHandlers } = require("./monthlyProcessing.cjs");
const { invoke, registerFundProcessing } = require("./fundProcessing.cjs");
const { policyClientName } = require("./bulkShared.cjs");

// Fund-level processing must produce exactly what individual processing produces, because it calls the same handlers.
test("invoke captures handler status and body unchanged", async () => {
  const r = await invoke(async (_req, res) => res.status(409).json({ code: "DUPLICATE_MONTH" }), {});
  assert.deepEqual(r, { status: 409, body: { code: "DUPLICATE_MONTH" } });
});
test("fund-level module is wired to the per-policy monthly handlers (no separate calculation)", () => {
  const src = require("node:fs").readFileSync(require.resolve("./fundProcessing.cjs"), "utf8");
  assert.ok(!/monthlyCalculation|Decimal/.test(src), "fund-level processing must not calculate");
  assert.equal(typeof createMonthlyProcessingHandlers, "function");
});

test("central processing displays the conversion's full client name", () => {
  assert.equal(policyClientName({ form: { fullName: "Jane Doe", firstName: "Wrong", surname: "Name" } }), "Jane Doe");
  assert.equal(policyClientName({ form: { firstName: "Jane", surname: "Doe" } }), "Jane Doe");
});

test("central confirmation saves exclusion reasons and processes selected policies through the existing writer", async () => {
  const mongoose = require("mongoose");
  const routes = {};
  const app = { get: (p, ...a) => { routes[p] = a.at(-1); }, post: (p, ...a) => { routes[p] = a.at(-1); } };
  const q = (v) => ({ select() { return this; }, lean: async () => v });
  const writes = [];
  registerFundProcessing({ app, mongoose, authenticateToken: null,
    requireFundingManager: async () => ({ id: "a", name: "Admin" }),
    getPolicy: () => ({ find: () => q([]) }),
    AssetManagerFund: { findById: () => q({ _id: "507f1f77bcf86cd799439011", name: "Prudential", type: "Prudential", status: "Active" }) },
    handlers: { preview: async () => {}, confirm: async (req, res) => { writes.push(req); res.status(201).json({ ok: true }); } } });
  const Exclusion = mongoose.models.PolicyProcessingExclusion;
  const original = Exclusion.insertMany;
  const exclusions = [];
  Exclusion.insertMany = async (docs) => { exclusions.push(...docs); return docs; };
  try {
    const req = { user: {}, params: { fundId: "507f1f77bcf86cd799439011" }, body: { confirmed: true, valuationDate: "2026-12-01",
      items: [{ policyId: "P1", inputHash: "abc" }], exclusions: [{ policyId: "P2", reason: "Client requested later processing" }] } };
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await routes["/api/funds/:fundId/monthly-processing/confirm"](req, res);
    assert.equal(res.code, 201); assert.equal(res.body.counts.processed, 1); assert.equal(res.body.excluded, 1);
    assert.equal(writes.length, 1); assert.equal(writes[0].body.inputHash, "abc");
    assert.equal(exclusions.length, 1); assert.equal(exclusions[0].policyId, "P2");
    assert.equal(exclusions[0].reason, "Client requested later processing"); assert.equal(exclusions[0].processType, "MONTHLY");
  } finally { Exclusion.insertMany = original; }
});

test("central future confirmation is rejected before exclusions or policy writers run", async () => {
  const mongoose = require("mongoose");
  const routes = {};
  const app = { get: (p, ...a) => { routes[p] = a.at(-1); }, post: (p, ...a) => { routes[p] = a.at(-1); } };
  const q = (v) => ({ select() { return this; }, lean: async () => v });
  let writes = 0;
  registerFundProcessing({ app, mongoose, authenticateToken: null,
    requireFundingManager: async () => ({ id: "a", name: "Admin" }),
    getPolicy: () => ({ find: () => q([]) }),
    AssetManagerFund: { findById: () => q({ _id: "507f1f77bcf86cd799439011", name: "Prudential", type: "Prudential", status: "Active" }) },
    handlers: { preview: async () => { writes++; }, confirm: async () => { writes++; } } });
  const req = { user: {}, params: { fundId: "507f1f77bcf86cd799439011" }, body: { confirmed: true, valuationDate: "2099-01-31", items: [], exclusions: [{ policyId: "P1", reason: "Later" }] } };
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await routes["/api/funds/:fundId/monthly-processing/confirm"](req, res);
  assert.equal(res.code, 409); assert.equal(res.body.code, "FUTURE_DATE"); assert.equal(writes, 0);
});
