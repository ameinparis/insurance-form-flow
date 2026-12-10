const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMoneyMarketBulkHandlers, validateBulkRows, MAX_ROWS } = require("./moneyMarketBulk.cjs");
const { computeMoneyMarketBatch } = require("./moneyMarketMonthly.cjs");
const fs = require("node:fs");

const q = (v) => ({ select() { return this; }, session() { return this; }, lean: async () => (typeof v === "function" ? v() : v) });
const users = { root: { role: "admin", organisationId: "root" }, superuser: { role: "superuser" }, advisor: { role: "user", organisationId: "root" }, external: { role: "admin", organisationId: "external" } };
const orgs = { root: { isRootOrganisation: true }, external: { isRootOrganisation: false } };
const User = { findById: (id) => q(users[id]) }, Organisation = { findById: (id) => q(orgs[id]) };

function mkPolicy(id, name, o = {}) {
  return { id, clientId: "c-" + id, status: o.status || "ACTIVE", form: { policyNumber: id, fullName: name, funeralPremium: "20",
    selectedFunds: JSON.stringify([{ id: o.fund || "f1", assetManagerId: "m1" }]), portfolioAllocations: JSON.stringify({ [o.fund || "f1"]: "30" }) } };
}
function setup(o = {}) {
  const policies = [mkPolicy("POL-1", "Jane Doe"), mkPolicy("POL-2", "John Smith"), mkPolicy("POL-3", "Inactive Person", { status: "APPROVED" }),
    mkPolicy("POL-4", "Other Fund", { fund: "f2" }), mkPolicy("POL-5", "No Purchase")];
  const fund = { _id: "f1", name: "Money Market Fund", type: o.type || "Money Market", assetManagerId: "m1" };
  const mm = [], audits = [];
  const purchase = (q2) => q2.policyId === "POL-5" ? null : { _id: "pu-" + q2.policyId, purchaseDate: "2026-01-01", unitPrice: "1.00", units: "1000", closingBalance: "1000.00" };
  let failAuditFor = o.failAuditFor;
  const deps = {
    User, Organisation, getPolicy: () => ({ find: (f) => q(() => policies.filter((p) => f["form.policyNumber"].$in.includes(p.form.policyNumber))) }),
    AssetManagerFund: { findById: () => q(fund) }, PolicyFunding: { findOne: () => q({ status: "confirmed", revision: 1 }) },
    PolicyUnitPurchase: { findOne: (f) => q(purchase(f)) }, PolicyMonthlyBatch: { find: () => q([]) }, PolicyMarketAdjustment: { find: () => q([]) },
    PolicyInterestDeposit: { find: () => q([]) }, PolicyMoneyMarketBatch: { find: (f) => q(() => mm.filter((b) => b.policyId === f.policyId && b.fundId === f.fundId)) },
    FeeConfig: { findOne: () => q({ administrationFeePct: "0.0833" }) },
    AuditLog: { findOne: (f) => q(() => audits.find((a) => a.action === f.action && a.metadata.uploadRef === f["metadata.uploadRef"]) || null),
      find: (f) => q(() => audits.filter((a) => a.action === f.action && a.metadata.uploadRef === f["metadata.uploadRef"])),
      create: async ([a]) => { if (o.failSummary && a.action === "MONEY_MARKET_BULK_UPLOAD_PROCESSED") throw new Error("audit down"); audits.push(a); } },
    // Simulated transaction: batch + audit committed together; unique fund/date index on commit.
    persist: async (fn) => {
      const p = await fn("session");
      if (mm.some((b) => b.policyId === p.policyId && b.fundId === p.fundId && b.valuationDate === p.valuationDate))
        throw Object.assign(new Error("E11000 duplicate key valuationDate"), { code: 11000 });
      if (failAuditFor === p.policyId) throw new Error("audit write failed");
      const staged = { ...p, _id: "b" + mm.length };
      mm.push(staged); audits.push({ action: "MONEY_MARKET_MONTHLY_RECORDED", metadata: p });
      return staged;
    },
  };
  return { deps, mm, audits, policies, h: createMoneyMarketBulkHandlers(deps) };
}
const call = async (h, name, user, body) => { const res = { code: 200, status(v) { this.code = v; return this; }, json(v) { this.body = v; return this; } };
  await h[name]({ user: { userId: user }, params: { fundId: "f1" }, body, headers: {} }, res); return res; };
const D = "2026-02-01";
const file = [
  { policyNumber: "POL-1", clientName: "jane  doe", monthlyInterest: "10.00" },
  { policyNumber: "POL-2", clientName: "John Smith", monthlyInterest: "0" },
  { policyNumber: "POL-9", clientName: "Nobody", monthlyInterest: "1" },
  { policyNumber: "POL-2", clientName: "Wrong Name", monthlyInterest: "1" },
];
async function flow(s, rows = file) {
  const v = await call(s.h, "validate", "root", { valuationDate: D, rows });
  const p = await call(s.h, "preview", "root", { valuationDate: D, rows: v.body.rows });
  return { v, p };
}

test("whole-file validation: duplicates, missing and invalid interest, zero allowed, row limit", () => {
  const r = validateBulkRows([...file, { policyNumber: "", clientName: "", monthlyInterest: "-1" }, { policyNumber: "POL-7", clientName: "A", monthlyInterest: "1.234" }, { policyNumber: "POL-8", clientName: "B", monthlyInterest: "" }]);
  assert.equal(r[0].status, "PENDING"); assert.equal(r[1].status, "INVALID"); assert.match(r[1].reasons[0], /more than once/);
  assert.equal(r[3].status, "INVALID"); assert.match(r[4].reasons.join(), /Policy number is missing/); assert.match(r[4].reasons.join(), /zero or more/);
  assert.match(r[5].reasons.join(), /two decimal/); assert.match(r[6].reasons.join(), /missing/);
  assert.equal(validateBulkRows([{ policyNumber: "X", clientName: "Y", monthlyInterest: "0" }])[0].monthlyInterest, "0.00");
  assert.throws(() => validateBulkRows(Array.from({ length: MAX_ROWS + 1 }, (_, i) => ({ policyNumber: "P" + i }))), /limited/);
});

test("server-side permissions, Money Market only, chunk and row limits", async () => {
  const s = setup();
  for (const u of ["advisor", "external"]) for (const n of ["validate", "preview", "confirm", "summary"]) assert.equal((await call(s.h, n, u, { valuationDate: D, rows: file })).code, 403);
  assert.equal((await call(s.h, "validate", "superuser", { valuationDate: D, rows: file })).code, 200);
  assert.equal((await call(s.h, "preview", "root", { valuationDate: D, rows: Array.from({ length: 51 }, () => file[0]) })).code, 413);
  assert.equal((await call(s.h, "validate", "root", { valuationDate: "bad", rows: file })).code, 400);
  const p = setup({ type: "Prudential" });
  assert.equal((await call(p.h, "validate", "root", { valuationDate: D, rows: file })).code, 400);
});

test("matching by policy number + name, fund membership and eligibility reasons", async () => {
  const s = setup();
  const rows = [{ policyNumber: "pol-1", clientName: "Jane Doe", monthlyInterest: "5" }, { policyNumber: "POL-9", clientName: "x", monthlyInterest: "1" },
    { policyNumber: "POL-2", clientName: "Wrong", monthlyInterest: "1" }, { policyNumber: "POL-3", clientName: "Inactive Person", monthlyInterest: "1" },
    { policyNumber: "POL-4", clientName: "Other Fund", monthlyInterest: "1" }, { policyNumber: "POL-5", clientName: "No Purchase", monthlyInterest: "1" }];
  const { p } = await flow(s, rows);
  const [a, b, c, d, e, f] = p.body.rows;
  assert.equal(a.status, "VALID"); assert.match(b.reasons[0], /not found/); assert.match(c.reasons[0], /does not match/);
  assert.match(d.reasons[0], /Active/); assert.match(e.reasons[0], /not invested/); assert.match(f.reasons[0], /purchased/);
});

test("preview uses the same engine as individual processing", async () => {
  const s = setup();
  const { p } = await flow(s);
  const single = await computeMoneyMarketBatch({ ...s.deps, policy: s.policies[0], fundId: "f1" }, D, "10.00");
  const row = p.body.rows[0];
  assert.equal(row.inputHash, single.inputHash);
  assert.equal(row.previousClosingBalance, "1000.00"); assert.equal(row.monthlyInterestMovement, "10.00");
  assert.equal(row.funeralPremium, "-6.00"); assert.equal(row.administrationFee, "-0.84"); assert.equal(row.closingBalance, "1003.16");
});

test("partial success: valid rows saved, invalid skipped; re-upload does not duplicate", async () => {
  const s = setup();
  const { v, p } = await flow(s);
  const c = await call(s.h, "confirm", "root", { valuationDate: D, uploadRef: v.body.uploadRef, confirmed: true, rows: p.body.rows });
  assert.deepEqual(c.body.rows.map((r) => r.status), ["PROCESSED", "SKIPPED", "SKIPPED", "SKIPPED"]);
  assert.equal(s.mm.length, 1);
  const again = await call(s.h, "confirm", "root", { valuationDate: D, uploadRef: v.body.uploadRef, confirmed: true, rows: p.body.rows });
  assert.equal(again.body.rows[0].status, "SKIPPED"); assert.match(again.body.rows[0].reasons[0], /Already processed/); assert.equal(s.mm.length, 1);
  assert.equal((await call(s.h, "confirm", "root", { valuationDate: D, uploadRef: v.body.uploadRef, rows: p.body.rows })).code, 400);
});

test("stale preview rejected per row; one client's save failure rolls back only that client", async () => {
  const s = setup({ failAuditFor: "POL-1" });
  const rows = [file[0], file[1]];
  const { v, p } = await flow(s, rows);
  const tampered = p.body.rows.map((r, i) => i === 1 ? { ...r, monthlyInterest: "9" } : r);
  const c = await call(s.h, "confirm", "root", { valuationDate: D, uploadRef: v.body.uploadRef, confirmed: true, rows: tampered });
  assert.equal(c.body.rows[0].status, "FAILED"); assert.match(c.body.rows[0].reasons[0], /nothing was saved/);
  assert.equal(c.body.rows[1].status, "FAILED"); assert.match(c.body.rows[1].reasons[0], /changed since the preview/);
  assert.equal(s.mm.length, 0); assert.equal(s.audits.length, 0);
});

test("concurrent confirmations save each client once", async () => {
  const s = setup();
  const { v, p } = await flow(s, [file[0]]);
  const body = { valuationDate: D, uploadRef: v.body.uploadRef, confirmed: true, rows: p.body.rows };
  const [a, b] = await Promise.all([call(s.h, "confirm", "root", body), call(s.h, "confirm", "root", body)]);
  assert.deepEqual([a.body.rows[0].status, b.body.rows[0].status].sort(), ["PROCESSED", "SKIPPED"]);
  assert.equal(s.mm.length, 1);
});

test("summary audit counts committed records, is idempotent, and its failure leaves saved rows intact", async () => {
  const s = setup();
  const { v, p } = await flow(s);
  await call(s.h, "confirm", "root", { valuationDate: D, uploadRef: v.body.uploadRef, confirmed: true, rows: p.body.rows });
  const sum = await call(s.h, "summary", "root", { valuationDate: D, uploadRef: v.body.uploadRef, total: 4, skipped: 3, failed: 0 });
  assert.equal(sum.code, 201); assert.equal(sum.body.processed, 1); assert.deepEqual(sum.body.processedPolicies, ["POL-1"]);
  const forged = await call(s.h, "summary", "root", { valuationDate: D, uploadRef: v.body.uploadRef, total: 4, skipped: 0, failed: 0 });
  assert.equal(forged.code, 200); assert.equal(s.audits.filter((a) => a.action === "MONEY_MARKET_BULK_UPLOAD_PROCESSED").length, 1);

  const f = setup({ failSummary: true });
  const r = await flow(f);
  await call(f.h, "confirm", "root", { valuationDate: D, uploadRef: r.v.body.uploadRef, confirmed: true, rows: r.p.body.rows });
  const bad = await call(f.h, "summary", "root", { valuationDate: D, uploadRef: r.v.body.uploadRef });
  assert.equal(bad.code, 503); assert.equal(f.mm.length, 1);
});

test("future bulk previews remain available but confirmation saves no monthly records", async () => {
  const s = setup();
  const future = "2099-02-01";
  const v = await call(s.h, "validate", "root", { valuationDate: future, rows: [file[0]] });
  const p = await call(s.h, "preview", "root", { valuationDate: future, rows: v.body.rows });
  assert.equal(p.code, 200); assert.equal(p.body.rows[0].status, "VALID");
  const c = await call(s.h, "confirm", "root", { valuationDate: future, uploadRef: v.body.uploadRef, confirmed: true, rows: p.body.rows });
  assert.equal(c.code, 409); assert.equal(c.body.code, "FUTURE_DATE");
  assert.equal(s.mm.length, 0); assert.equal(s.audits.length, 0);
});

test("bulk audit action is registered in the AuditLog schema", () => {
  const src = fs.readFileSync(__dirname + "/server.js", "utf8");
  const enumBlock = src.slice(src.indexOf("const auditLogSchema"), src.indexOf("required: true", src.indexOf("const auditLogSchema")));
  assert.match(enumBlock, /"MONEY_MARKET_BULK_UPLOAD_PROCESSED"/); assert.match(enumBlock, /"MONEY_MARKET_MONTHLY_RECORDED"/);
});
