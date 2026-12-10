/**
 * Prudential Investment Return: one immutable PolicyInvestmentReturn per policy/fund/valuation date.
 * Market Value = uploaded return; Units = return ÷ the fund's recorded unit price for that exact date (full precision);
 * Closing Balance = previous closing balance + return; Units Held = previous units held + acquired units.
 * No premiums, fees or market adjustments. Saved with its audit and ledger head advance in ONE transaction.
 * On a shared valuation date, monthly processing comes first and the Investment Return second (client's Excel order).
 * Never changes purchases, monthly batches, valuations, funding, allocations or policies.
 */
const crypto = require("node:crypto");
const Decimal = require("decimal.js").clone({ precision: 80, rounding: 4 });
const { getLedgerHeadModel, advanceLedgerHead } = require("./interestDeposit.cjs");
const { str, read, fail } = require("./bulkShared.cjs");
const switches = () => require("./fundSwitch.cjs");

const MONEY = /^\d{1,13}(\.\d{1,2})?$/;
const full = (v) => new Decimal(String(v)).toSignificantDigits(34).toFixed();
const r2 = (v) => new Decimal(String(v)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const isPrudential = (fund) => String(fund?.type || "").trim().toLowerCase() === "prudential";

/** Positive amounts only, up to two decimals. Zero and negative are rejected. */
function validateInvestmentReturn(v) {
  const s = str(v).replace(/,/g, "").trim();
  if (!MONEY.test(s) || new Decimal(s).lte(0)) throw fail(422, "INVALID_RETURN", "Investment return must be more than zero with up to two decimal places");
  return new Decimal(s).toFixed(2);
}

/** Pure calculation on decimal strings. */
function investmentReturnCalculation({ previousClosingBalance, unitsBefore, investmentReturn, unitPrice }) {
  const amount = r2(investmentReturn);
  const price = new Decimal(String(unitPrice));
  if (price.lte(0)) throw fail(422, "INVALID_PRICE", "Recorded unit price must be more than zero");
  const unitsAcquired = amount.div(price).toSignificantDigits(34);
  return { investmentReturn: amount.toFixed(2), unitsAcquired: unitsAcquired.toFixed(),
    closingBalance: r2(previousClosingBalance).plus(amount).toFixed(2),
    unitsHeldAfter: new Decimal(String(unitsBefore)).plus(unitsAcquired).toSignificantDigits(34).toFixed() };
}

function getInvestmentReturnModel(mongoose) {
  if (mongoose.models.PolicyInvestmentReturn) return mongoose.models.PolicyInvestmentReturn;
  const D = mongoose.Schema.Types.Decimal128;
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true }, fundId: { type: String, required: true },
    sequence: { type: Number, required: true }, valuationDate: { type: String, required: true },
    previousDate: { type: String, required: true }, previousTransaction: { type: String, required: true },
    previousClosingBalance: { type: D, required: true }, investmentReturn: { type: D, required: true },
    unitPrice: { type: D, required: true }, unitsAcquired: { type: D, required: true },
    unitsBefore: { type: D, required: true }, unitsHeldAfter: { type: D, required: true }, closingBalance: { type: D, required: true },
    valuationId: { type: String, required: true }, valuationRevision: { type: Number, required: true },
    inputHash: { type: String, required: true }, uploadRef: { type: String, default: "" },
    authorisedBy: { id: { type: String, required: true }, name: { type: String, default: "" } },
    confirmedAt: { type: Date, required: true },
  }, { timestamps: true });
  schema.index({ policyId: 1, fundId: 1, valuationDate: 1 }, { unique: true });
  schema.index({ policyId: 1, fundId: 1, sequence: 1 }, { unique: true });
  return mongoose.model("PolicyInvestmentReturn", schema);
}

const view = (r) => ({ id: str(r._id), policyId: r.policyId, fundId: r.fundId, sequence: r.sequence, valuationDate: r.valuationDate,
  previousClosingBalance: str(r.previousClosingBalance), investmentReturn: str(r.investmentReturn), unitPrice: str(r.unitPrice),
  unitsAcquired: str(r.unitsAcquired), unitsBefore: str(r.unitsBefore), unitsHeldAfter: str(r.unitsHeldAfter),
  closingBalance: str(r.closingBalance), authorisedBy: r.authorisedBy, confirmedAt: r.confirmedAt });

/** Units held from stored records: purchase + monthly batch deductions (legacy batches deduct nothing) + prior returns. */
function storedUnitsHeld(purchase, batches, returns) {
  let u = new Decimal(str(purchase.units));
  for (const b of batches) {
    if (b.funeralUnits == null) continue;
    u = u.plus(str(b.funeralUnits));
    if (b.adminFeeUnits != null) u = u.plus(str(b.adminFeeUnits));
  }
  for (const r of returns) u = u.plus(str(r.unitsAcquired));
  return u.toSignificantDigits(34).toFixed();
}

/** Throws status-bearing errors; returns the record to save. */
async function computeInvestmentReturn(deps, valuationDate, amountInput) {
  const { policy, fundId, session, PolicyFunding, PolicyUnitPurchase, PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInvestmentReturn, Valuation, AssetManagerFund, Head } = deps;
  const amount = validateInvestmentReturn(amountInput);
  const fid = String(fundId);
  if (String(policy.status || "").toUpperCase() !== "ACTIVE") throw fail(409, "NOT_ACTIVE", `Policy must be Active (current status: ${policy.status || "unknown"})`);
  const fund = await read(AssetManagerFund.findById(fid).select("type"), session);
  if (!isPrudential(fund)) throw fail(400, "NOT_PRUDENTIAL", "Investment returns are only available for Prudential funds");
  let allocations = {}; try { allocations = JSON.parse(policy.form?.portfolioAllocations || "{}"); } catch { allocations = {}; }
  const alloc = str(allocations?.[fid]).trim();
  const legs = await switches().loadSwitchLegs(null, policy.id, fid, session);
  const openedBySwitch = alloc === "" && legs.some((l) => l.side === "destination");
  if (!openedBySwitch && (!/^\d+(\.\d+)?$/.test(alloc) || new Decimal(alloc).lte(0) || new Decimal(alloc).gt(100))) throw fail(422, "ALLOCATION_MISSING", "Approved allocation for this fund could not be read from the policy");
  const funding = await read(PolicyFunding.findOne({ policyId: policy.id }), session);
  if (funding?.status !== "confirmed") throw fail(409, "FUNDING_NOT_CONFIRMED", "Funds must be confirmed first");
  const purchase = await read(PolicyUnitPurchase.findOne({ policyId: policy.id, fundId: fid, type: "INITIAL" }), session) || switches().openingFromSwitch(legs);
  if (!purchase) throw fail(409, "NO_PURCHASE", "Initial units must be purchased first");

  const legacy = PolicyMarketAdjustment ? await read(PolicyMarketAdjustment.find({ policyId: policy.id, fundId: fid }), session) : [];
  const batches = await read(PolicyMonthlyBatch.find({ policyId: policy.id, fundId: fid }), session);
  const returns = await read(PolicyInvestmentReturn.find({ policyId: policy.id, fundId: fid }), session);
  const head = Head ? await read(Head.findOne({ policyId: policy.id, fundId: fid }), session) : null;
  if (returns.some((r) => r.valuationDate === valuationDate)) throw fail(409, "DUPLICATE_RETURN", `An investment return already exists for ${valuationDate}`);
  const candidates = [
    { date: purchase.purchaseDate, balance: str(purchase.closingBalance), sequence: 0, kind: "purchase", ref: `purchase:${purchase._id}` },
    ...legacy.map((a) => ({ date: a.valuationDate, balance: str(a.newClosingBalance), sequence: a.sequence, kind: "adjustment", ref: `adjustment:${a._id || a.sequence}` })),
    ...batches.map((b) => ({ date: b.valuationDate, balance: str(b.rows[2].closingBalance), sequence: b.sequence, kind: "batch", ref: `batch:${b._id || b.sequence}` })),
    ...returns.map((r) => ({ date: r.valuationDate, balance: str(r.closingBalance), sequence: r.sequence, kind: "return", ref: `return:${r._id || r.sequence}` })),
    ...legs.map((l) => ({ date: l.date, balance: l.balance, sequence: l.sequence, kind: "switch", ref: l.ref })),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.sequence - b.sequence));
  const prior = candidates[candidates.length - 1];
  if (valuationDate < prior.date || (valuationDate === prior.date && prior.kind !== "batch"))
    throw fail(409, "OUT_OF_ORDER", `Select a valuation date on or after the latest transaction (${prior.date}); on the same date, monthly processing must come first`);

  const valuation = await read(Valuation.findOne({ fundId: fid, valuationDate }), session);
  if (!valuation) throw fail(404, "PRICE_NOT_FOUND", `No unit price recorded for this fund on ${valuationDate}. Record it in Investment Managers first.`);
  const unitPrice = full(str(valuation.unitPrice));
  const sequence = Math.max(0, head?.sequence || 0, ...legacy.map((a) => a.sequence || 0), ...batches.map((b) => b.sequence || 0), ...returns.map((r) => r.sequence || 0), ...legs.map((l) => l.sequence || 0)) + 1;
  const unitsBefore = new Decimal(storedUnitsHeld(purchase, batches, returns)).plus(switches().sumUnits(legs)).toSignificantDigits(34).toFixed();
  const previousClosingBalance = r2(prior.balance).toFixed(2);
  const calc = investmentReturnCalculation({ previousClosingBalance, unitsBefore, investmentReturn: amount, unitPrice });
  if (new Decimal(calc.closingBalance).lt(0)) throw fail(409, "NEGATIVE_BALANCE", "The resulting balance would be negative");
  const inputHash = crypto.createHash("sha256").update(JSON.stringify({ policyId: policy.id, fundId: fid, valuationDate, previousTransaction: prior.ref, sequence,
    previousClosingBalance, unitsBefore, unitPrice, valuationId: String(valuation._id), valuationRevision: valuation.revision, ...calc })).digest("hex");
  return { policyId: policy.id, fundId: fid, sequence, valuationDate, previousDate: prior.date, previousTransaction: prior.ref,
    previousClosingBalance, unitsBefore, unitPrice, ...calc, valuationId: String(valuation._id), valuationRevision: valuation.revision, inputHash };
}

const DECIMAL_KEYS = ["previousClosingBalance", "investmentReturn", "unitPrice", "unitsAcquired", "unitsBefore", "unitsHeldAfter", "closingBalance"];

function registerPrudentialReturn({ app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess, getPolicy }) {
  const PolicyInvestmentReturn = getInvestmentReturnModel(mongoose);
  const Head = getLedgerHeadModel(mongoose);
  let indexReady;
  const ensureIndexes = () => {
    if (!indexReady) indexReady = Promise.all([PolicyInvestmentReturn.createIndexes(), Head.createIndexes(), AuditLog.init()]).catch((e) => { indexReady = undefined; throw e; });
    return indexReady;
  };
  /** One transaction per client: return record + ledger head + audit. */
  const persist = async (compute, req) => {
    await ensureIndexes();
    const session = await mongoose.startSession();
    let saved;
    try {
      await session.withTransaction(async () => {
        const p = await compute(session);
        const doc = { ...p };
        for (const k of DECIMAL_KEYS) doc[k] = mongoose.Types.Decimal128.fromString(String(p[k]));
        const records = await PolicyInvestmentReturn.create([doc], { session });
        await advanceLedgerHead(Head, { policyId: p.policyId, fundId: p.fundId, sequence: p.sequence, ref: `return:${records[0]._id}` }, session);
        await AuditLog.create([{ userId: p.authorisedBy.id, userName: p.authorisedBy.name, action: "PRUDENTIAL_INVESTMENT_RETURN_RECORDED",
          details: `Investment return of BWP ${p.investmentReturn} on ${p.valuationDate} recorded for fund ${p.fundId} on policy ${p.policyId}`,
          metadata: p, ipAddress: req.headers?.["x-forwarded-for"] || req.connection?.remoteAddress || "unknown", userAgent: req.headers?.["user-agent"] || "unknown" }], { session });
        saved = { ...p, _id: records[0]._id };
      }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      return saved;
    } finally { await session.endSession(); }
  };
  // Read-only list for the statement, behind the same policy access guard as monthly batches.
  const { createInvestmentGuards } = require("./investmentAccess.cjs");
  const { requireInvestmentPolicyAccess } = createInvestmentGuards({ User, Organisation, requireRootOrgAccess, getPolicy });
  app.get("/api/policies/:policyId/investment-returns", authenticateToken, async (req, res) => {
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return;
    try { res.json((await PolicyInvestmentReturn.find({ policyId: access.policy.id }).lean()).map(view)); }
    catch (e) { console.error("Investment return list error:", e); res.status(500).json({ message: "Failed to load investment returns" }); }
  });
  return { PolicyInvestmentReturn, Head, persist };
}

module.exports = { validateInvestmentReturn, investmentReturnCalculation, getInvestmentReturnModel, computeInvestmentReturn, storedUnitsHeld, isPrudential, view, registerPrudentialReturn };
