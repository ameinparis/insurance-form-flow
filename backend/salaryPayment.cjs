'use strict'
/**
 * Living Annuity salary payments, paid only from the policy's Money Market Fund.
 * Configuration (amount + frequency) is shown as soon as the policy exists; only the schedule and
 * processing depend on the initial Money Market unit purchase. Monthly only: annual rules are pending.
 * Writes PolicySalaryPayment + ledger head + AuditLog in one transaction. Never writes policies.
 */
const crypto = require('node:crypto')
const Decimal = require('decimal.js')
const { isMoneyMarket } = require('./moneyMarket.cjs')

const DEFAULT_BOTSWANA_HOLIDAYS = [
  '2026-01-01','2026-04-03','2026-04-04','2026-04-06','2026-05-01','2026-05-14','2026-07-01','2026-07-20','2026-07-21','2026-09-30','2026-10-01','2026-12-25','2026-12-26',
  '2027-01-01','2027-03-26','2027-03-27','2027-03-29','2027-05-01','2027-05-06','2027-07-01','2027-07-19','2027-07-20','2027-09-30','2027-10-01','2027-12-25','2027-12-26','2027-12-27',
]

const fmtDate = (d) => d.toISOString().slice(0, 10)
const isWeekend = (d) => d.getUTCDay() === 0 || d.getUTCDay() === 6
const str = (v) => (v == null ? null : String(v))
const MONEY = /^\d+(\.\d{1,2})?$/
/** Today's calendar date in Botswana (UTC+2, no DST) as yyyy-MM-dd. */
const todayInBotswana = (now = new Date()) => new Date(now.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10)
/** A salary may be processed only on or after its scheduled payment date. */
const isSalaryDue = (scheduledDate, today) => !!scheduledDate && String(scheduledDate) <= String(today)

/** 20th of the month, or the preceding working day (weekends and supplied public holidays). */
function calculateSalaryPaymentDate(year, month, holidays = DEFAULT_BOTSWANA_HOLIDAYS) {
  const set = new Set(holidays)
  const d = new Date(Date.UTC(year, month - 1, 20))
  while (isWeekend(d) || set.has(fmtDate(d))) d.setUTCDate(d.getUTCDate() - 1)
  return fmtDate(d)
}

function normaliseFrequency(raw) {
  if (raw == null || String(raw).trim() === '') return null
  const s = String(raw).trim().toLowerCase()
  if (s.startsWith('annual') || s === 'yearly') return 'Annual'
  if (s.startsWith('month')) return 'Monthly'
  return null
}

const cleanMoney = (v) => {
  if (v == null) return null
  const s = String(v).replace(/[^0-9.\-]/g, '')
  if (s === '' || !/^-?\d+(\.\d+)?$/.test(s)) return null
  return new Decimal(s)
}

/**
 * Salary configuration exactly as reviewed during conversion. Never defaults to zero or Monthly.
 * 1) form.salaryAmount saved at submission (the Review step's figure);
 * 2) legacy: the figure the Review step deducted, recovered from saved values only
 *    (Investment − Purchase Premium − Upfront Commission − Net Investment), flagged as derived.
 */
function resolveSalaryConfig(policy, quote) {
  const form = policy?.form || {}
  const sel = policy?.annuitySelection || {}
  const frequency = normaliseFrequency(form.salaryFrequency) || normaliseFrequency(sel.livingFrequency) || normaliseFrequency(quote?.inputs?.frequency)
  let amount = null, amountSource = null
  const saved = cleanMoney(form.salaryAmount)
  if (saved && saved.gt(0)) { amount = saved.toFixed(2); amountSource = 'reviewed' }
  else {
    const inv = cleanMoney(form.investmentAmount), pp = cleanMoney(form.purchasePremium), net = cleanMoney(form.netInvestment)
    const uc = form.upfrontCommissionEnabled === 'yes' ? cleanMoney(form.upfrontCommission) : new Decimal(0)
    if (inv && pp && net && uc) {
      const derived = inv.minus(pp).minus(uc).minus(net).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      if (derived.gt(0)) { amount = derived.toFixed(2); amountSource = 'derived-from-saved-review' }
    }
  }
  const missing = []
  if (!amount) missing.push('amount')
  if (!frequency) missing.push('frequency')
  return { amount, frequency, amountSource, missing }
}

function salaryConfigurationMessage(config) {
  const missing = []
  if (config.missing.includes('amount')) missing.push('the salary amount')
  if (config.missing.includes('frequency')) missing.push('a recognised salary frequency')
  return `Salary configuration is incomplete: ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} missing. No value has been assumed.`
}

/** First recurring salary period: the calendar month after the initial Money Market purchase. */
function firstSalaryPeriod(purchaseDate) {
  const [y, m] = String(purchaseDate).slice(0, 7).split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}
const nextPeriod = (p) => { const [y, m] = p.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}` }

/** Earliest unpaid period from the first period; payments are sequential, never skipped. */
function nextUnpaidPeriod(first, paidPeriods) {
  let p = first
  while (paidPeriods.has(p)) p = nextPeriod(p)
  return p
}

function getSalaryPaymentModel(mongoose) {
  if (mongoose.models.PolicySalaryPayment) return mongoose.models.PolicySalaryPayment
  const D = mongoose.Schema.Types.Decimal128
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true, index: true },
    fundId: { type: String, required: true, index: true },
    period: { type: String, required: true },
    scheduledDate: { type: String, required: true },
    paymentDate: { type: String, required: true },
    amount: { type: D, required: true },
    units: { type: D },
    unitPrice: { type: D },
    previousClosingBalance: { type: D },
    closingBalance: { type: D },
    status: { type: String, enum: ['PAID', 'FAILED', 'SKIPPED'], default: 'PAID' },
    sequence: { type: Number, default: 1 },
    previousTransaction: { type: String },
    amountSource: { type: String },
    authorisedBy: { id: String, name: String },
  }, { timestamps: true })
  schema.index({ policyId: 1, period: 1 }, { unique: true })
  schema.index({ policyId: 1, fundId: 1, sequence: 1 }, { unique: true })
  return mongoose.model('PolicySalaryPayment', schema, 'policySalaryPayments')
}

const view = (r) => ({
  id: str(r._id), policyId: r.policyId, fundId: r.fundId, period: r.period, scheduledDate: r.scheduledDate,
  paymentDate: r.paymentDate, amount: str(r.amount), units: str(r.units), unitPrice: str(r.unitPrice),
  closingBalance: str(r.closingBalance), status: r.status, sequence: r.sequence,
})

function registerSalaryPayment({ app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess, getPolicy, PolicySalaryPayment, PolicyUnitPurchase, AssetManagerFund, PolicyFunding, PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInterestDeposit, PolicyMoneyMarketBatch, Quotes, holidays, isValidId }) {
  const { createInvestmentGuards } = require('./investmentAccess.cjs')
  const { createFundingGuard } = require('./fundingAccess.cjs')
  const { resolveInterestState, advanceLedgerHead, getLedgerHeadModel, getInterestDepositModel } = require('./interestDeposit.cjs')
  // Real models when not injected, so a missing dependency can never silently skip stored transactions.
  PolicyInterestDeposit = PolicyInterestDeposit || getInterestDepositModel(mongoose)
  PolicyMoneyMarketBatch = PolicyMoneyMarketBatch || require('./moneyMarketMonthly.cjs').getMoneyMarketBatchModel(mongoose)
  const { requireInvestmentPolicyAccess } = createInvestmentGuards({ User, Organisation, requireRootOrgAccess, getPolicy })
  const { requireFundingManager } = createFundingGuard({ User, Organisation })
  const Head = getLedgerHeadModel(mongoose)
  const H = holidays || DEFAULT_BOTSWANA_HOLIDAYS
  const Model = PolicySalaryPayment || getSalaryPaymentModel(mongoose)
  const checkId = isValidId || ((id) => mongoose.Types.ObjectId.isValid(id))
  const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

  const loadQuote = async (policy) => {
    if (!Quotes || !policy.quoteId) return null
    try { return await Quotes.findOne({ quoteId: policy.quoteId }).lean() } catch { return null }
  }
  /** The policy's Money Market fund among its submitted funds (by stored fund type, never by name). */
  const findMoneyMarketFund = async (policy) => {
    let selected = []
    try { selected = JSON.parse(policy.form?.selectedFunds || '[]') } catch { selected = [] }
    for (const f of Array.isArray(selected) ? selected : []) {
      if (!f?.id || !checkId(String(f.id))) continue
      const fund = await AssetManagerFund.findById(String(f.id)).lean()
      if (isMoneyMarket(fund)) return { id: String(fund._id), name: fund.name }
    }
    return null
  }

  const buildSchedule = async (policy, config, mm, historyRows) => {
    if (config.frequency === 'Annual') return { status: 'pending-rules', message: 'Annual salary processing is not yet available; business rules are pending confirmation.' }
    if (config.missing.length) return { status: 'not-configured', message: salaryConfigurationMessage(config) }
    if (!mm) return { status: 'no-money-market', message: 'Salary is paid only from the Money Market Fund, which is not part of this policy.' }
    const purchase = await PolicyUnitPurchase.findOne({ policyId: policy.id, fundId: mm.id, type: 'INITIAL' }).lean()
    if (!purchase?.purchaseDate) return { status: 'awaiting-purchase', message: 'The first salary is scheduled after the initial Money Market unit purchase.' }
    const history = historyRows || await Model.find({ policyId: policy.id }).sort({ period: 1 }).lean()
    const first = firstSalaryPeriod(purchase.purchaseDate)
    const period = nextUnpaidPeriod(first, new Set(history.map((h) => h.period)))
    const year = period.slice(0, 4)
    if (!H.some((h) => h.startsWith(year))) return { status: 'calendar-missing', firstPeriod: first, nextPeriod: period, message: `Public holiday calendar for ${year} is not confirmed.` }
    return { status: 'scheduled', firstPeriod: first, nextPeriod: period, nextScheduledDate: calculateSalaryPaymentDate(Number(year), Number(period.slice(5, 7)), H), purchaseDate: purchase.purchaseDate }
  }

  app.get('/api/policies/:policyId/salary-payments', authenticateToken, async (req, res) => {
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try {
      const policy = access.policy
      const config = resolveSalaryConfig(policy, await loadQuote(policy))
      const mm = await findMoneyMarketFund(policy)
      const rows = await Model.find({ policyId: policy.id }).sort({ period: 1 }).lean()
      const schedule = await buildSchedule(policy, config, mm, rows)
      if (schedule.status === 'scheduled') { schedule.today = todayInBotswana(); schedule.due = isSalaryDue(schedule.nextScheduledDate, schedule.today) }
      const history = rows.map(view)
      res.json({ status: 'available', config: { ...config, sourceFund: mm }, schedule, history,
        // Backwards-compatible fields; null when not configured (never defaulted).
        salaryAmount: config.amount, frequency: config.frequency, nextScheduledDate: schedule.nextScheduledDate || null })
    } catch (e) {
      console.error('Salary lookup error:', e)
      res.status(503).json({ status: 'error', message: 'Salary details could not be loaded.' })
    }
  })

  /** Records one salary period; shared by the individual POST and the central/scheduled run. */
  const paySalaryPeriod = async (policy, actor, period, fundIdHint) => {
    if (!period || !/^\d{4}-\d{2}$/.test(period)) throw fail(400, 'INVALID_PERIOD', 'period (YYYY-MM) required')
    if (policy.status !== 'ACTIVE') throw fail(409, 'NOT_ACTIVE', 'Policy must be Active before salary can be processed')
    const config = resolveSalaryConfig(policy, await loadQuote(policy))
    if (config.missing.length) throw fail(409, 'NOT_CONFIGURED', 'Salary configuration is incomplete; salary cannot be processed')
    if (config.frequency !== 'Monthly') throw fail(409, 'ANNUAL_PENDING', 'Annual salary processing is not yet available')
    const mm = await findMoneyMarketFund(policy)
    if (!mm) throw fail(409, 'NO_MONEY_MARKET', 'Salary is paid only from the Money Market Fund')
    if (fundIdHint && String(fundIdHint) !== mm.id) throw fail(409, 'NOT_MONEY_MARKET', 'Salary can only be paid from the Money Market Fund')
    const schedule = await buildSchedule(policy, config, mm)
    if (schedule.status !== 'scheduled') throw fail(409, 'NOT_SCHEDULED', schedule.message)
    if (period !== schedule.nextPeriod) throw fail(409, 'OUT_OF_ORDER', `The next payable salary period is ${schedule.nextPeriod}`)
    const paymentDate = schedule.nextScheduledDate
    if (!isSalaryDue(paymentDate, todayInBotswana())) throw fail(409, 'NOT_YET_DUE', `The ${period} salary is not due until ${paymentDate}`)
    const session = await mongoose.startSession()
    let saved
    try {
      await session.withTransaction(async () => {
        const state = await resolveInterestState({ policy, fundId: mm.id, session, AssetManagerFund, PolicyFunding, PolicyUnitPurchase, PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInterestDeposit, PolicyMoneyMarketBatch, PolicySalaryPayment: Model, isValidId: checkId })
        if (!state.eligible) throw fail(409, 'NOT_ELIGIBLE', state.reason)
        if (paymentDate < state.prior.date) throw fail(409, 'OUT_OF_ORDER', `A later transaction (${state.prior.date}) already exists; salary must be processed in date order`)
        const amount = new Decimal(config.amount)
        const previous = new Decimal(state.previousClosingBalance)
        if (previous.lt(amount)) throw fail(409, 'INSUFFICIENT_BALANCE', 'Insufficient Money Market balance for this salary payment')
        const closing = previous.minus(amount).toFixed(2)
        const D = (v) => mongoose.Types.Decimal128.fromString(String(v))
        const [doc] = await Model.create([{
          policyId: policy.id, fundId: mm.id, period, scheduledDate: paymentDate, paymentDate,
          amount: D(amount.toFixed(2)), units: D(amount.negated().toFixed(2)), unitPrice: D('1.00'),
          previousClosingBalance: D(previous.toFixed(2)), closingBalance: D(closing), status: 'PAID',
          sequence: state.sequence, previousTransaction: state.prior.ref, amountSource: config.amountSource,
          authorisedBy: { id: actor.id, name: actor.name },
        }], { session })
        await advanceLedgerHead(Head, { policyId: policy.id, fundId: mm.id, sequence: state.sequence, ref: `salary:${doc._id}` }, session)
        await AuditLog.create([{
          userId: checkId(String(actor.id)) ? actor.id : undefined, userName: actor.name, action: 'SALARY_PAYMENT',
          details: `Salary for ${period} paid from ${mm.name} on policy ${policy.id}`,
          metadata: { entityType: 'Policy', entityId: policy.id, policyId: policy.id, fundId: mm.id, period, paymentDate,
            amount: amount.toFixed(2), closingBalance: closing, sequence: state.sequence, amountSource: config.amountSource,
            ref: crypto.randomUUID(), runId: actor.runId },
        }], { session })
        saved = doc
      })
    } finally { await session.endSession() }
    return saved
  }

  app.post('/api/policies/:policyId/salary-payments', authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try {
      const saved = await paySalaryPeriod(access.policy, actor, (req.body || {}).period, (req.body || {}).fundId)
      res.status(201).json({ payment: view(saved) })
    } catch (e) {
      if (e?.code === 11000) return res.status(409).json({ code: 'STATE_ADVANCED', message: 'Salary for this period or sequence was already recorded. Reload and try again.' })
      if (e?.status) return res.status(e.status).json({ code: e.code, message: e.message })
      console.error('Salary payment error:', e)
      res.status(503).json({ code: 'SALARY_UNAVAILABLE', message: 'Salary processing could not be completed safely.' })
    }
  })

  require('./salaryRun.cjs').registerSalaryRun({ app, mongoose, authenticateToken, AuditLog, requireFundingManager, getPolicy,
    Model, loadQuote, findMoneyMarketFund, buildSchedule, paySalaryPeriod, view, resolveSalaryConfig, todayInBotswana, isSalaryDue })
}

module.exports = { todayInBotswana, isSalaryDue, calculateSalaryPaymentDate, getSalaryPaymentModel, registerSalaryPayment, resolveSalaryConfig, salaryConfigurationMessage, firstSalaryPeriod, nextUnpaidPeriod, normaliseFrequency, DEFAULT_BOTSWANA_HOLIDAYS }
