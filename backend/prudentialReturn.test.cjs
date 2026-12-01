const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { validateInvestmentReturn, investmentReturnCalculation, computeInvestmentReturn } = require("./prudentialReturn.cjs");
const { createPrudentialReturnBulkHandlers, validateReturnRows } = require("./prudentialReturnBulk.cjs");
const { computeMonthlyBatch } = require("./monthlyProcessing.cjs");

const q = (v) => ({ select() { return this; }, session() { return this; }, lean: async () => (typeof v === "function" ? v() : v) });
const users = { root: { role: "admin", organisationId: "root" }, advisor: { role: "user", organisationId: "root" }, external: { role: "admin", organisationId: "external" } };
const orgs = { root: { isRootOrganisation: true }, external: { isRootOrganisation: false } };
const User = { findById: (id) => q(users[id]) }, Organisation = { findById: (id) => q(orgs[id]) };
const mkPolicy = (id, number, name, o = {}) => ({ id, status: o.status || "ACTIVE", form: { policyNumber: number, fullName: name, funeralPremium: "14",
  selectedFunds: JSON.stringify([{ id: o.fund || "f1" }]), portfolioAllocations: JSON.stringify({ [o.fund || "f1"]: o.alloc ?? "70" }) } });

function world(o = {}) {
  const policies = [mkPolicy("p1", "POL-2026-1", "Jane Doe"), mkPolicy("p2", "POL-2026-2", "John Smith"), mkPolicy("p3", "POL-2026-3", "Not Active", { status: "APPROVED" }),
    mkPolicy("p4", "POL-2026-4", "Other Fund", { fund: "f2" }), mkPolicy("p5", "POL-2026-5", "No Purchase")];
  const fund = { _id: "f1", name: "Managed Prudential Fund", type: o.type || "Prudential" };
  const returns = [], batches = [...(o.batches || [])], audits = [];
  const prices = { "2026-01-01": "3.0798", "2026-02-28": "3.1024", ...(o.prices || {}) };
  const deps = {
    User, Organisation, getPolicy: () => ({ find: (f) => q(() => policies.filter((p) => f["form.policyNumber"].$in.includes(p.form.policyNumber))) }),
    AssetManagerFund: { findById: () => q(fund) }, PolicyFunding: { findOne: () => q({ status: "confirmed" }) },
    PolicyUnitPurchase: { findOne: (f) => q(f.policyId === "p5" ? null : { _id: "pu", purchaseDate: "2026-01-01", unitPrice: "3.0798", units: "1000", closingBalance: "3079.80" }) },
    PolicyMarketAdjustment: { find: () => q([]) },
    PolicyMonthlyBatch: { find: (f) => q(() => batches.filter((b) => b.policyId === f.policyId)) },
    PolicyInvestmentReturn: { find: (f) => q(() => returns.filter((r) => r.policyId === f.policyId && r.fundId === f.fundId)) },
    Valuation: { findOne: (f) => q(prices[f.valuationDate] ? { _id: "v-" + f.valuationDate, unitPrice: prices[f.valuationDate], revision: 1 } : null) },
    FeeConfig: { findOne: () => q({ administrationFeePct: "0.0833" }) },
    AuditLog: { findOne: (f) => q(() => audits.find((a) => a.action === f.action && a.metadata.uploadRef === f["metadata.uploadRef"]) || null),
      find: (f) => q(() => audits.filter((a) => a.action === f.action && a.metadata.uploadRef === f["metadata.uploadRef"])),
      create: async ([a]) => { if (o.failSummary) throw new Error("audit down"); audits.push(a); } },
    persist: async (fn) => {
      const p = await fn("s");
      if (returns.some((r) => r.policyId === p.policyId && r.valuationDate === p.valuationDate)) throw Object.assign(new Error("E11000 valuationDate"), { code: 11000 });
      const saved = { ...p, _id: "r" + returns.length }; returns.push(saved);
      audits.push({ action: "PRUDENTIAL_INVESTMENT_RETURN_RECORDED", metadata: p }); return saved;
    },
  };
  return { deps, policies, returns, batches, audits };
}
const res = () => { const r = { code: 200, body: null, status(c) { r.code = c; return r; }, json(b) { r.body = b; return r; } }; return r; };
const call = async (h, body, user = "root") => { const r = res(); await h({ user: { userId: user }, params: { fundId: "f1" }, body, headers: {} }, r); return r; };
const row = (n, name, amt, rowNumber = 2) => ({ rowNumber, policyNumber: n, clientName: name, investmentReturn: amt });

test("only positive returns with up to two decimals are accepted", () => {
  assert.equal(validateInvestmentReturn("1,250.5"), "1250.50");
  for (const bad of ["0", "0.00", "-5", "1.234", "abc", ""]) assert.throws(() => validateInvestmentReturn(bad));
  const rows = validateReturnRows([row("A", "x", "0"), row("B", "y", "-1"), row("C", "z", "10")]);
  assert.deepEqual(rows.map((r) => r.status), ["INVALID", "INVALID", "PENDING"]);
});

test("units = return ÷ full-precision price; balance and units held add, nothing else deducted", () => {
  const c = investmentReturnCalculation({ previousClosingBalance: "3079.80", unitsBefore: "1000", investmentReturn: "500", unitPrice: "3.1024" });
  assert.equal(c.investmentReturn, "500.00");
  assert.equal(c.unitsAcquired, "161.1655492521918514698298091799897");
  assert.equal(c.closingBalance, "3579.80");
  assert.equal(c.unitsHeldAfter, "1161.16554925219185146982980917999");
});

test("price must be recorded for the exact date; no fallback", async () => {
  const w = world();
  await assert.rejects(computeInvestmentReturn({ ...w.deps, policy: w.policies[0], fundId: "f1" }, "2026-02-15", "100"), /No unit price recorded/);
});

test("bulk matches displayed policy number (not internal ID), name, fund and eligibility; invalid rows don't block valid ones", async () => {
  const w = world(), h = createPrudentialReturnBulkHandlers(w.deps);
  const r = await call(h.preview, { valuationDate: "2026-02-28", rows: [row("POL-2026-1", "jane  doe", "500", 2), row("p2", "John Smith", "10", 3),
    row("POL-2026-2", "Wrong Name", "10", 4), row("POL-2026-3", "Not Active", "10", 5), row("POL-2026-4", "Other Fund", "10", 6), row("POL-2026-5", "No Purchase", "10", 7)] });
  assert.deepEqual(r.body.rows.map((x) => x.status), ["VALID", "INVALID", "INVALID", "INVALID", "INVALID", "INVALID"]);
  assert.match(r.body.rows[1].reasons[0], /not found/); assert.match(r.body.rows[2].reasons[0], /Client name/);
  assert.match(r.body.rows[3].reasons[0], /Active/); assert.match(r.body.rows[4].reasons[0], /not invested/); assert.match(r.body.rows[5].reasons[0], /purchased/);
  assert.equal(r.body.rows[0].unitPrice, "3.1024"); assert.equal(r.body.rows[0].previousClosingBalance, "3079.80");
});

test("non-Prudential fund, advisors and external admins are refused server-side; chunk limit enforced", async () => {
  assert.equal((await call(createPrudentialReturnBulkHandlers(world({ type: "Money Market" }).deps).preview, { valuationDate: "2026-02-28", rows: [row("POL-2026-1", "Jane Doe", "1")] })).code, 400);
  const h = createPrudentialReturnBulkHandlers(world().deps);
  for (const u of ["advisor", "external"]) assert.equal((await call(h.preview, { valuationDate: "2026-02-28", rows: [row("POL-2026-1", "Jane Doe", "1")] }, u)).code, 403);
  assert.equal((await call(h.preview, { valuationDate: "2026-02-28", rows: Array.from({ length: 51 }, (_, i) => row("P" + i, "x", "1", i + 2)) })).code, 413);
});

test("confirm saves once per client, rejects stale previews, re-upload does not duplicate, summary counts committed rows", async () => {
  const w = world(), h = createPrudentialReturnBulkHandlers(w.deps);
  const pv = await call(h.preview, { valuationDate: "2026-02-28", rows: [row("POL-2026-1", "Jane Doe", "500", 2), row("POL-2026-2", "John Smith", "20", 3)] });
  const ref = "11111111-1111-1111-1111-111111111111";
  const rows = pv.body.rows.map((r, i) => ({ ...r, inputHash: i === 1 ? "0".repeat(64) : r.inputHash }));
  const c = await call(h.confirm, { valuationDate: "2026-02-28", uploadRef: ref, confirmed: true, rows });
  assert.deepEqual(c.body.rows.map((r) => r.status), ["PROCESSED", "FAILED"]);
  assert.match(c.body.rows[1].reasons[0], /changed since the preview/);
  const again = await call(h.confirm, { valuationDate: "2026-02-28", uploadRef: ref, confirmed: true, rows: [rows[0]] });
  assert.equal(again.body.rows[0].status, "SKIPPED"); assert.equal(w.returns.length, 1);
  const s = await call(h.summary, { valuationDate: "2026-02-28", uploadRef: ref, total: 99 });
  assert.equal(s.body.processed, 1); assert.equal(s.body.reportedTotal, 99);
});

test("summary failure leaves saved transactions intact", async () => {
  const w = world({ failSummary: true }), h = createPrudentialReturnBulkHandlers(w.deps);
  const pv = await call(h.preview, { valuationDate: "2026-02-28", rows: [row("POL-2026-1", "Jane Doe", "5")] });
  // persist pushes its own audit directly, so only the summary create fails.
  await call(h.confirm, { valuationDate: "2026-02-28", uploadRef: "22222222-2222-2222-2222-222222222222", confirmed: true, rows: pv.body.rows });
  const s = await call(h.summary, { valuationDate: "2026-02-28", uploadRef: "22222222-2222-2222-2222-222222222222" });
  assert.equal(s.code, 503); assert.equal(w.returns.length, 1);
});

const batchOn = (date, seq, close, extra = {}) => ({ policyId: "p1", fundId: "f1", valuationDate: date, sequence: seq, newUnitPrice: "3.1024", funeralUnits: "-4.5", adminFeeUnits: "-1",
  rows: [{ closingBalance: "1" }, { closingBalance: "1" }, { closingBalance: close }], ...extra });

test("same date: monthly first then return is accepted; return first blocks monthly on that date", async () => {
  const w = world({ batches: [batchOn("2026-02-28", 1, "3090.00")] });
  const p = await computeInvestmentReturn({ ...w.deps, policy: w.policies[0], fundId: "f1" }, "2026-02-28", "100");
  assert.equal(p.sequence, 2); assert.equal(p.previousClosingBalance, "3090.00");
  assert.equal(p.unitsBefore, "994.5"); // purchase 1000 + funeral -4.5 + admin -1
  const w2 = world();
  w2.returns.push({ policyId: "p1", fundId: "f1", valuationDate: "2026-02-28", sequence: 1, unitPrice: "3.1024", unitsAcquired: "10", closingBalance: "3110.82" });
  const m = await computeMonthlyBatch({ policy: w2.policies[0], fundId: "f1", date: "2026-02-28", ...w2.deps });
  assert.equal(m.error.code, "RETURN_RECORDED");
  await assert.rejects(computeInvestmentReturn({ ...w2.deps, policy: w2.policies[0], fundId: "f1" }, "2026-02-28", "1"), /already exists/);
});

test("acquired units are included in the next monthly processing", async () => {
  const w = world({ prices: { "2026-03-31": "3.2000" } });
  w.returns.push({ policyId: "p1", fundId: "f1", valuationDate: "2026-02-28", sequence: 1, unitPrice: "3.1024", unitsAcquired: "161.5", closingBalance: "3579.80" });
  const m = await computeMonthlyBatch({ policy: w.policies[0], fundId: "f1", date: "2026-03-31", ...w.deps });
  assert.equal(m.result.unitsHeld, "1161.5");
  assert.equal(m.result.previousClosingBalance, "3579.80");
  assert.equal(m.result.previousUnitPrice, "3.1024");
  assert.equal(m.result.sequence, 2);
});

test("new audit actions are registered in the AuditLog schema", () => {
  const src = fs.readFileSync(require("node:path").join(__dirname, "server.js"), "utf8");
  for (const a of ["PRUDENTIAL_INVESTMENT_RETURN_RECORDED", "PRUDENTIAL_INVESTMENT_RETURN_BULK_SUMMARY", "MONTHLY_PROCESSING_RECORDED"]) assert.match(src, new RegExp(`"${a}",`));
});
