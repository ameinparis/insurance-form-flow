/**
 * Real-database integration test: real Mongoose models, the real AuditLog action enum read from server.js,
 * and real replica-set transactions. Run: cd backend && npx -y -p mongodb-memory-server@10 node --test salaryPayment.integration.test.cjs
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const mongoose = require("mongoose");
let MongoMemoryReplSet;
try { ({ MongoMemoryReplSet } = require("mongodb-memory-server")); } catch { MongoMemoryReplSet = null; }
const { registerSalaryPayment, getSalaryPaymentModel } = require("./salaryPayment.cjs");
const { getUnitPurchaseModel } = require("./unitPurchase.cjs");

const skip = !MongoMemoryReplSet && "mongodb-memory-server not installed (npm i --no-save mongodb-memory-server@10)";
let rs, routes = {}, M = {};

function auditEnumFromServer() {
  const src = fs.readFileSync(require.resolve("./server.js"), "utf8");
  const block = src.slice(src.indexOf("const auditLogSchema")).match(/enum:\s*\[([\s\S]*?)\]/)[1];
  return [...block.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);
}
const call = async (method, path, { user = "admin", body } = {}) => {
  const req = { params: { policyId: "POL-T1" }, user: { userId: M.users[user] }, body, headers: {} };
  let status = 200, json;
  const res = { status(s) { status = s; return this; }, json(j) { json = j; return this; } };
  await routes[`${method} ${path}`](req, res);
  return { status, json };
};

before(async () => {
  if (skip) return;
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(rs.getUri());
  const loose = (name) => mongoose.model(name, new mongoose.Schema({}, { strict: false }));
  const User = loose("User"), Organisation = loose("Organisation"), Policy = mongoose.model("Policy", new mongoose.Schema({ id: String }, { strict: false, id: false })), Quotes = loose("Quotes");
  const AssetManagerFund = loose("AssetManagerFund"), PolicyFunding = loose("PolicyFunding");
  const AuditLog = mongoose.model("AuditLog", new mongoose.Schema({ action: { type: String, enum: auditEnumFromServer(), required: true },
    userId: mongoose.Schema.Types.ObjectId, userName: String, details: String, metadata: mongoose.Schema.Types.Mixed }));
  const PolicyUnitPurchase = getUnitPurchaseModel(mongoose), PolicySalaryPayment = getSalaryPaymentModel(mongoose);
  await Promise.all([AuditLog, PolicyUnitPurchase, PolicySalaryPayment].map((m) => m.createCollection().then(() => m.syncIndexes())));
  await mongoose.connection.createCollection("policyfundledgerheads").catch(() => {});
  const org = await Organisation.create({ isRootOrganisation: true });
  const admin = await User.create({ role: "admin", firstName: "Root", lastName: "Admin", organisationId: org._id });
  const adv = await User.create({ role: "user", firstName: "Ad", lastName: "Visor", organisationId: org._id });
  const mm = await AssetManagerFund.create({ name: "Money Market Fund", type: "Money Market", assetManagerId: "am1" });
  const pru = await AssetManagerFund.create({ name: "Managed Prudential Fund", type: "Prudential", assetManagerId: "am1" });
  await Policy.create({ id: "POL-T1", clientId: "c1", status: "ACTIVE", quoteId: "Q1", annuitySelection: { livingFrequency: "monthly" },
    form: { fullName: "Test Client", salaryAmount: "4000.00", salaryFrequency: "Monthly",
      selectedFunds: JSON.stringify([{ id: String(pru._id), assetManagerId: "am1" }, { id: String(mm._id), assetManagerId: "am1" }]) } });
  await PolicyFunding.create({ policyId: "POL-T1", status: "confirmed", revision: 1, confirmedAt: new Date() });
  const D = (v) => mongoose.Types.Decimal128.fromString(v);
  Object.assign(M, { users: { admin: String(admin._id), advisor: String(adv._id) }, mm: String(mm._id), pru: String(pru._id), PolicyUnitPurchase, PolicySalaryPayment, AuditLog, D, Policy });
  await PolicyUnitPurchase.create({ policyId: "POL-T1", fundId: String(pru._id), type: "INITIAL", purchaseDate: "2026-03-02", investmentAmount: D("50000"),
    unitPrice: D("3.0798"), units: D("16234.82"), closingBalance: D("50000.00"), valuationId: "v", valuationRevision: 1, inputHash: "h", authorisedBy: { id: "a" }, confirmedAt: new Date() });
  const app = { get: (p, _a, h) => { routes[`GET ${p}`] = h }, post: (p, a, h) => { routes[`POST ${p}`] = h || a }, put: (p, _a, h) => { routes[`PUT ${p}`] = h } };
  registerSalaryPayment({ app, mongoose, authenticateToken: null, AuditLog, User, Organisation, requireRootOrgAccess: async () => true,
    getPolicy: () => Policy, PolicySalaryPayment, PolicyUnitPurchase, AssetManagerFund, PolicyFunding, Quotes, holidays: null });
});
after(async () => { if (!skip) { await mongoose.disconnect(); await rs.stop(); } });

const P = "/api/policies/:policyId/salary-payments";

test("AuditLog enum registers purchase and salary actions", { skip }, () => {
  const e = auditEnumFromServer();
  for (const a of ["INITIAL_UNITS_PURCHASED", "SALARY_PAYMENT", "MARKET_PRICE_ADJUSTMENT_RECORDED"]) assert.ok(e.includes(a), a);
});

test("configuration is visible before the Money Market purchase; schedule waits", { skip }, async () => {
  const r = await call("GET", P);
  assert.equal(r.status, 200);
  assert.equal(r.json.config.amount, "4000.00"); assert.equal(r.json.config.frequency, "Monthly");
  assert.equal(r.json.config.sourceFund.id, M.mm);
  assert.equal(r.json.schedule.status, "awaiting-purchase");
  const p = await call("POST", P, { body: { period: "2026-04" } });
  assert.equal(p.status, 409);
});

test("salary pays from Money Market only, month after purchase, with audit, in one transaction", { skip }, async () => {
  await M.PolicyUnitPurchase.create({ policyId: "POL-T1", fundId: M.mm, type: "INITIAL", purchaseDate: "2026-03-02", investmentAmount: M.D("20000"),
    unitPrice: M.D("1.00"), units: M.D("20000"), closingBalance: M.D("20000.00"), valuationId: "v", valuationRevision: 1, inputHash: "h", authorisedBy: { id: "a" }, confirmedAt: new Date() });
  const g = await call("GET", P);
  assert.equal(g.json.schedule.nextPeriod, "2026-04"); assert.equal(g.json.schedule.nextScheduledDate, "2026-04-20");
  assert.equal((await call("POST", P, { user: "advisor", body: { period: "2026-04" } })).status, 403);
  assert.equal((await call("POST", P, { body: { period: "2026-04", fundId: M.pru } })).status, 409);
  assert.equal((await call("POST", P, { body: { period: "2026-05" } })).status, 409, "out of order");
  const ok = await call("POST", P, { body: { period: "2026-04" } });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.deepEqual([ok.json.payment.amount, ok.json.payment.units, ok.json.payment.closingBalance], ["4000.00", "-4000.00", "16000.00"]);
  assert.equal(await M.AuditLog.countDocuments({ action: "SALARY_PAYMENT" }), 1);
  assert.equal((await call("POST", P, { body: { period: "2026-04" } })).status, 409, "duplicate");
  const next = await call("POST", P, { body: { period: "2026-05" } });
  assert.equal(next.json.payment.closingBalance, "12000.00", "uses previous salary closing balance");
});

test("central run recovers missed months oldest first, skips and flags insufficient balance, and is idempotent", { skip }, async () => {
  assert.equal((await call("POST", "/api/salary-run", { body: {} })).status, 400, "requires confirmation");
  assert.equal((await call("POST", "/api/salary-run", { user: "advisor", body: { confirmed: true } })).status, 403);
  const r = await call("POST", "/api/salary-run", { body: { confirmed: true } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const mine = r.json.run.results.filter((x) => x.policyId === "POL-T1");
  assert.deepEqual(mine.map((x) => [x.period, x.outcome]), [["2026-06", "paid"], ["2026-07", "paid"], ["2026-08", "paid"], ["2026-09", "skipped"]]);
  assert.equal(mine[3].flag, "insufficient-balance");
  const again = await call("POST", "/api/salary-run", { body: { confirmed: true } });
  assert.equal(again.json.run.counts.paid, 0, "no duplicate deductions on retry");
  assert.equal(await M.PolicySalaryPayment.countDocuments({ policyId: "POL-T1" }), 5);
  const ov = await call("GET", "/api/salary-run/overview");
  assert.equal(ov.json.automation.enabled, false, "automation is off by default");
  assert.equal(ov.json.rows.find((x) => x.policyId === "POL-T1")?.clientName, "Test Client");
  // Scheduled endpoint refuses without a token and writes nothing while disabled.
  const res = (s0) => { let status = 200, json; return { r: { status(s) { status = s; return this; }, json(j) { json = j; return this; } }, get: () => ({ status, json }) }; };
  const a = res(); await routes["POST /api/internal/salary-run"]({ headers: {} }, a.r); assert.equal(a.get().status, 401);
  process.env.SALARY_RUN_TOKEN = "t".repeat(32);
  const b = res(); await routes["POST /api/internal/salary-run"]({ headers: { "x-salary-run-token": "t".repeat(32) } }, b.r); assert.equal(b.get().json.status, "disabled");
});

test("insufficient balance and annual frequency are refused without writes", { skip }, async () => {
  // 2026-06..08 were paid by the central run (12000 → 0).
  const r = await call("POST", P, { body: { period: "2026-09" } });
  assert.equal(r.status, 409); assert.match(r.json.message, /Insufficient/);
  await M.Policy.updateOne({ id: "POL-T1" }, { $set: { "form.salaryFrequency": "Annual" } });
  assert.equal((await call("GET", P)).json.schedule.status, "pending-rules");
  assert.equal((await call("POST", P, { body: { period: "2026-09" } })).status, 409);
  assert.equal(await M.PolicySalaryPayment.countDocuments(), 5);
  assert.equal(await M.AuditLog.countDocuments({ action: "SALARY_PAYMENT", "metadata.period": { $exists: true } }), 5);
});

test("an invalid audit action aborts the transaction (no orphan record)", { skip }, async () => {
  const s = await mongoose.startSession();
  await assert.rejects(s.withTransaction(async () => {
    await M.PolicySalaryPayment.create([{ policyId: "X", fundId: "f", period: "2030-01", scheduledDate: "d", paymentDate: "d", amount: M.D("1"), sequence: 1 }], { session: s });
    await M.AuditLog.create([{ action: "NOT_REGISTERED" }], { session: s });
  }));
  s.endSession();
  assert.equal(await M.PolicySalaryPayment.countDocuments({ policyId: "X" }), 0);
});

test("later Money Market processing starts from the salary-reduced balance and units", { skip }, async () => {
  const { resolveInterestState, getInterestDepositModel } = require("./interestDeposit.cjs");
  const policy = await M.Policy.findOne({ id: "POL-T1" }).lean();
  const state = await resolveInterestState({ policy: { ...policy, status: "ACTIVE" }, fundId: M.mm, AssetManagerFund: mongoose.models.AssetManagerFund,
    PolicyFunding: mongoose.models.PolicyFunding, PolicyUnitPurchase: M.PolicyUnitPurchase, PolicyInterestDeposit: getInterestDepositModel(mongoose),
    PolicyMoneyMarketBatch: require("./moneyMarketMonthly.cjs").getMoneyMarketBatchModel(mongoose), PolicySalaryPayment: M.PolicySalaryPayment,
    isValidId: (id) => mongoose.Types.ObjectId.isValid(id) });
  assert.equal(state.previousClosingBalance, "0.00");
  assert.equal(state.unitsBefore, "0");
  assert.equal(state.sequence, 6);
});
