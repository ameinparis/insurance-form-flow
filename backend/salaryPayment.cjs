'use strict'
const mongoose = require('mongoose')
const crypto = require('node:crypto')

const DEFAULT_BOTSWANA_HOLIDAYS = [
  '2026-01-01','2026-04-03','2026-04-04','2026-04-06','2026-05-01','2026-05-14','2026-07-01','2026-07-20','2026-07-21','2026-09-30','2026-10-01','2026-12-25','2026-12-26',
  '2027-01-01','2027-03-26','2027-03-27','2027-03-29','2027-05-01','2027-05-06','2027-07-01','2027-07-19','2027-07-20','2027-09-30','2027-10-01','2027-12-25','2027-12-26','2027-12-27',
]

async function resolveFrequency(policy, Quotes) {
  const sel = policy.annuitySelection || {}
  if (sel.livingFrequency) return sel.livingFrequency
  if (Quotes && policy.quoteId) {
    try {
      const q = await Quotes.findOne({ quoteId: policy.quoteId }).lean()
      if (q?.inputs?.frequency) return String(q.inputs.frequency)
    } catch (e) {}
  }
  return null
}
function fmtDate(d) { return d.toISOString().slice(0,10) }

function calculateSalaryPaymentDate(year, month, holidays = DEFAULT_BOTSWANA_HOLIDAYS) {
  const set = new Set(holidays)
  let d = new Date(Date.UTC(year, month - 1, 20))
  while (isWeekend(d) || set.has(fmtDate(d))) {
    d.setUTCDate(d.getUTCDate() - 1)
  }
  return fmtDate(d)
}

function getSalaryPaymentModel(mongoose) {
  if (mongoose.models.PolicySalaryPayment) return mongoose.models.PolicySalaryPayment
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true, index: true },
    fundId: { type: String, required: true, index: true },
    period: { type: String, required: true },
    scheduledDate: { type: String, required: true },
    paymentDate: { type: String, required: true },
    amount: { type: mongoose.Schema.Types.Decimal128, required: true },
    closingBalance: { type: mongoose.Schema.Types.Decimal128 },
    status: { type: String, enum: ['PAID','FAILED','SKIPPED'], default: 'PAID' },
    sequence: { type: Number, default: 1 },
  }, { timestamps: true })
  schema.index({ policyId: 1, period: 1 }, { unique: true })
  return mongoose.model('PolicySalaryPayment', schema, 'policySalaryPayments')
}

function registerSalaryPayment({ app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess, getPolicy, PolicySalaryPayment, PolicyUnitPurchase, AssetManagerFund, PolicyFunding, PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInterestDeposit, PolicyMoneyMarketBatch, Quotes, holidays, isValidId }) {
  const { createInvestmentGuards } = require('./investmentAccess.cjs')
  const { createFundingGuard } = require('./fundingAccess.cjs')
  const interestDeposit = require('./interestDeposit.cjs')
  const { resolveInterestState, advanceLedgerHead, getLedgerHeadModel } = interestDeposit
  const { requireInvestmentPolicyAccess } = createInvestmentGuards({ User, Organisation, requireRootOrgAccess, getPolicy })
  const { requireFundingManager } = createFundingGuard({ User, Organisation })
  const Head = getLedgerHeadModel(mongoose)
  const H = holidays || DEFAULT_BOTSWANA_HOLIDAYS
  const Model = PolicySalaryPayment || getSalaryPaymentModel(mongoose)
  const checkId = isValidId || ((id) => mongoose.Types.ObjectId.isValid(id))

  const sendError = (res, e) => res.status(e.code === 11000 ? 409 : e.status || 503).json({
    code: e.code === 11000 ? 'STATE_ADVANCED' : e.code || 'SALARY_UNAVAILABLE',
    message: e.message || 'Salary processing could not be completed safely.',
  })

  app.get('/api/policies/:id/salary-payments', authenticateToken, async (req, res) => {
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try {
      const policy = access.policy
      const sel = policy.annuitySelection || {}
      const freq = await resolveFrequency(policy, Quotes)
      if (!freq) return res.status(400).json({ status: 'unavailable', message: 'Income frequency not configured' })
      if (freq.toLowerCase().startsWith('annual')) {
        const now = new Date()
        const next = calculateSalaryPaymentDate(now.getUTCFullYear(), now.getUTCMonth() + 1, H)
        const history = await Model.find({ policyId: policy.id }).sort({ period: 1 }).lean()
        return res.json({ status: 'available', nextScheduledDate: next, frequency: freq, salaryAmount: sel.livingAnnuityAmount, history })
      }
      let investmentDate = null
      if (PolicyUnitPurchase) {
        const purchase = await PolicyUnitPurchase.findOne({ policyId: policy.id, type: 'INITIAL' }).lean()
        if (purchase?.purchaseDate) investmentDate = new Date(purchase.purchaseDate)
      }
      if (!investmentDate) return res.status(400).json({ status: 'unavailable', message: 'Initial investment date unavailable' })
      const history = await Model.find({ policyId: policy.id }).sort({ period: 1 }).lean()
      const paidPeriods = new Set(history.map(h => h.period))
      let fy = investmentDate.getUTCFullYear(), fm = investmentDate.getUTCMonth() + 2
      if (fm > 12) { fm -= 12; fy += 1 }
      const firstPeriod = `${fy}-${String(fm).padStart(2,'0')}`
      const now = new Date()
      const nowPeriod = `${now.getUTCFullYear()}-${String(now.getUTCMonth()+1).padStart(2,'0')}`
      let nextPeriod = null
      let overdue = []
      let cy = fy, cm = fm
      while (`${cy}-${String(cm).padStart(2,'0')}` <= nowPeriod) {
        const p = `${cy}-${String(cm).padStart(2,'0')}`
        if (!paidPeriods.has(p)) { if (!nextPeriod) nextPeriod = p; overdue.push(p) }
        cm++; if (cm > 12) { cm = 1; cy++ }
      }
      if (!nextPeriod) nextPeriod = `${cy}-${String(cm).padStart(2,'0')}`
      if (!H.some(h => h.startsWith(nextPeriod.slice(0,4)))) {
        return res.status(400).json({ status: 'unavailable', message: 'Holiday calendar not confirmed' })
      }
      const [ny, nm] = nextPeriod.split('-').map(Number)
      const nextDate = calculateSalaryPaymentDate(ny, nm, H)
      res.json({ status: 'available', nextScheduledDate: nextDate, overduePeriods: overdue.filter(p => p !== nextPeriod),
        frequency: freq, salaryAmount: sel.livingAnnuityAmount, history })
    } catch (e) { sendError(res, e) }
  })

  app.post('/api/policies/:id/salary-payments', authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    const session = await mongoose.startSession()
    try {
      const { period, fundId } = req.body || {}
      if (!period || !/^\d{4}-\d{2}$/.test(period)) return res.status(400).json({ message: 'period (YYYY-MM) required' })
      if (!fundId) return res.status(400).json({ message: 'fundId required' })
      const policy = access.policy
      if (policy.status !== 'ACTIVE') return res.status(400).json({ message: 'Policy must be ACTIVE' })
      const sel = policy.annuitySelection || {}
      const freq = await resolveFrequency(policy, Quotes)
      if (!freq) return res.status(400).json({ message: 'Income frequency not configured; cannot process salary', status: 'unavailable' })
      if (sel.livingAnnuityAmount == null) return res.status(400).json({ message: 'Salary amount not configured' })

      const year = String(period).slice(0,4)
      if (!H.some(h => h.startsWith(year))) return res.status(400).json({ message: 'Holiday calendar not confirmed for this year' })

      const existing = await Model.findOne({ policyId: policy.id, period })
      if (existing) return res.status(409).json({ message: 'Salary already paid for this period' })

      let investmentDate = null
      if (PolicyUnitPurchase) {
        const purchase = await PolicyUnitPurchase.findOne({ policyId: policy.id, type: 'INITIAL' }).lean()
        if (purchase?.purchaseDate) investmentDate = new Date(purchase.purchaseDate)
      }
      if (!investmentDate) return res.status(400).json({ message: 'Initial investment date unavailable; cannot process salary' })
      let fy = investmentDate.getUTCFullYear(), fm = investmentDate.getUTCMonth() + 2
      if (fm > 12) { fm -= 12; fy += 1 }
      const firstPeriod = `${fy}-${String(fm).padStart(2,'0')}`
      if (period < firstPeriod) return res.status(400).json({ message: 'Period is before the first payable salary period' })

      const state = await resolveInterestState({ policy, fundId, session, AssetManagerFund, PolicyFunding, PolicyUnitPurchase, PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInterestDeposit, PolicyMoneyMarketBatch, PolicySalaryPayment, isValidId: checkId })
      if (!state.eligible) return res.status(400).json({ message: state.reason })
      const balance = Number(state.previousClosingBalance)
      if (balance < Number(sel.livingAnnuityAmount)) {
        return res.status(400).json({ message: 'Insufficient Money Market balance' })
      }

      const [y, m] = period.split('-').map(Number)
      const paymentDate = calculateSalaryPaymentDate(y, m, H)
      const amount = mongoose.Types.Decimal128.fromString(String(sel.livingAnnuityAmount))
      const closingBalance = (Number(state.previousClosingBalance) - Number(sel.livingAnnuityAmount)).toFixed(2)

      await session.startTransaction()
      const doc = await Model.create([{
        policyId: policy.id, fundId, period, scheduledDate: paymentDate, paymentDate,
        amount, closingBalance: mongoose.Types.Decimal128.fromString(closingBalance), status: 'PAID', sequence: state.sequence,
      }], { session })
      await advanceLedgerHead(Head, { policyId: policy.id, fundId, sequence: state.sequence, ref: `salary:${doc[0]._id}` }, session)
      await AuditLog.create([{
        action: 'SALARY_PAYMENT', entityType: 'Policy', entityId: policy.id,
        details: { period, fundId, amount: String(sel.livingAnnuityAmount), paymentDate },
        performedBy: actor.id,
      }], { session })
      await session.commitTransaction()
      res.status(201).json({ payment: doc[0] })
    } catch (e) {
      await session.abortTransaction().catch(() => {})
      sendError(res, e)
    } finally {
      session.endSession()
    }
  })
}

module.exports = { calculateSalaryPaymentDate, getSalaryPaymentModel, registerSalaryPayment, DEFAULT_BOTSWANA_HOLIDAYS }