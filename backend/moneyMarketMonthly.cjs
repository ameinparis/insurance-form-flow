/**
 * Money Market monthly processing: one immutable PolicyMoneyMarketBatch per policy/fund/date holding three rows
 * (Monthly Interest, Funeral Cover Premium, Administration Fee), saved with its audit entry in one transaction.
 * Fixed unit price BWP 1.00, so each row's units equal its signed money movement.
 * Never writes policies, purchases, funding, valuations, interest deposits or Prudential batches.
 */
const crypto = require("node:crypto");
const Decimal = require("decimal.js").clone({ precision: 80, rounding: 4 });
const { createInvestmentGuards } = require("./investmentAccess.cjs");
const { createFundingGuard } = require("./fundingAccess.cjs");
const { validateDate } = require("./fundValuations.cjs");
const { isFutureMonthlyDate, FUTURE_MONTHLY_MESSAGE } = require("./transactionDates.cjs");
const { MONEY_MARKET_PRICE } = require("./moneyMarket.cjs");
const { resolveInterestState, getLedgerHeadModel, advanceLedgerHead, exact } = require("./interestDeposit.cjs");

const DEC = /^\d+(\.\d+)?$/;
const r2 = (v) => new Decimal(String(v)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const str = (v) => (v == null ? "" : v.toString());
const error = (message, status = 422, code = "STATE_REVIEW") => Object.assign(new Error(message), { status, code });

/** Zero allowed; up to two decimals; no sign. */
function validateMonthlyInterest(value) {
  if (typeof value !== "string" || value.length > 35 || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value))
    throw error("Enter a monthly interest amount of zero or more, with up to two decimal places", 400, "INVALID_AMOUNT");
  return new Decimal(value).toFixed(2);
}

/**
 * Pure, database-free calculation (reusable by future bulk uploads). All inputs/outputs are decimal strings.
 * CB1 = previous + interest; premium = premium × allocation% (cents, half-up); CB2 = CB1 − premium;
 * fee = CB1 × fee% (cents, half-up); CB3 = CB2 − fee. Units = signed movement ÷ 1.00.
 */
function moneyMarketMonthlyCalculation({ previousClosingBalance, unitsBefore, interestAmount, funeralPremium, allocationPercent, adminFeePercent }) {
  const interest = r2(interestAmount);
  const cb1 = r2(new Decimal(previousClosingBalance).plus(interest));
  const fp = r2(new Decimal(funeralPremium).times(allocationPercent).div(100));
  const cb2 = cb1.minus(fp);
  const af = r2(cb1.times(adminFeePercent).div(100));
  const cb3 = cb2.minus(af);
  const price = new Decimal(MONEY_MARKET_PRICE);
  const interestUnits = interest.div(price), funeralUnits = fp.negated().div(price), adminFeeUnits = af.negated().div(price);
  const unitsHeldAfter = new Decimal(unitsBefore).plus(interestUnits).plus(funeralUnits).plus(adminFeeUnits).toSignificantDigits(34);
  return {
    monthlyInterest: interest.toFixed(2), closingBalance1: cb1.toFixed(2),
    funeralPremium: fp.negated().toFixed(2), closingBalance2: cb2.toFixed(2),
    administrationFee: af.negated().toFixed(2), closingBalance3: cb3.toFixed(2),
    interestUnits: interestUnits.toFixed(), funeralUnits: funeralUnits.toFixed(), adminFeeUnits: adminFeeUnits.toFixed(), unitsHeldAfter: unitsHeldAfter.toFixed(),
  };
}

function getMoneyMarketBatchModel(mongoose) {
  if (mongoose.models.PolicyMoneyMarketBatch) return mongoose.models.PolicyMoneyMarketBatch;
  const D = mongoose.Schema.Types.Decimal128;
  const row = new mongoose.Schema({ type: { type: String, required: true }, description: { type: String, required: true },
    movement: { type: D, required: true }, units: { type: D, required: true }, closingBalance: { type: D, required: true } }, { _id: false });
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true }, fundId: { type: String, required: true },
    sequence: { type: Number, required: true }, valuationDate: { type: String, required: true }, accountingMonth: { type: String },
    previousDate: { type: String, required: true }, previousTransaction: { type: String, required: true },
    unitPrice: { type: D, required: true }, unitsBefore: { type: D, required: true }, previousClosingBalance: { type: D, required: true },
    interestAmount: { type: D, required: true }, funeralPremium: { type: D, required: true }, allocationPercent: { type: D, required: true },
    adminFeePercent: { type: D, required: true }, interestUnits: { type: D, required: true }, funeralUnits: { type: D, required: true },
    adminFeeUnits: { type: D, required: true }, unitsHeldAfter: { type: D, required: true },
    rows: { type: [row], required: true, validate: (v) => v.length === 3 },
    purchaseId: { type: String, required: true }, pricingRule: { type: String, required: true }, inputHash: { type: String, required: true },
    authorisedBy: { id: { type: String, required: true }, name: String }, confirmedAt: { type: Date, required: true },
  }, { timestamps: true });
  schema.index({ policyId: 1, fundId: 1, valuationDate: 1 }, { unique: true });
  schema.index({ policyId: 1, fundId: 1, sequence: 1 }, { unique: true });
  // One funeral premium/admin fee per accounting month; legacy records without the key are left untouched.
  schema.index({ policyId: 1, fundId: 1, accountingMonth: 1 }, { unique: true, partialFilterExpression: { accountingMonth: { $type: "string" } } });
  return mongoose.model("PolicyMoneyMarketBatch", schema);
}

const read = (q, session) => (session ? q.session(session) : q).lean();

async function computeMoneyMarketBatch(deps, valuationDate, interestAmount) {
  try { validateDate(valuationDate); } catch { throw error("Select a valid valuation date", 400, "INVALID_DATE"); }
  const interest = validateMonthlyInterest(interestAmount);
  const state = await resolveInterestState(deps);
  if (!state.eligible) throw error(state.reason.replace("adding interest", "monthly processing"), 409, "NOT_ELIGIBLE");
  if ((state.mmBatches || []).some((b) => b.valuationDate === valuationDate)) throw error(`Monthly processing already exists for ${valuationDate}`, 409, "DUPLICATE_BATCH");
  if ((state.mmBatches || []).some((b) => String(b.valuationDate).slice(0, 7) === String(valuationDate).slice(0, 7))) throw error(`Funeral premium and administration fee were already processed for ${String(valuationDate).slice(0, 7)}`, 409, "DUPLICATE_MONTH");
  if (valuationDate <= state.prior.date) throw error(`Select a valuation date after the latest transaction (${state.prior.date})`, 409, "OUT_OF_ORDER");

  const form = deps.policy.form || {};
  const premiumRaw = String(form.funeralPremium ?? "").replace(/,/g, "").trim();
  if (!DEC.test(premiumRaw)) throw error("Funeral premium not configured for this policy", 422, "FUNERAL_PREMIUM_MISSING");
  let allocations = {};
  try { allocations = JSON.parse(form.portfolioAllocations || "{}"); } catch { allocations = {}; }
  // A fund opened by a switch has no approved allocation: no premium is charged there (approved allocation never edited).
  const allocRaw = String(allocations?.[deps.fundId] ?? "").trim() || (state.purchase?.openedBySwitch ? "0" : "");
  if (!DEC.test(allocRaw) || new Decimal(allocRaw).gt(100)) throw error("Approved allocation for this fund could not be read from the policy", 422, "ALLOCATION_MISSING");
  const feeConfig = deps.FeeConfig ? await read(deps.FeeConfig.findOne({ key: "global" }), deps.session) : null;
  const feeRaw = String(feeConfig?.administrationFeePct ?? "").trim();
  if (!DEC.test(feeRaw)) throw error("Administration fee rate is not set in Fee Configuration", 422, "ADMIN_FEE_MISSING");

  const inputs = { previousClosingBalance: state.previousClosingBalance, unitsBefore: state.unitsBefore, interestAmount: interest,
    funeralPremium: exact(premiumRaw).toFixed(), allocationPercent: exact(allocRaw).toFixed(), adminFeePercent: exact(feeRaw).toFixed() };
  const c = moneyMarketMonthlyCalculation(inputs);
  if (new Decimal(c.closingBalance3).lt(0)) throw error("Insufficient balance for allocated premium: deductions exceed the available balance. Flagged for administrator review; nothing was saved.", 422, "PREMIUM_EXCEPTION");
  const result = {
    policyId: deps.policy.id, fundId: deps.fundId, valuationDate, sequence: state.sequence, previousDate: state.prior.date,
    previousTransaction: state.prior.ref, unitPrice: MONEY_MARKET_PRICE, ...inputs,
    interestUnits: c.interestUnits, funeralUnits: c.funeralUnits, adminFeeUnits: c.adminFeeUnits, unitsHeldAfter: c.unitsHeldAfter,
    rows: [
      { type: "MONTHLY_INTEREST", description: "Monthly Interest", movement: c.monthlyInterest, units: c.interestUnits, closingBalance: c.closingBalance1 },
      { type: "FUNERAL_PREMIUM", description: "Funeral Cover Premium", movement: c.funeralPremium, units: c.funeralUnits, closingBalance: c.closingBalance2 },
      { type: "ADMIN_FEE", description: "Administration Fee", movement: c.administrationFee, units: c.adminFeeUnits, closingBalance: c.closingBalance3 },
    ],
    purchaseId: str(state.purchase._id), pricingRule: "MONEY_MARKET_FIXED_1_V1",
  };
  const inputHash = crypto.createHash("sha256").update(JSON.stringify({ ...result, fundingRevision: state.fundingRevision,
    fundingConfirmedAt: state.fundingConfirmedAt, policyStatus: deps.policy.status })).digest("hex");
  return { ...result, inputHash };
}

function createMoneyMarketMonthlyHandlers({ User, Organisation, requireRootOrgAccess, getPolicy, persist, ...deps }) {
  const { requireInvestmentPolicyAccess } = createInvestmentGuards({ User, Organisation, requireRootOrgAccess, getPolicy });
  const { requireFundingManager } = createFundingGuard({ User, Organisation });
  const sendError = (res, e) => { console.error("Money Market monthly error:", e); return res.status(e.code === 11000 ? 409 : e.status || 503).json({
    code: e.code === 11000 ? "STATE_ADVANCED" : e.code || "MONTHLY_UNAVAILABLE",
    message: e.code === 11000 ? "Another transaction was recorded first. Preview again." : e.status ? e.message : "Monthly processing could not be recorded safely. Nothing was saved; retry after verification.",
  }); };
  const preview = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return;
    try { res.json({ status: "PREVIEW", ...await computeMoneyMarketBatch({ ...deps, policy: access.policy, fundId: req.params.fundId }, req.body?.valuationDate, req.body?.interestAmount) }); }
    catch (e) { sendError(res, e); }
  };
  const confirm = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return;
    if (req.body?.confirmed !== true) return res.status(400).json({ code: "NOT_CONFIRMED", message: "Tick the confirmation before processing the month" });
    if (isFutureMonthlyDate(req.body?.valuationDate)) return sendError(res, error(FUTURE_MONTHLY_MESSAGE, 409, "FUTURE_DATE"));
    try {
      const result = await persist(async (session) => {
        const policy = await read(getPolicy().findOne({ id: access.policy.id }), session);
        if (!policy?.clientId) throw error("Client policy not found", 404);
        const p = await computeMoneyMarketBatch({ ...deps, policy, fundId: req.params.fundId, session }, req.body.valuationDate, req.body.interestAmount);
        if (p.inputHash !== req.body.inputHash) throw error("Balances, fees or premiums changed since the preview. Preview again before confirming.", 409, "PREVIEW_STALE");
        return { ...p, authorisedBy: { id: actor.id, name: actor.name }, confirmedAt: new Date() };
      }, req);
      res.status(201).json({ ...result, _id: str(result._id) });
    } catch (e) { sendError(res, e); }
  };
  return { preview, confirm };
}

const DECIMAL_KEYS = ["unitPrice", "unitsBefore", "previousClosingBalance", "interestAmount", "funeralPremium", "allocationPercent",
  "adminFeePercent", "interestUnits", "funeralUnits", "adminFeeUnits", "unitsHeldAfter"];

function registerMoneyMarketMonthly({ app, mongoose, authenticateToken, AuditLog, PolicyMoneyMarketBatch, ...deps }) {
  const Head = getLedgerHeadModel(mongoose);
  let indexReady;
  const ensureIndexes = () => {
    if (!indexReady) indexReady = Promise.all([PolicyMoneyMarketBatch.createIndexes(), Head.createIndexes(), AuditLog.init()]).catch((e) => { indexReady = undefined; throw e; });
    return indexReady;
  };
  const persist = async (compute, req) => {
    await ensureIndexes();
    const session = await mongoose.startSession();
    let saved;
    try {
      await session.withTransaction(async () => {
        const p = await compute(session);
        const D = (v) => mongoose.Types.Decimal128.fromString(String(v));
        const doc = { ...p, accountingMonth: String(p.valuationDate).slice(0, 7) };
        for (const k of DECIMAL_KEYS) doc[k] = D(p[k]);
        doc.rows = p.rows.map((r) => ({ ...r, movement: D(r.movement), units: D(r.units), closingBalance: D(r.closingBalance) }));
        const records = await PolicyMoneyMarketBatch.create([doc], { session });
        await advanceLedgerHead(Head, { policyId: p.policyId, fundId: p.fundId, sequence: p.sequence, ref: `mm-monthly:${records[0]._id}` }, session);
        await AuditLog.create([{
          userId: p.authorisedBy.id, userName: p.authorisedBy.name, action: "MONEY_MARKET_MONTHLY_RECORDED",
          details: `Money Market monthly processing on ${p.valuationDate} recorded for fund ${p.fundId} on policy ${p.policyId}`,
          metadata: p, ipAddress: req.headers?.["x-forwarded-for"] || req.connection?.remoteAddress || "unknown",
          userAgent: req.headers?.["user-agent"] || "unknown",
        }], { session });
        saved = { ...p, _id: records[0]._id };
      }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      return saved;
    } finally { await session.endSession(); }
  };
  const h = createMoneyMarketMonthlyHandlers({ ...deps, PolicyMoneyMarketBatch, persist, isValidId: (id) => mongoose.Types.ObjectId.isValid(id) });
  const base = "/api/policies/:policyId/funds/:fundId/money-market-monthly";
  app.post(`${base}/preview`, authenticateToken, h.preview);
  app.post(base, authenticateToken, h.confirm);
  return { persist };
}

module.exports = { validateMonthlyInterest, moneyMarketMonthlyCalculation, getMoneyMarketBatchModel, computeMoneyMarketBatch, createMoneyMarketMonthlyHandlers, registerMoneyMarketMonthly };
