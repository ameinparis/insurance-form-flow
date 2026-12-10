/** Phase 4A: append-only Money Market interest. Writes interest + audit atomically, never policies or purchases. */
const crypto = require("node:crypto");
const Decimal = require("decimal.js").clone({ precision: 80, rounding: 4 });
const { createInvestmentGuards } = require("./investmentAccess.cjs");
const { createFundingGuard } = require("./fundingAccess.cjs");
const { validateDate } = require("./fundValuations.cjs");
const { MONEY_MARKET_PRICE, isMoneyMarket, assertMoneyMarketPrice } = require("./moneyMarket.cjs");
const switchLegs = (...a) => require("./fundSwitch.cjs").loadSwitchLegs(...a);
const openingFromSwitch = (l) => require("./fundSwitch.cjs").openingFromSwitch(l);

const str = (v) => v == null ? "" : v.toString();
const error = (message, status = 422, code = "STATE_REVIEW") => Object.assign(new Error(message), { status, code });
const read = (q, session) => (session ? q.session(session) : q).lean();
function exact(v) {
  const d = new Decimal(str(v));
  if (!d.isFinite() || d.sd() > 34) throw error("Amount or holdings exceed supported decimal precision; review before proceeding.");
  return d;
}
function validateAmount(value) {
  if (typeof value !== "string" || value.length > 35 || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value))
    throw error("Enter a positive interest amount with up to two decimal places", 400, "INVALID_AMOUNT");
  const amount = exact(value);
  if (!amount.gt(0)) throw error("Interest amount must be greater than zero", 400, "INVALID_AMOUNT");
  return amount.toFixed(2);
}

function getInterestDepositModel(mongoose) {
  if (mongoose.models.PolicyInterestDeposit) return mongoose.models.PolicyInterestDeposit;
  const D = mongoose.Schema.Types.Decimal128;
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true }, fundId: { type: String, required: true },
    fundName: String, assetManagerId: String, fundType: { type: String, enum: ["Money Market"], required: true },
    type: { type: String, enum: ["INTEREST_ON_DEPOSIT"], required: true },
    transactionDate: { type: String, required: true }, sequence: { type: Number, required: true },
    interestAmount: { type: D, required: true }, unitPrice: { type: D, required: true }, addedUnits: { type: D, required: true },
    unitsBefore: { type: D, required: true }, unitsHeldAfter: { type: D, required: true },
    previousClosingBalance: { type: D, required: true }, closingBalance: { type: D, required: true },
    purchaseId: { type: String, required: true }, previousTransaction: { type: String, required: true },
    pricingRule: { type: String, required: true }, inputHash: { type: String, required: true },
    authorisedBy: { id: { type: String, required: true }, name: String }, confirmedAt: { type: Date, required: true },
  }, { timestamps: true });
  schema.index({ policyId: 1, fundId: 1, transactionDate: 1 }, { unique: true });
  schema.index({ policyId: 1, fundId: 1, sequence: 1 }, { unique: true });
  return mongoose.model("PolicyInterestDeposit", schema);
}

/** One head row per policy fund. Every Money Market writer updates it inside its transaction, so concurrent
 * writers to different collections (interest vs monthly) conflict instead of both claiming the same sequence. */
function getLedgerHeadModel(mongoose) {
  if (mongoose.models.PolicyFundLedgerHead) return mongoose.models.PolicyFundLedgerHead;
  const schema = new mongoose.Schema({ policyId: { type: String, required: true }, fundId: { type: String, required: true },
    sequence: { type: Number, required: true }, ref: String }, { timestamps: true });
  schema.index({ policyId: 1, fundId: 1 }, { unique: true });
  return mongoose.model("PolicyFundLedgerHead", schema);
}
async function advanceLedgerHead(Head, { policyId, fundId, sequence, ref }, session) {
  await Head.findOneAndUpdate({ policyId, fundId }, { $set: { sequence, ref } }, { upsert: true, session });
}

const view = (r) => ({
  id: str(r._id), policyId: r.policyId, fundId: r.fundId, fundName: r.fundName, fundType: r.fundType,
  type: r.type, transactionDate: r.transactionDate, sequence: r.sequence,
  interestAmount: str(r.interestAmount), unitPrice: str(r.unitPrice), addedUnits: str(r.addedUnits),
  unitsBefore: str(r.unitsBefore), unitsHeldAfter: str(r.unitsHeldAfter), previousClosingBalance: str(r.previousClosingBalance),
  closingBalance: str(r.closingBalance), authorisedBy: r.authorisedBy, confirmedAt: r.confirmedAt,
});

/** Read-only statement shape for stored Money Market monthly batches (same row layout as Prudential batches). */
const mmView = (b) => ({ id: str(b._id), fundId: b.fundId, sequence: b.sequence, valuationDate: b.valuationDate, kind: "MONEY_MARKET",
  newUnitPrice: str(b.unitPrice), interestUnits: str(b.interestUnits), funeralUnits: str(b.funeralUnits), adminFeeUnits: str(b.adminFeeUnits),
  unitsHeldAfter: str(b.unitsHeldAfter), authorisedBy: b.authorisedBy, confirmedAt: b.confirmedAt,
  rows: (b.rows || []).map(r => ({ type: r.type, description: r.description, movement: str(r.movement), closingBalance: str(r.closingBalance) })) });

async function resolveInterestState({ policy, fundId, session, AssetManagerFund, PolicyFunding, PolicyUnitPurchase, PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInterestDeposit, PolicyMoneyMarketBatch, PolicySalaryPayment, isValidId = () => true }) {
  if (!isValidId(fundId)) throw error("Invalid fund ID", 400, "INVALID_FUND");
  let selected;
  try { selected = JSON.parse(policy.form?.selectedFunds || "[]"); } catch { selected = []; }
  const saved = Array.isArray(selected) ? selected.find(f => String(f?.id) === fundId) : null;
  // Fund switches can open a holding in a fund outside the approved selection.
  const legs = await switchLegs(null, policy.id, fundId, session);
  if (!saved && !legs.some(l => l.side === "destination")) throw error("This fund is not part of this policy", 404, "FUND_NOT_IN_POLICY");
  const fund = await read(AssetManagerFund.findById(fundId), session);
  if (!fund || (saved?.assetManagerId && String(saved.assetManagerId) !== String(fund.assetManagerId)))
    throw error("Fund ownership could not be verified", 422, "FUND_OWNERSHIP");
  const query = { policyId: policy.id, fundId };
  const deposits = await read(PolicyInterestDeposit.find(query), session);
  const mmBatches = PolicyMoneyMarketBatch ? await read(PolicyMoneyMarketBatch.find(query), session) : [];
  const salaries = PolicySalaryPayment ? await read(PolicySalaryPayment.find(query), session) : [];
  if (!isMoneyMarket(fund)) return { fund, deposits, mmBatches, eligible: false, reason: "Interest on Deposit is only available for Money Market funds" };
  if (policy.status !== "ACTIVE") return { fund, deposits, mmBatches, eligible: false, reason: "Policy must be Active before adding interest" };
  const funding = await read(PolicyFunding.findOne({ policyId: policy.id }), session);
  if (funding?.status !== "confirmed") return { fund, deposits, mmBatches, eligible: false, reason: "Policy funding must be confirmed first" };
  const purchase = await read(PolicyUnitPurchase.findOne({ ...query, type: "INITIAL" }), session) || openingFromSwitch(legs);
  if (!purchase) return { fund, deposits, mmBatches, eligible: false, reason: "Initial units must be purchased first" };
  const legacy = PolicyMarketAdjustment ? await read(PolicyMarketAdjustment.find(query), session) : [];
  const batches = PolicyMonthlyBatch ? await read(PolicyMonthlyBatch.find(query), session) : [];
  const candidates = [
    { date: purchase.purchaseDate, price: str(purchase.unitPrice), balance: str(purchase.closingBalance), sequence: 0, ref: `purchase:${purchase._id}` },
    ...legacy.map(a => ({ date: a.valuationDate, price: str(a.newUnitPrice), balance: str(a.newClosingBalance), sequence: a.sequence, ref: `adjustment:${a._id}` })),
    ...batches.map(b => ({ date: b.valuationDate, price: str(b.newUnitPrice), balance: str(b.rows?.[2]?.closingBalance), sequence: b.sequence, ref: `batch:${b._id}` })),
    ...deposits.map(d => ({ date: d.transactionDate, price: str(d.unitPrice), balance: str(d.closingBalance), sequence: d.sequence, ref: `interest:${d._id}` })),
    ...mmBatches.map(b => ({ date: b.valuationDate, price: str(b.unitPrice), balance: str(b.rows?.[2]?.closingBalance), sequence: b.sequence, ref: `mm-monthly:${b._id}` })),
    ...salaries.map(s => ({ date: s.paymentDate, price: str(1), balance: str(s.closingBalance || s.amount), sequence: s.sequence || 0, ref: `salary:${s._id}` })),
    ...legs.map(l => ({ date: l.date, price: l.price, balance: l.balance, sequence: l.sequence, ref: l.ref })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.sequence - b.sequence);
  const prior = candidates[candidates.length - 1];
  for (const c of candidates) {
    validateDate(c.date);
    if (!Number.isInteger(c.sequence) || c.sequence < 0 || exact(c.balance).lt(0) || exact(c.balance).dp() > 2)
      throw error("Stored transaction state requires review");
  }
  assertMoneyMarketPrice(fund, purchase.unitPrice);
  assertMoneyMarketPrice(fund, prior.price);
  // Unit movements exactly once, never balance/price nor cumulative snapshots.
  const units = batches.reduce((u, b) => b.funeralUnits == null ? u : u.plus(exact(b.funeralUnits)).plus(b.adminFeeUnits == null ? 0 : exact(b.adminFeeUnits)), exact(purchase.units));
  const withInterest = deposits.reduce((u, d) => u.plus(exact(d.addedUnits)), units);
  const held = mmBatches.reduce((u, b) => u.plus(exact(b.interestUnits)).plus(exact(b.funeralUnits)).plus(exact(b.adminFeeUnits)), withInterest);
  const heldAfterSalary = legs.reduce((u, l) => u.plus(exact(l.units)), salaries.reduce((u, s) => u.minus(exact(str(s.amount))), held));
  if (heldAfterSalary.lt(0)) throw error("Stored units require review");
  return { fund, deposits, mmBatches, purchase, prior, eligible: true, unitsBefore: exact(heldAfterSalary).toFixed(),
    previousClosingBalance: exact(prior.balance).toFixed(2), sequence: Math.max(...candidates.map(c => c.sequence)) + 1,
    fundingRevision: funding.revision, fundingConfirmedAt: funding.confirmedAt };
}

async function computeInterestDeposit(deps, transactionDate, interestAmount) {
  try { validateDate(transactionDate); } catch { throw error("Select a valid transaction date", 400, "INVALID_DATE"); }
  const amount = validateAmount(interestAmount);
  const state = await resolveInterestState(deps);
  if (!state.eligible) throw error(state.reason, 409, "NOT_ELIGIBLE");
  if (state.deposits.some(d => d.transactionDate === transactionDate)) throw error("Interest already recorded for this fund and date", 409, "DUPLICATE_INTEREST");
  if (transactionDate <= state.prior.date) throw error(`Select a date after the latest transaction (${state.prior.date})`, 409, "OUT_OF_ORDER");
  const addedUnits = exact(new Decimal(amount).div(MONEY_MARKET_PRICE)).toFixed();
  const result = { policyId: deps.policy.id, fundId: deps.fundId, fundName: state.fund.name,
    assetManagerId: str(state.fund.assetManagerId), fundType: state.fund.type, type: "INTEREST_ON_DEPOSIT", transactionDate,
    sequence: state.sequence, interestAmount: amount, unitPrice: MONEY_MARKET_PRICE, addedUnits, unitsBefore: state.unitsBefore,
    unitsHeldAfter: exact(new Decimal(state.unitsBefore).plus(addedUnits)).toFixed(), previousClosingBalance: state.previousClosingBalance,
    closingBalance: exact(new Decimal(state.previousClosingBalance).plus(amount)).toFixed(2),
    purchaseId: str(state.purchase._id), previousTransaction: state.prior.ref, pricingRule: "MONEY_MARKET_FIXED_1_V1" };
  const inputHash = crypto.createHash("sha256").update(JSON.stringify({ ...result, fundingRevision: state.fundingRevision,
    fundingConfirmedAt: state.fundingConfirmedAt, policyStatus: deps.policy.status })).digest("hex");
  return { ...result, inputHash };
}

function createInterestDepositHandlers({ User, Organisation, requireRootOrgAccess, getPolicy, persist, ...deps }) {
  const { requireInvestmentPolicyAccess } = createInvestmentGuards({ User, Organisation, requireRootOrgAccess, getPolicy });
  const { requireFundingManager } = createFundingGuard({ User, Organisation });
  const sendError = (res, e) => res.status(e.code === 11000 ? 409 : e.status || (e.validation ? 422 : 503)).json({
    code: e.code === 11000 ? "STATE_ADVANCED" : e.code || "INTEREST_UNAVAILABLE",
    message: e.code === 11000 ? "Another interest transaction was recorded first. Preview again." : e.status || e.validation ? e.message : "Interest could not be recorded or loaded safely. No partial confirmation was accepted; retry after verification.",
  });
  const list = async (req, res) => {
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return;
    try {
      const state = await resolveInterestState({ ...deps, policy: access.policy, fundId: req.params.fundId });
      res.json({ policyStatus: access.policy.status, fundType: state.fund.type, eligible: state.eligible, canAddInterest: state.eligible && access.permissions.canExecuteInvestmentTransactions, canProcessMonthly: state.eligible && access.permissions.canExecuteInvestmentTransactions,
        reason: state.reason || "", records: state.deposits.map(view), monthlyBatches: (state.mmBatches || []).map(mmView) });
    } catch (e) {
      // Ineligible legacy holdings must not hide the immutable statement history.
      if (e.validation || e.status === 422) {
        try {
          const fund = await deps.AssetManagerFund.findById(req.params.fundId).lean();
          const records = await deps.PolicyInterestDeposit.find({ policyId: access.policy.id, fundId: req.params.fundId }).lean();
          const mm = deps.PolicyMoneyMarketBatch ? await deps.PolicyMoneyMarketBatch.find({ policyId: access.policy.id, fundId: req.params.fundId }).lean() : [];
          return res.json({ policyStatus: access.policy.status, fundType: fund?.type || "", eligible: false, canAddInterest: false, reason: e.message, records: records.map(view), monthlyBatches: mm.map(mmView) });
        } catch (readError) { return sendError(res, readError); }
      }
      sendError(res, e);
    }
  };
  const preview = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return;
    try { res.json({ status: "PREVIEW", ...await computeInterestDeposit({ ...deps, policy: access.policy, fundId: req.params.fundId }, req.body?.transactionDate, req.body?.interestAmount) }); }
    catch (e) { sendError(res, e); }
  };
  const confirm = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return;
    if (req.body?.confirmed !== true) return res.status(400).json({ message: "Tick the confirmation before recording interest" });
    try {
      const result = await persist(async session => {
        // Re-read the approved record in the transaction; never trust preview totals.
        const policy = await read(getPolicy().findOne({ id: access.policy.id }), session);
        if (!policy?.clientId) throw error("Client policy not found", 404);
        const p = await computeInterestDeposit({ ...deps, policy, fundId: req.params.fundId, session }, req.body.transactionDate, req.body.interestAmount);
        if (p.inputHash !== req.body.inputHash) throw error("Inputs or holdings changed since preview. Preview again.", 409, "PREVIEW_STALE");
        return { ...p, authorisedBy: { id: actor.id, name: actor.name }, confirmedAt: new Date() };
      }, req);
      res.status(201).json(view(result));
    } catch (e) { sendError(res, e); }
  };
  return { list, preview, confirm };
}

function registerInterestDeposits({ app, mongoose, authenticateToken, AuditLog, ...deps }) {
  const PolicyInterestDeposit = getInterestDepositModel(mongoose);
  const Head = getLedgerHeadModel(mongoose);
  let indexReady;
  const ensureIndexes = () => {
    if (!indexReady) indexReady = Promise.all([PolicyInterestDeposit.createIndexes(), Head.createIndexes(), AuditLog.init()]).catch(e => { indexReady = undefined; throw e; });
    return indexReady;
  };
  const persist = async (compute, req) => {
    await ensureIndexes();
    const session = await mongoose.startSession();
    let saved;
    try {
      await session.withTransaction(async () => {
        const p = await compute(session);
        const decimal = { ...p };
        for (const key of ["interestAmount", "unitPrice", "addedUnits", "unitsBefore", "unitsHeldAfter", "previousClosingBalance", "closingBalance"])
          decimal[key] = mongoose.Types.Decimal128.fromString(p[key]);
        const records = await PolicyInterestDeposit.create([decimal], { session });
        await advanceLedgerHead(Head, { policyId: p.policyId, fundId: p.fundId, sequence: p.sequence, ref: `interest:${records[0]._id}` }, session);
        await AuditLog.create([{
          userId: p.authorisedBy.id, userName: p.authorisedBy.name, action: "INTEREST_ON_DEPOSIT_RECORDED",
          details: `Interest on Deposit recorded for fund ${p.fundId} on policy ${p.policyId}`,
          metadata: p, ipAddress: req.headers?.["x-forwarded-for"] || req.connection?.remoteAddress || "unknown",
          userAgent: req.headers?.["user-agent"] || "unknown",
        }], { session });
        saved = records[0].toObject();
      }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      return saved;
    } finally { await session.endSession(); }
  };
  const h = createInterestDepositHandlers({ ...deps, PolicyInterestDeposit, persist, isValidId: id => mongoose.Types.ObjectId.isValid(id) });
  const base = "/api/policies/:policyId/funds/:fundId/interest-deposits";
  app.get(base, authenticateToken, h.list);
  app.post(`${base}/preview`, authenticateToken, h.preview);
  app.post(base, authenticateToken, h.confirm);
  return { PolicyInterestDeposit };
}
module.exports = { validateAmount, getInterestDepositModel, getLedgerHeadModel, advanceLedgerHead, exact, resolveInterestState, computeInterestDeposit, createInterestDepositHandlers, registerInterestDeposits };