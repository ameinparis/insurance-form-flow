'use strict'
/**
 * Central and scheduled salary runs. Never calculates salaries itself: each period goes through
 * paySalaryPeriod (the same writer as individual processing), so unique period/sequence indexes make
 * every run idempotent and missed months are recovered oldest first. Insufficient balance is skipped
 * and flagged (no partial payment). Bank payment confirmation is a separate append-only record that
 * never touches the investment ledger. Scheduled runs write nothing unless automation is enabled.
 */
const crypto = require('node:crypto')
const { policyClientName } = require('./bulkShared.cjs')

const MAX_PERIODS_PER_POLICY = 24

function getModels(mongoose) {
  const m = mongoose.models
  const SalaryRun = m.SalaryRun || mongoose.model('SalaryRun', new mongoose.Schema({
    runId: { type: String, required: true, unique: true }, trigger: { type: String, enum: ['manual', 'scheduled'], required: true },
    startedAt: Date, finishedAt: Date, runDate: String, by: { id: String, name: String },
    counts: { paid: Number, skipped: Number, failed: Number, notDue: Number },
    results: { type: [mongoose.Schema.Types.Mixed], default: [] },
  }, { timestamps: true }), 'salaryRuns')
  const AutomationSetting = m.AutomationSetting || mongoose.model('AutomationSetting', new mongoose.Schema({
    key: { type: String, required: true, unique: true }, enabled: { type: Boolean, default: false },
    updatedBy: { id: String, name: String }, history: { type: [mongoose.Schema.Types.Mixed], default: [] },
  }, { timestamps: true }), 'automationSettings')
  const RunLock = m.RunLock || mongoose.model('RunLock', new mongoose.Schema({
    key: { type: String, required: true, unique: true }, holder: String, expiresAt: Date,
  }), 'runLocks')
  const BankConfirmation = m.SalaryBankConfirmation || mongoose.model('SalaryBankConfirmation', new mongoose.Schema({
    salaryPaymentId: { type: String, required: true, index: true }, policyId: { type: String, required: true },
    status: { type: String, enum: ['PAID', 'FAILED'], required: true }, bankReference: String, paidDate: String, note: String,
    confirmedBy: { id: String, name: String }, confirmedAt: Date,
  }, { timestamps: true }), 'salaryBankConfirmations')
  return { SalaryRun, AutomationSetting, RunLock, BankConfirmation }
}

/** Pure: classify a failure for the overview/results. */
function classify(e) {
  if (e?.code === 11000) return { outcome: 'already-recorded', reason: 'Already recorded by another run' }
  if (e?.code === 'INSUFFICIENT_BALANCE') return { outcome: 'skipped', reason: e.message, flag: 'insufficient-balance' }
  if (e?.code === 'NOT_YET_DUE') return { outcome: 'not-due', reason: e.message }
  if (e?.status) return { outcome: 'skipped', reason: e.message, flag: String(e.code || 'exception').toLowerCase() }
  return { outcome: 'failed', reason: 'Could not be processed safely; nothing was saved for this period' }
}

/** Processes every due period for every Active policy, oldest first; idempotent and safe to retry. */
async function runSalaries({ policies, paySalaryPeriod, actor }) {
  const results = []
  for (const policy of policies) {
    for (let i = 0; i < MAX_PERIODS_PER_POLICY; i++) {
      let period
      try {
        period = await actor.nextPeriodFor(policy)
        if (!period) break
        const saved = await paySalaryPeriod(policy, actor, period)
        results.push({ policyId: policy.id, clientId: policy.clientId, period, outcome: 'paid', paymentId: String(saved._id), amount: String(saved.amount) })
      } catch (e) {
        const c = classify(e)
        if (c.outcome !== 'not-due') results.push({ policyId: policy.id, clientId: policy.clientId, period, ...c })
        if (c.outcome !== 'already-recorded') break
      }
    }
  }
  const count = (o) => results.filter((r) => r.outcome === o).length
  return { results, counts: { paid: count('paid'), skipped: count('skipped'), failed: count('failed'), notDue: 0 } }
}

function registerSalaryRun({ app, mongoose, authenticateToken, AuditLog, requireFundingManager, getPolicy, Model, loadQuote, findMoneyMarketFund, buildSchedule, view, resolveSalaryConfig, todayInBotswana, isSalaryDue }) {
  const { SalaryRun, AutomationSetting, RunLock, BankConfirmation } = getModels(mongoose)
  const paySalaryPeriod = arguments[0].paySalaryPeriod

  const scheduleFor = async (policy) => {
    const config = resolveSalaryConfig(policy, await loadQuote(policy))
    const mm = await findMoneyMarketFund(policy)
    const schedule = await buildSchedule(policy, config, mm)
    return { config, mm, schedule }
  }
  const nextPeriodFor = async (policy) => {
    const { schedule } = await scheduleFor(policy)
    if (schedule.status !== 'scheduled') { const e = new Error(schedule.message); e.status = 409; e.code = schedule.status.toUpperCase().replace(/-/g, '_'); throw e }
    return isSalaryDue(schedule.nextScheduledDate, todayInBotswana()) ? schedule.nextPeriod : null
  }
  const activePolicies = () => getPolicy().find({ status: 'ACTIVE' }).select('-form.documents').lean()

  const execute = async (trigger, actor) => {
    const holder = crypto.randomUUID()
    const now = new Date()
    try {
      await RunLock.findOneAndUpdate({ key: 'salary-run', $or: [{ expiresAt: { $lt: now } }, { expiresAt: null }] },
        { $set: { holder, expiresAt: new Date(now.getTime() + 15 * 60 * 1000) } }, { upsert: true, new: true })
    } catch (e) { if (e?.code === 11000) { const err = new Error('Another salary run is in progress'); err.status = 409; err.code = 'RUN_IN_PROGRESS'; throw err } throw e }
    const runId = crypto.randomUUID()
    try {
      const policies = await activePolicies()
      const out = await runSalaries({ policies, paySalaryPeriod, actor: { ...actor, runId, nextPeriodFor } })
      const run = await SalaryRun.create({ runId, trigger, startedAt: now, finishedAt: new Date(), runDate: todayInBotswana(), by: { id: actor.id, name: actor.name }, ...out })
      await AuditLog.create({ userName: actor.name, action: 'SALARY_PAYMENT', details: `Salary run (${trigger}): ${out.counts.paid} paid, ${out.counts.skipped} skipped, ${out.counts.failed} failed`,
        metadata: { entityType: 'SalaryRun', entityId: runId, runId, trigger, counts: out.counts } }).catch((e) => console.error('Salary run audit error:', e))
      return run.toObject()
    } finally { await RunLock.deleteOne({ key: 'salary-run', holder }) }
  }

  const getAutomation = async () => (await AutomationSetting.findOne({ key: 'salary-run' }).lean()) || { key: 'salary-run', enabled: false, history: [] }

  app.get('/api/salary-run/overview', authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    try {
      const policies = await activePolicies()
      const today = todayInBotswana()
      const rows = []
      for (const p of policies) {
        const { config, schedule } = await scheduleFor(p)
        const last = await Model.findOne({ policyId: p.id }).sort({ period: -1 }).lean()
        const due = schedule.status === 'scheduled' && isSalaryDue(schedule.nextScheduledDate, today)
        rows.push({ policyId: p.id, clientId: p.clientId, policyNumber: p.form?.policyNumber || p.id, clientName: policyClientName(p),
          amount: config.amount, frequency: config.frequency, scheduleStatus: schedule.status, message: schedule.message || null,
          nextPeriod: schedule.nextPeriod || null, nextScheduledDate: schedule.nextScheduledDate || null, due,
          lastPayment: last ? view(last) : null })
      }
      const bankIds = rows.map((r) => r.lastPayment?.id).filter(Boolean)
      const confirmations = await BankConfirmation.find({ salaryPaymentId: { $in: bankIds } }).sort({ createdAt: -1 }).lean()
      for (const r of rows) { const c = confirmations.find((x) => x.salaryPaymentId === r.lastPayment?.id); if (r.lastPayment) r.lastPayment.bank = c ? { status: c.status, bankReference: c.bankReference, paidDate: c.paidDate } : null }
      const runs = await SalaryRun.find({}).sort({ createdAt: -1 }).limit(10).lean()
      res.json({ today, automation: await getAutomation(), rows, runs })
    } catch (e) { console.error('Salary overview error:', e); res.status(503).json({ message: 'Salary overview could not be loaded.' }) }
  })

  app.post('/api/salary-run', authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    if (req.body?.confirmed !== true) return res.status(400).json({ code: 'NOT_CONFIRMED', message: 'Confirm the salary run first' })
    try { res.status(201).json({ run: await execute('manual', actor) }) }
    catch (e) { if (e?.status) return res.status(e.status).json({ code: e.code, message: e.message }); console.error('Salary run error:', e); res.status(503).json({ message: 'Salary run could not be completed safely.' }) }
  })

  app.put('/api/salary-run/automation', authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    if (typeof req.body?.enabled !== 'boolean' || req.body?.confirmed !== true) return res.status(400).json({ code: 'NOT_CONFIRMED', message: 'Confirm the change to scheduled salary processing' })
    const enabled = req.body.enabled
    const doc = await AutomationSetting.findOneAndUpdate({ key: 'salary-run' },
      { $set: { enabled, updatedBy: { id: actor.id, name: actor.name } }, $push: { history: { enabled, by: { id: actor.id, name: actor.name }, at: new Date() } } },
      { upsert: true, new: true }).lean()
    await AuditLog.create({ userName: actor.name, action: 'SALARY_PAYMENT', details: `Scheduled salary processing ${enabled ? 'enabled' : 'disabled'}`,
      metadata: { entityType: 'AutomationSetting', entityId: 'salary-run', enabled } }).catch(() => {})
    res.json({ automation: doc })
  })

  app.post('/api/salary-payments/:paymentId/bank-confirmation', authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    const b = req.body || {}
    if (!['PAID', 'FAILED'].includes(b.status)) return res.status(400).json({ message: 'Select whether the bank payment was made' })
    if (b.paidDate && !/^\d{4}-\d{2}-\d{2}$/.test(b.paidDate)) return res.status(400).json({ message: 'Enter a valid bank payment date' })
    if (!mongoose.Types.ObjectId.isValid(req.params.paymentId)) return res.status(404).json({ message: 'Salary payment not found' })
    const payment = await Model.findById(req.params.paymentId).lean()
    if (!payment) return res.status(404).json({ message: 'Salary payment not found' })
    const doc = await BankConfirmation.create({ salaryPaymentId: String(payment._id), policyId: payment.policyId, status: b.status,
      bankReference: String(b.bankReference || '').slice(0, 100), paidDate: b.paidDate || null, note: String(b.note || '').slice(0, 500),
      confirmedBy: { id: actor.id, name: actor.name }, confirmedAt: new Date() })
    await AuditLog.create({ userName: actor.name, action: 'SALARY_PAYMENT', details: `Bank payment ${b.status === 'PAID' ? 'confirmed' : 'marked failed'} for salary ${payment.period} on policy ${payment.policyId}`,
      metadata: { entityType: 'Policy', entityId: payment.policyId, salaryPaymentId: String(payment._id), bankStatus: b.status } }).catch(() => {})
    res.status(201).json({ confirmation: doc.toObject() })
  })

  /** Heroku Scheduler entry (backend/jobs/runSalaries.cjs) calls this with SALARY_RUN_TOKEN; writes only when enabled. */
  app.post('/api/internal/salary-run', async (req, res) => {
    const token = process.env.SALARY_RUN_TOKEN
    const given = String(req.headers['x-salary-run-token'] || '')
    if (!token || given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return res.status(401).json({ message: 'Unauthorised' })
    const automation = await getAutomation()
    if (!automation.enabled) return res.json({ status: 'disabled', message: 'Scheduled salary processing is disabled' })
    try { const run = await execute('scheduled', { id: 'scheduler', name: 'Scheduled salary run' }); res.json({ status: 'completed', runId: run.runId, counts: run.counts }) }
    catch (e) { res.status(e?.status || 503).json({ status: 'error', code: e?.code, message: e?.status ? e.message : 'Salary run failed safely' }) }
  })
}

module.exports = { registerSalaryRun, runSalaries, classify, getModels }
