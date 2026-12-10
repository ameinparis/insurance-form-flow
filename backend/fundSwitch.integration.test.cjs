/**
 * Real replica-set test of fund switching: real models, real AuditLog enum, transactions, concurrency and
 * later Money Market / Prudential processing reading switched holdings.
 * Run: cd backend && npx -y -p mongodb-memory-server@10 node --test fundSwitch.integration.test.cjs
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const mongoose = require("mongoose");
let MongoMemoryReplSet;
try { ({ MongoMemoryReplSet } = require("mongodb-memory-server")); } catch { MongoMemoryReplSet = null; }
const { registerFundSwitch, getSupportingDocumentModel, getFundSwitchModel } = require("./fundSwitch.cjs");
const { getUnitPurchaseModel } = require("./unitPurchase.cjs");
const { getInterestDepositModel, resolveInterestState } = require("./interestDeposit.cjs");
const { getMoneyMarketBatchModel } = require("./moneyMarketMonthly.cjs");
const { getSalaryPaymentModel } = require("./salaryPayment.cjs");
const { getMonthlyBatchModel, computeMonthlyBatch } = require("./monthlyProcessing.cjs");
const { getInvestmentReturnModel } = require("./prudentialReturn.cjs");

const skip = !MongoMemoryReplSet && "mongodb-memory-server not installed";
let rs, routes = {}, M = {};
const today = new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
const auditEnum = () => [...fs.readFileSync(require.resolve("./server.js"), "utf8").slice(fs.readFileSync(require.resolve("./server.js"), "utf8").indexOf("const auditLogSchema")).match(/enum:\s*\[([\s\S]*?)\]/)[1].matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);
const call = async (method, path, { user = "admin", body, file, params = {} } = {}) => {
  const req = { params: { policyId: "POL-S1", ...params }, user: { userId: M.users[user] }, body, file, headers: {} };
  let status = 200, json;
  const res = { status(s) { status = s; return this }, json(j) { json = j; return this }, setHeader() {}, send(b) { json = b; return this } };
  await routes[`${method} ${path}`](req, res);
  return { status, json };
};
const B = "/api/policies/:policyId/fund-switches";
const upload = async () => (await call("POST", `${B}/documents`, { file: { buffer: Buffer.from("%PDF-1.4 signed"), mimetype: "application/pdf", size: 15, originalname: "form.pdf" } })).json.id;
let n = 0;
const key = () => `test-key-${Date.now()}-${++n}-abcdef`;
async function doSwitch(body, opts = {}) {
  const p = await call("POST", `${B}/preview`, { body });
  if (p.status !== 200) return p;
  const documentId = opts.documentId || await upload();
  return call("POST", B, { body: { ...body, inputHash: p.json.inputHash, confirmed: true, documentId, idempotencyKey: opts.key || key() } });
}

before(async () => {
  if (skip) return;
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(rs.getUri());
  const loose = (name) => mongoose.model(name, new mongoose.Schema({}, { strict: false }));
  const User = loose("User"), Organisation = loose("Organisation"), AssetManager = loose("AssetManager"), FeeConfig = loose("FeeConfig");
  const Policy = mongoose.model("Policy", new mongoose.Schema({ id: String }, { strict: false, id: false }));
  const AssetManagerFund = loose("AssetManagerFund"), PolicyFunding = loose("PolicyFunding"), Valuation = loose("FundValuation");
  const AuditLog = mongoose.model("AuditLog", new mongoose.Schema({ action: { type: String, enum: auditEnum(), required: true }, userId: mongoose.Schema.Types.ObjectId, userName: String, details: String, metadata: mongoose.Schema.Types.Mixed }));
  const models = { PolicyUnitPurchase: getUnitPurchaseModel(mongoose), PolicyInterestDeposit: getInterestDepositModel(mongoose), PolicyMoneyMarketBatch: getMoneyMarketBatchModel(mongoose),
    PolicySalaryPayment: getSalaryPaymentModel(mongoose), PolicyMonthlyBatch: getMonthlyBatchModel(mongoose), PolicyInvestmentReturn: getInvestmentReturnModel(mongoose) };
  await Promise.all([AuditLog, ...Object.values(models), getFundSwitchModel(mongoose), getSupportingDocumentModel(mongoose)].map((m) => m.createCollection().then(() => m.syncIndexes())));
  for (const c of ["policyfundledgerheads", "policyswitchcounters", "fundvaluations", "assetmanagerfunds", "policyfundings", "feeconfigs", "assetmanagers"]) await mongoose.connection.createCollection(c).catch(() => {});
  const org = await Organisation.create({ isRootOrganisation: true });
  const admin = await User.create({ role: "admin", firstName: "Root", lastName: "Admin", organisationId: org._id });
  const adv = await User.create({ role: "user", firstName: "Ad", lastName: "Visor", organisationId: org._id });
  const am = await AssetManager.create({ name: "Vunani Fund Managers" });
  const mm = await AssetManagerFund.create({ name: "Money Market Fund", type: "Money Market", status: "Active", assetManagerId: am._id });
  const pru = await AssetManagerFund.create({ name: "Managed Prudential Fund", type: "Prudential", status: "Active", assetManagerId: am._id });
  const mm2 = await AssetManagerFund.create({ name: "Money Market Fund B", type: "Money Market", status: "Active", assetManagerId: am._id });
  await Policy.create({ id: "POL-S1", clientId: "c1", status: "ACTIVE", form: { funeralPremium: "20", salaryAmount: "4000.00", salaryFrequency: "Monthly",
    portfolioAllocations: JSON.stringify({ [pru._id]: "70", [mm._id]: "30" }),
    selectedFunds: JSON.stringify([{ id: String(pru._id), assetManagerId: String(am._id) }, { id: String(mm._id), assetManagerId: String(am._id) }]) } });
  await PolicyFunding.create({ policyId: "POL-S1", status: "confirmed", revision: 1, confirmedAt: new Date() });
  const D = (v) => mongoose.Types.Decimal128.fromString(v);
  const buy = (fundId, price, units, bal) => models.PolicyUnitPurchase.create({ policyId: "POL-S1", fundId, type: "INITIAL", purchaseDate: "2026-03-02", investmentAmount: D(bal), unitPrice: D(price), units: D(units), closingBalance: D(bal), valuationId: "v", valuationRevision: 1, inputHash: "h", authorisedBy: { id: "a" }, confirmedAt: new Date() });
  await buy(String(pru._id), "3.0798", "16234.82", "50000.00");
  await buy(String(mm._id), "1.00", "20000", "20000.00");
  await Valuation.create({ fundId: String(pru._id), valuationDate: "2026-03-10", unitPrice: D("3.1"), revision: 1 });
  await Valuation.create({ fundId: String(pru._id), valuationDate: "2026-03-31", unitPrice: D("3.15"), revision: 1 });
  await FeeConfig.create({ key: "global", administrationFeePct: "0.0833" });
  Object.assign(M, { users: { admin: String(admin._id), advisor: String(adv._id) }, mm: String(mm._id), pru: String(pru._id), mm2: String(mm2._id), AuditLog, Policy, AssetManagerFund, PolicyFunding, Valuation, FeeConfig, ...models,
    Doc: getSupportingDocumentModel(mongoose), Switch: getFundSwitchModel(mongoose) });
  const app = { get: (p, ...h) => { routes[`GET ${p}`] = h[h.length - 1] }, post: (p, ...h) => { routes[`POST ${p}`] = h[h.length - 1] } };
  registerFundSwitch({ app, mongoose, authenticateToken: null, AuditLog, User, Organisation, requireRootOrgAccess: async () => true, getPolicy: () => Policy,
    AssetManager, AssetManagerFund, PolicyFunding, Valuation, FeeConfig, ...models });
});
after(async () => { if (!skip) { await mongoose.disconnect(); await rs.stop(); } });

test("audit enum registers the switch and document actions", { skip }, () => {
  for (const a of ["FUND_SWITCH_RECORDED", "SUPPORTING_DOCUMENT_UPLOADED", "SUPPORTING_DOCUMENT_VIEWED", "FEE_CONFIG_UPDATED"]) assert.ok(auditEnum().includes(a), a);
});

test("guards: advisor, future date, missing price, insufficient balance, missing form", { skip }, async () => {
  const body = { sourceFundId: M.pru, destinationFundId: M.mm, mode: "AMOUNT", value: "10000", effectiveDate: "2026-03-10" };
  assert.equal((await call("POST", `${B}/preview`, { user: "advisor", body })).status, 403);
  const future = new Date(Date.now() + 5 * 86400e3).toISOString().slice(0, 10);
  assert.equal((await call("POST", `${B}/preview`, { body: { ...body, effectiveDate: future } })).json.code, "FUTURE_DATE");
  assert.equal((await call("POST", `${B}/preview`, { body: { ...body, effectiveDate: "2026-03-09" } })).json.code, "PRICE_NOT_FOUND");
  assert.equal((await call("POST", `${B}/preview`, { body: { ...body, value: "60000" } })).json.code, "INSUFFICIENT_BALANCE");
  const p = await call("POST", `${B}/preview`, { body });
  assert.equal((await call("POST", B, { body: { ...body, inputHash: p.json.inputHash, confirmed: true, idempotencyKey: key() } })).json.code, "DOCUMENT_REQUIRED");
  assert.equal(await M.Switch.countDocuments(), 0);
});

test("switch posts both legs atomically, links the form, reconciles, and is idempotent", { skip }, async () => {
  const body = { sourceFundId: M.pru, destinationFundId: M.mm, mode: "AMOUNT", value: "10000", effectiveDate: "2026-03-10" };
  const k = key(), documentId = await upload();
  const r = await doSwitch(body, { key: k, documentId });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.switchFee, "0.00"); assert.equal(r.json.source.marketAdjustment, "327.94");
  assert.equal(r.json.source.closingBalance, "40327.94"); assert.equal(r.json.destination.closingBalance, "30000.00");
  assert.equal((await M.Doc.findById(documentId).lean()).status, "LINKED");
  assert.equal(await M.AuditLog.countDocuments({ action: "FUND_SWITCH_RECORDED" }), 1);
  const again = await call("POST", B, { body: { ...body, idempotencyKey: k, confirmed: true, documentId, inputHash: "x" } });
  assert.equal(again.status, 200); assert.equal(again.json.id, r.json.id);
  assert.equal(await M.Switch.countDocuments(), 1);
  // Approved allocation untouched.
  assert.equal(JSON.parse((await M.Policy.findOne({ id: "POL-S1" }).lean()).form.portfolioAllocations)[M.pru], "70");
});

test("later Money Market and Prudential processing read the switched holdings", { skip }, async () => {
  const s = await resolveInterestState({ policy: await M.Policy.findOne({ id: "POL-S1" }).lean(), fundId: M.mm, ...M, isValidId: () => true });
  assert.equal(s.previousClosingBalance, "30000.00"); assert.equal(s.unitsBefore, "30000");
  const policy = await M.Policy.findOne({ id: "POL-S1" }).lean();
  const r = await computeMonthlyBatch({ policy, fundId: M.pru, date: "2026-03-31", ...M });
  assert.ok(r.result, JSON.stringify(r.error));
  assert.equal(r.result.previousClosingBalance, "40327.94");
  assert.equal(r.result.previousUnitPrice, "3.1");
  assert.equal(r.result.unitsHeld, "13009.01354838709677419354838709677");
});

test("concurrent switches cannot share the same free-switch number", { skip }, async () => {
  const body = { sourceFundId: M.mm, destinationFundId: M.pru, mode: "AMOUNT", value: "100", effectiveDate: "2026-03-10" };
  const p = await call("POST", `${B}/preview`, { body });
  const [d1, d2] = [await upload(), await upload()];
  const results = await Promise.all([d1, d2].map((documentId) => call("POST", B, { body: { ...body, inputHash: p.json.inputHash, confirmed: true, documentId, idempotencyKey: key() } })));
  assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
  const failedDoc = results[0].status === 409 ? d1 : d2;
  assert.equal((await M.Doc.findById(failedDoc).lean()).status, "UPLOADED", "form preserved after failed submission");
  assert.equal(await M.Switch.countDocuments(), 2);
});

test("sixth switch in the year pays the policy's switch fee out of the switched amount", { skip }, async () => {
  await M.Policy.updateOne({ id: "POL-S1" }, { $set: { "form.switchFee": "180" } });
  const body = { sourceFundId: M.mm, destinationFundId: M.pru, mode: "AMOUNT", value: "100", effectiveDate: "2026-03-10" };
  for (let i = 0; i < 3; i++) assert.equal((await doSwitch(body)).json.switchFee, "0.00");
  const sixth = await doSwitch({ ...body, value: "1000" });
  assert.equal(sixth.status, 201, JSON.stringify(sixth.json));
  assert.equal(sixth.json.switchNumberInYear, 6); assert.equal(sixth.json.switchFee, "180.00"); assert.equal(sixth.json.netTransfer, "820.00");
  assert.deepEqual(sixth.json.source.rows.map((r) => r.type), ["SWITCH_OUT", "SWITCH_FEE"]);
});

test("switching into a fund the policy does not hold opens it; later interest can use it", { skip }, async () => {
  const r = await doSwitch({ sourceFundId: M.mm, destinationFundId: M.mm2, mode: "PERCENT", value: "10", effectiveDate: "2026-03-10" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.destination.opened, true);
  const s = await resolveInterestState({ policy: await M.Policy.findOne({ id: "POL-S1" }).lean(), fundId: M.mm2, ...M, isValidId: () => true });
  assert.equal(s.eligible, true); assert.equal(s.previousClosingBalance, r.json.destination.closingBalance);
  const list = await call("GET", B);
  assert.ok(list.json.held.some((h) => h.id === M.mm2));
  assert.ok(list.json.records.every((x) => x.document?.status === "LINKED"));
  assert.ok(!JSON.stringify(list.json).includes("signed"), "file bytes are never returned in listings");
});
