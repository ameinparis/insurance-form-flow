const { test } = require("node:test");
const assert = require("node:assert/strict");
const { moneyMarketMonthlyCalculation, computeMoneyMarketBatch, createMoneyMarketMonthlyHandlers, validateMonthlyInterest } = require("./moneyMarketMonthly.cjs");
const { computeMonthlyBatch } = require("./monthlyProcessing.cjs");
const q = (v) => ({ select() { return this; }, session() { return this; }, lean: async () => v });
const users = { root: { role: "admin", organisationId: "root" }, advisor: { role: "user", organisationId: "root" }, external: { role: "admin", organisationId: "external" } };
const orgs = { root: { isRootOrganisation: true }, external: { isRootOrganisation: false } };
const User = { findById: (id) => q(users[id]) }, Organisation = { findById: (id) => q(orgs[id]) };
function setup(o = {}) {
  const policy = { id: "p1", clientId: "c1", status: "ACTIVE", form: { selectedFunds: JSON.stringify([{ id: "f1", assetManagerId: "m1" }]),
    funeralPremium: o.premium ?? "20", portfolioAllocations: JSON.stringify({ f1: "30" }) } };
  const fund = { _id: "f1", type: o.type || "Money Market", assetManagerId: "m1", monthlyAdminFeePct: "9" };
  const purchase = { _id: "pu1", purchaseDate: "2026-01-01", unitPrice: "1.00", units: "1000", closingBalance: "1000.00" };
  const funding = { status: o.funding || "confirmed", revision: 1 };
  const fee = o.fee === undefined ? { administrationFeePct: "0.0833" } : o.fee;
  const deposits = [], mm = [];
  const deps = { policy, fundId: "f1", AssetManagerFund: { findById: () => q(fund) }, PolicyFunding: { findOne: () => q(funding) },
    PolicyUnitPurchase: { findOne: () => q(o.noPurchase ? null : purchase) }, PolicyMonthlyBatch: { find: () => q([]) },
    PolicyMarketAdjustment: { find: () => q([]) }, PolicyInterestDeposit: { find: () => q(deposits) },
    PolicyMoneyMarketBatch: { find: () => q(mm) }, FeeConfig: { findOne: () => q(fee) } };
  return { deps, policy, deposits, mm };
}
test("CB1/CB2/CB3 sequence with fee on CB1 and signed units equal to money", () => {
  const c = moneyMarketMonthlyCalculation({ previousClosingBalance: "1000.00", unitsBefore: "1000", interestAmount: "5.00", funeralPremium: "20", allocationPercent: "30", adminFeePercent: "0.0833" });
  assert.equal(c.closingBalance1, "1005.00"); assert.equal(c.funeralPremium, "-6.00"); assert.equal(c.closingBalance2, "999.00");
  assert.equal(c.administrationFee, "-0.84"); assert.equal(c.closingBalance3, "998.16"); // 1005 × 0.0833% = 0.837165 → 0.84
  assert.equal(c.interestUnits, "5"); assert.equal(c.funeralUnits, "-6"); assert.equal(c.adminFeeUnits, "-0.84"); assert.equal(c.unitsHeldAfter, "998.16");
});
test("zero interest and explicitly zero premium are allowed; blank premium blocks", async () => {
  assert.equal(validateMonthlyInterest("0"), "0.00");
  assert.throws(() => validateMonthlyInterest("-1")); assert.throws(() => validateMonthlyInterest("1.234"));
  const r = await computeMoneyMarketBatch(setup({ premium: "0" }).deps, "2026-02-01", "0");
  assert.deepEqual(r.rows.map((x) => x.movement), ["0.00", "0.00", "-0.83"]);
  await assert.rejects(computeMoneyMarketBatch(setup({ premium: "" }).deps, "2026-02-01", "1"), /Funeral premium not configured/);
});
test("fee comes from central Fee Configuration, never the fund record", async () => {
  const r = await computeMoneyMarketBatch(setup().deps, "2026-02-01", "0");
  assert.equal(r.adminFeePercent, "0.0833");
  await assert.rejects(computeMoneyMarketBatch(setup({ fee: null }).deps, "2026-02-01", "1"), /Fee Configuration/);
});
test("requires Money Market, Active, confirmed funding and initial purchase", async () => {
  const s = setup(); s.policy.status = "APPROVED";
  await assert.rejects(computeMoneyMarketBatch(s.deps, "2026-02-01", "1"), /Active/);
  await assert.rejects(computeMoneyMarketBatch(setup({ funding: "pending" }).deps, "2026-02-01", "1"), /funding/);
  await assert.rejects(computeMoneyMarketBatch(setup({ noPurchase: true }).deps, "2026-02-01", "1"), /purchased/);
  await assert.rejects(computeMoneyMarketBatch(setup({ type: "Prudential" }).deps, "2026-02-01", "1"), /Money Market/);
});
test("chains from latest interest/monthly record, rejects duplicate and earlier dates", async () => {
  const s = setup();
  s.deposits.push({ _id: "i1", transactionDate: "2026-02-01", sequence: 1, unitPrice: "1.00", closingBalance: "1010.00", addedUnits: "10" });
  s.mm.push({ _id: "m1", valuationDate: "2026-03-01", sequence: 2, unitPrice: "1.00", interestUnits: "2", funeralUnits: "-6", adminFeeUnits: "-0.84",
    rows: [{}, {}, { closingBalance: "1005.16" }] });
  const r = await computeMoneyMarketBatch(s.deps, "2026-04-01", "1.00");
  assert.equal(r.previousClosingBalance, "1005.16"); assert.equal(r.unitsBefore, "1005.16"); assert.equal(r.sequence, 3);
  await assert.rejects(computeMoneyMarketBatch(s.deps, "2026-03-01", "1"), /already exists/);
  await assert.rejects(computeMoneyMarketBatch(s.deps, "2026-02-15", "1"), /after the latest/);
});
test("only funding managers can preview/confirm; stale previews are rejected; nothing saved on failure", async () => {
  const s = setup(); const saved = [];
  const persist = async (fn) => { const r = await fn(); saved.push(r); return r; };
  const h = createMoneyMarketMonthlyHandlers({ ...s.deps, policy: undefined, User, Organisation, requireRootOrgAccess: async () => true,
    getPolicy: () => ({ findOne: () => q(s.policy) }), persist });
  const call = async (name, user, body) => { const res = { code: 200, status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; } };
    await h[name]({ user: { userId: user }, params: { policyId: "p1", fundId: "f1" }, body, headers: {} }, res); return res; };
  assert.equal((await call("preview", "advisor", { valuationDate: "2026-02-01", interestAmount: "1" })).code, 403);
  assert.equal((await call("preview", "external", { valuationDate: "2026-02-01", interestAmount: "1" })).code, 403);
  const p = await call("preview", "root", { valuationDate: "2026-02-01", interestAmount: "1" });
  assert.equal(p.code, 200);
  const stale = await call("confirm", "root", { valuationDate: "2026-02-01", interestAmount: "2", inputHash: p.body.inputHash, confirmed: true });
  assert.equal(stale.code, 409); assert.equal(saved.length, 0);
  const ok = await call("confirm", "root", { valuationDate: "2026-02-01", interestAmount: "1", inputHash: p.body.inputHash, confirmed: true });
  assert.equal(ok.code, 201); assert.equal(saved.length, 1);
});
test("future individual Money Market preview is allowed but confirmation is blocked", async () => {
  const s = setup(); const saved = [];
  const persist = async (fn) => { const r = await fn(); saved.push(r); return r; };
  const h = createMoneyMarketMonthlyHandlers({ ...s.deps, policy: undefined, User, Organisation, requireRootOrgAccess: async () => true,
    getPolicy: () => ({ findOne: () => q(s.policy) }), persist });
  const call = async (name, body) => { const res = { code: 200, status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; } };
    await h[name]({ user: { userId: "root" }, params: { policyId: "p1", fundId: "f1" }, body, headers: {} }, res); return res; };
  const p = await call("preview", { valuationDate: "2099-02-01", interestAmount: "1" });
  assert.equal(p.code, 200);
  const c = await call("confirm", { valuationDate: "2099-02-01", interestAmount: "1", inputHash: p.body.inputHash, confirmed: true });
  assert.equal(c.code, 409); assert.equal(c.body.code, "FUTURE_DATE"); assert.equal(saved.length, 0);
});

test("Prudential monthly processing still rejects Money Market funds", async () => {
  const s = setup();
  const r = await computeMonthlyBatch({ policy: s.policy, fundId: "f1", date: "2026-02-01", PolicyFunding: s.deps.PolicyFunding,
    PolicyUnitPurchase: s.deps.PolicyUnitPurchase, PolicyMonthlyBatch: s.deps.PolicyMonthlyBatch, AssetManagerFund: s.deps.AssetManagerFund });
  assert.equal(r.error.code, "MONEY_MARKET_INTEREST_ONLY");
});

test("Luba split: Money Market premium is 20 x 30% = 6, fee on CB1 (after interest, before premium)", () => {
  const r = moneyMarketMonthlyCalculation({ previousClosingBalance: "171200.00", unitsBefore: "171200", interestAmount: "800.00", funeralPremium: "20", allocationPercent: "30", adminFeePercent: "0.0833" });
  assert.equal(r.closingBalance1, "172000.00");
  assert.equal(r.funeralPremium, "-6.00");
  assert.equal(r.administrationFee, "-143.28"); // 172,000 x 0.0833% = 143.276 -> 143.28
  assert.equal(r.closingBalance3, "171850.72");
});
test("Prudential share of the same premium is 20 x 70% = 14", () => {
  const { monthlyCalculation } = require("./monthlyProcessing.cjs");
  const r = monthlyCalculation({ unitsHeld: "1000", previousUnitPrice: "3", newUnitPrice: "3", previousClosingBalance: "3000.00", funeralPremium: "20", allocationPercent: "70", adminFeePercent: "0.0833" });
  assert.equal(r.funeralPremium, "-14.00");
});
test("a second Money Market monthly batch in the same accounting month is blocked (no duplicate premium/fee)", async () => {
  const s = setup();
  s.mm.push({ _id: "b1", valuationDate: "2026-02-01", sequence: 1, unitPrice: "1.00", unitsHeldAfter: "998.16", interestUnits: "5", funeralUnits: "-6", adminFeeUnits: "-0.84",
    rows: [{ units: "5" }, { units: "-6" }, { units: "-0.84", closingBalance: "998.16" }] });
  await assert.rejects(computeMoneyMarketBatch(s.deps, "2026-02-27", "1"), (e) => e.code === "DUPLICATE_MONTH");
});
