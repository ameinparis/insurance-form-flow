'use strict'
/**
 * Fund switching between a policy's funds. One immutable PolicyFundSwitch holds the source leg (optional market
 * adjustment, switch-out, optional switch fee) and the destination leg (optional market adjustment, switch-in),
 * saved with both ledger heads, the yearly switch counter, the linked signed form and the audit in ONE transaction.
 * The fee comes out of the switched amount (destination receives amount − fee). Never writes policies, approved
 * allocations, purchases or any other transaction collection.
 */
const crypto = require('node:crypto')
const Decimal = require('decimal.js').clone({ precision: 80, rounding: 4 })
const { validateDate } = require('./fundValuations.cjs')
const { MONEY_MARKET_PRICE, isMoneyMarket, assertMoneyMarketPrice } = require('./moneyMarket.cjs')

const FREE_SWITCHES_PER_YEAR = 5
const SWITCHABLE_TYPES = ['Prudential', 'Money Market']
const DOC_TYPES = ['application/pdf', 'image/jpeg', 'image/png']
const MAX_DOC_BYTES = 10 * 1024 * 1024
const MONEY = /^(?:0|[1-9]\d{0,12})(?:\.\d{1,2})?$/
const PCT = /^(?:100(?:\.0{1,2})?|[1-9]?\d(?:\.\d{1,2})?)$/
const DEC = /^\d+(\.\d+)?$/

const str = (v) => (v == null ? '' : v.toString())
const r2 = (v) => new Decimal(str(v)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
const full = (v) => new Decimal(str(v)).toSignificantDigits(34)
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })
const read = (q, session) => (session ? q.session(session) : q).lean()
const todayInBotswana = (now = new Date()) => new Date(now.getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10)

/* ----------------------------- Models ----------------------------- */
function getFundSwitchModel(mongoose) {
  if (mongoose.models.PolicyFundSwitch) return mongoose.models.PolicyFundSwitch
  const D = mongoose.Schema.Types.Decimal128
  const row = new mongoose.Schema({ type: { type: String, required: true }, description: { type: String, required: true },
    movement: { type: D, required: true }, units: { type: D }, unitPrice: { type: D }, closingBalance: { type: D, required: true } }, { _id: false })
  const leg = new mongoose.Schema({
    fundId: { type: String, required: true }, fundName: String, fundType: String, assetManagerName: String,
    sequence: { type: Number, required: true }, previousTransaction: { type: String, required: true },
    unitPrice: { type: D, required: true }, previousUnitPrice: { type: D }, unitsBefore: { type: D, required: true },
    unitsMovement: { type: D, required: true }, unitsHeldAfter: { type: D, required: true },
    previousClosingBalance: { type: D, required: true }, marketAdjustment: { type: D, required: true },
    closingBalance: { type: D, required: true }, valuationId: String, valuationRevision: Number, opened: Boolean,
    rows: { type: [row], required: true },
  }, { _id: false })
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true, index: true }, effectiveDate: { type: String, required: true }, year: { type: Number, required: true },
    switchNumberInYear: { type: Number, required: true }, mode: { type: String, enum: ['AMOUNT', 'PERCENT'], required: true },
    requestedValue: { type: String, required: true }, switchAmount: { type: D, required: true }, switchFee: { type: D, required: true },
    netTransfer: { type: D, required: true }, feeSource: String, source: { type: leg, required: true }, destination: { type: leg, required: true },
    allocationBefore: [{ _id: false, fundId: String, fundName: String, balance: String, percent: String }],
    allocationAfter: [{ _id: false, fundId: String, fundName: String, balance: String, percent: String }],
    warnings: [{ _id: false, code: String, message: String }],
    documentId: { type: String, required: true }, idempotencyKey: { type: String, required: true },
    inputHash: { type: String, required: true }, authorisedBy: { id: { type: String, required: true }, name: String },
    confirmedAt: { type: Date, required: true },
  }, { timestamps: true })
  schema.index({ idempotencyKey: 1 }, { unique: true })
  schema.index({ policyId: 1, 'source.fundId': 1, 'source.sequence': 1 }, { unique: true })
  schema.index({ policyId: 1, 'destination.fundId': 1, 'destination.sequence': 1 }, { unique: true })
  return mongoose.model('PolicyFundSwitch', schema)
}

function getSwitchCounterModel(mongoose) {
  if (mongoose.models.PolicySwitchCounter) return mongoose.models.PolicySwitchCounter
  const schema = new mongoose.Schema({ policyId: { type: String, required: true }, year: { type: Number, required: true }, count: { type: Number, required: true } }, { timestamps: true })
  schema.index({ policyId: 1, year: 1 }, { unique: true })
  return mongoose.model('PolicySwitchCounter', schema)
}

/** Supporting documents live outside the policy form; file bytes are never selected unless explicitly viewed. */
function getSupportingDocumentModel(mongoose) {
  if (mongoose.models.PolicySupportingDocument) return mongoose.models.PolicySupportingDocument
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true, index: true }, category: { type: String, enum: ['FUND_SWITCH_FORM'], required: true },
    fileName: { type: String, required: true }, mimeType: { type: String, required: true }, size: { type: Number, required: true },
    sha256: { type: String, required: true }, data: { type: Buffer, required: true, select: false },
    status: { type: String, enum: ['UPLOADED', 'LINKED'], default: 'UPLOADED', index: true }, switchId: { type: String, default: '' },
    uploadedBy: { id: { type: String, required: true }, name: String }, uploadedAt: { type: Date, required: true }, linkedAt: Date,
  }, { timestamps: true })
  return mongoose.model('PolicySupportingDocument', schema)
}

/* ------------------- Switch legs for other readers ------------------- */
/** Each switch as per-fund ledger entries (signed unit movement, closing balance, price). Readers add these exactly once. */
function legEntries(switches, fundId) {
  const out = []
  for (const s of switches || []) {
    for (const side of ['source', 'destination']) {
      const l = s[side]
      if (!l || String(l.fundId) !== String(fundId)) continue
      out.push({ date: s.effectiveDate, sequence: l.sequence, price: str(l.unitPrice), balance: str(l.closingBalance),
        units: str(l.unitsMovement), ref: `switch:${s._id}`, kind: 'switch', side, opened: side === 'destination' && !!l.opened })
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.sequence - b.sequence)
}
async function loadSwitchLegs(Model, policyId, fundId, session) {
  const M = Model || require('mongoose').models.PolicyFundSwitch
  if (!M) return []
  const rows = await read(M.find({ policyId, $or: [{ 'source.fundId': String(fundId) }, { 'destination.fundId': String(fundId) }] }), session)
  return legEntries(rows, fundId)
}
/** A fund opened by a switch has no initial purchase: its opening position is zero units/balance before the switch-in. */
function openingFromSwitch(legs) {
  const first = legs.find((l) => l.side === 'destination')
  if (!first) return null
  return { _id: first.ref, purchaseDate: first.date, units: '0', closingBalance: '0.00', unitPrice: first.price, openedBySwitch: true }
}
const sumUnits = (legs) => legs.reduce((u, l) => u.plus(l.units), new Decimal(0))

/* ----------------------- Fund position reader ----------------------- */
async function fundPosition(m, policyId, fundId, session) {
  const q = { policyId, fundId: String(fundId) }
  const many = async (M) => (M ? read(M.find(q), session) : [])
  let purchase = await read(m.PolicyUnitPurchase.findOne({ ...q, type: 'INITIAL' }), session)
  const [legacy, batches, returns, deposits, mmBatches, salaries] = await Promise.all([
    many(m.PolicyMarketAdjustment), many(m.PolicyMonthlyBatch), many(m.PolicyInvestmentReturn), many(m.PolicyInterestDeposit), many(m.PolicyMoneyMarketBatch), many(m.PolicySalaryPayment)])
  const legs = await loadSwitchLegs(m.PolicyFundSwitch, policyId, fundId, session)
  if (!purchase) purchase = openingFromSwitch(legs)
  if (!purchase) return null
  let units = full(purchase.units)
  for (const b of batches) if (b.funeralUnits != null) units = units.plus(str(b.funeralUnits)).plus(b.adminFeeUnits == null ? 0 : str(b.adminFeeUnits))
  for (const r of returns) units = units.plus(str(r.unitsAcquired))
  for (const d of deposits) units = units.plus(str(d.addedUnits))
  for (const b of mmBatches) units = units.plus(str(b.interestUnits)).plus(str(b.funeralUnits)).plus(str(b.adminFeeUnits))
  for (const s of salaries) units = units.minus(str(s.amount))
  units = units.plus(sumUnits(legs))
  const c = [
    { date: purchase.purchaseDate, price: str(purchase.unitPrice), balance: str(purchase.closingBalance), sequence: 0, ref: `purchase:${purchase._id}` },
    ...legacy.map((a) => ({ date: a.valuationDate, price: str(a.newUnitPrice), balance: str(a.newClosingBalance), sequence: a.sequence, ref: `adjustment:${a._id}` })),
    ...batches.map((b) => ({ date: b.valuationDate, price: str(b.newUnitPrice), balance: str(b.rows?.[2]?.closingBalance), sequence: b.sequence, ref: `batch:${b._id}` })),
    ...returns.map((r) => ({ date: r.valuationDate, price: str(r.unitPrice), balance: str(r.closingBalance), sequence: r.sequence, ref: `return:${r._id}` })),
    ...deposits.map((d) => ({ date: d.transactionDate, price: str(d.unitPrice), balance: str(d.closingBalance), sequence: d.sequence, ref: `interest:${d._id}` })),
    ...mmBatches.map((b) => ({ date: b.valuationDate, price: str(b.unitPrice), balance: str(b.rows?.[2]?.closingBalance), sequence: b.sequence, ref: `mm-monthly:${b._id}` })),
    ...salaries.map((s) => ({ date: s.paymentDate, price: '1', balance: str(s.closingBalance || s.amount), sequence: s.sequence || 0, ref: `salary:${s._id}` })),
    ...legs.map((l) => ({ date: l.date, price: l.price, balance: l.balance, sequence: l.sequence, ref: l.ref })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.sequence - b.sequence)
  const prior = c[c.length - 1]
  const head = m.Head ? await read(m.Head.findOne(q), session) : null
  const nextSequence = Math.max(0, head?.sequence || 0, ...c.map((x) => x.sequence || 0)) + 1
  if (units.lt(0) || r2(prior.balance).lt(0)) throw fail(422, 'STATE_REVIEW', 'Stored holdings for this fund require review before switching')
  return { units: units.toSignificantDigits(34).toFixed(), balance: r2(prior.balance).toFixed(2), priorDate: prior.date, priorPrice: prior.price, priorRef: prior.ref, nextSequence, openedBySwitch: !!purchase.openedBySwitch }
}

/* ----------------------- Pure calculation ----------------------- */
function priceMove(units, priorPrice, price) {
  if (!priorPrice || new Decimal(priorPrice).eq(price)) return new Decimal(0)
  return r2(new Decimal(units).times(new Decimal(price).minus(priorPrice)))
}
/**
 * Decimal strings in and out. Money half-up to cents; units/prices full precision.
 * A fund whose price moved since its last transaction first gets a Market Price Adjustment (units × price change).
 */
function fundSwitchCalculation({ source, destination, mode, value, fee }) {
  const sPrice = new Decimal(source.price), dPrice = new Decimal(destination.price)
  if (sPrice.lte(0) || dPrice.lte(0)) throw fail(422, 'INVALID_PRICE', 'Unit prices must be more than zero')
  const sMA = priceMove(source.units, source.priorPrice, source.price)
  const available = r2(source.balance).plus(sMA)
  let amount
  if (mode === 'PERCENT') {
    if (!PCT.test(String(value)) || new Decimal(value).lte(0)) throw fail(400, 'INVALID_PERCENT', 'Enter a percentage above 0 and up to 100, with up to two decimals')
    amount = new Decimal(value).eq(100) ? available : r2(available.times(value).div(100))
  } else {
    if (!MONEY.test(String(value))) throw fail(400, 'INVALID_AMOUNT', 'Enter a switch amount with up to two decimal places')
    amount = r2(value)
  }
  const feeD = r2(fee)
  if (amount.lte(0)) throw fail(400, 'INVALID_AMOUNT', 'Switch amount must be more than zero')
  if (amount.gt(available)) throw fail(409, 'INSUFFICIENT_BALANCE', `Switch amount exceeds the available source balance (BWP ${available.toFixed(2)})`)
  if (feeD.gte(amount)) throw fail(409, 'FEE_EXCEEDS_AMOUNT', 'The switch amount must be more than the switch fee')
  const fullRedemption = amount.eq(available)
  const unitsRedeemed = fullRedemption ? full(source.units) : amount.div(sPrice).toSignificantDigits(34)
  const feeUnits = feeD.div(sPrice).toSignificantDigits(34)
  const transfer = amount.minus(feeD)
  const transferUnits = unitsRedeemed.minus(feeUnits).toSignificantDigits(34)
  const sourceClosing = available.minus(amount)
  const sourceUnitsAfter = full(source.units).minus(unitsRedeemed).toSignificantDigits(34)
  const sRows = []
  if (!sMA.isZero()) sRows.push({ type: 'MARKET_ADJUSTMENT', description: 'Market Price Adjustment', movement: sMA.toFixed(2), units: null, unitPrice: sPrice.minus(source.priorPrice).toFixed(), closingBalance: available.toFixed(2) })
  sRows.push({ type: 'SWITCH_OUT', description: `Fund Switch to ${destination.name}`, movement: transfer.negated().toFixed(2), units: transferUnits.negated().toFixed(), unitPrice: sPrice.toFixed(), closingBalance: available.minus(transfer).toFixed(2) })
  if (!feeD.isZero()) sRows.push({ type: 'SWITCH_FEE', description: 'Switch Fee', movement: feeD.negated().toFixed(2), units: feeUnits.negated().toFixed(), unitPrice: sPrice.toFixed(), closingBalance: sourceClosing.toFixed(2) })

  const dMA = destination.opened ? new Decimal(0) : priceMove(destination.units, destination.priorPrice, destination.price)
  const dAvailable = r2(destination.balance).plus(dMA)
  const unitsPurchased = transfer.div(dPrice).toSignificantDigits(34)
  const destClosing = dAvailable.plus(transfer)
  const dRows = []
  if (!dMA.isZero()) dRows.push({ type: 'MARKET_ADJUSTMENT', description: 'Market Price Adjustment', movement: dMA.toFixed(2), units: null, unitPrice: dPrice.minus(destination.priorPrice).toFixed(), closingBalance: dAvailable.toFixed(2) })
  dRows.push({ type: 'SWITCH_IN', description: `Fund Switch from ${source.name}`, movement: transfer.toFixed(2), units: unitsPurchased.toFixed(), unitPrice: dPrice.toFixed(), closingBalance: destClosing.toFixed(2) })
  return {
    switchAmount: amount.toFixed(2), switchFee: feeD.toFixed(2), netTransfer: transfer.toFixed(2), fullRedemption,
    source: { marketAdjustment: sMA.toFixed(2), available: available.toFixed(2), unitsRedeemed: unitsRedeemed.toFixed(), unitsMovement: unitsRedeemed.negated().toFixed(), unitsHeldAfter: sourceUnitsAfter.toFixed(), closingBalance: sourceClosing.toFixed(2), rows: sRows },
    destination: { marketAdjustment: dMA.toFixed(2), unitsPurchased: unitsPurchased.toFixed(), unitsMovement: unitsPurchased.toFixed(), unitsHeldAfter: full(destination.units).plus(unitsPurchased).toSignificantDigits(34).toFixed(), closingBalance: destClosing.toFixed(2), rows: dRows },
  }
}

const feeForSwitch = (switchNumber, configuredFee) => (switchNumber > FREE_SWITCHES_PER_YEAR ? configuredFee : '0.00')

function allocationByValue(balances) {
  const total = balances.reduce((t, b) => t.plus(b.balance), new Decimal(0))
  return balances.map((b) => ({ ...b, percent: total.isZero() ? '0.00' : r2(new Decimal(b.balance).div(total).times(100)).toFixed(2) }))
}

/* ----------------------- Policy helpers ----------------------- */
const parse = (s, d) => { try { return JSON.parse(s || '') } catch { return d } }
function approvedAllocation(policy, fundId) {
  const raw = str(parse(policy.form?.portfolioAllocations, {})?.[fundId]).trim()
  return DEC.test(raw) ? raw : '0'
}
/** Policy's saved switch fee first (as approved), else the central Fee Configuration value. Never defaulted. */
function resolveSwitchFee(policy, feeConfig) {
  const saved = str(policy.form?.switchFee).replace(/[^0-9.]/g, '')
  if (DEC.test(saved)) return { fee: r2(saved).toFixed(2), source: 'policy' }
  const central = str(feeConfig?.switchFee).trim()
  if (DEC.test(central)) return { fee: r2(central).toFixed(2), source: 'fee-configuration' }
  return { fee: null, source: null }
}

function createFundSwitchService(m) {
  const fundsInPolicy = async (policy, session) => {
    const selected = parse(policy.form?.selectedFunds, [])
    const ids = new Set((Array.isArray(selected) ? selected : []).map((f) => String(f?.id || '')).filter(Boolean))
    const opened = m.PolicyFundSwitch ? await read(m.PolicyFundSwitch.find({ policyId: policy.id }).select('destination.fundId'), session) : []
    for (const s of opened) ids.add(String(s.destination.fundId))
    return [...ids].filter((id) => m.isValidId(id))
  }
  const fundInfo = async (fundId, session) => {
    const fund = await read(m.AssetManagerFund.findById(fundId), session)
    if (!fund) return null
    const mgr = m.AssetManager && fund.assetManagerId ? await read(m.AssetManager.findById(fund.assetManagerId).select('name'), session) : null
    return { id: String(fund._id), name: fund.name, type: fund.type, status: fund.status, code: fund.code || '', assetManagerName: mgr?.name || '', raw: fund }
  }

  async function overview(policy, session) {
    const ids = await fundsInPolicy(policy, session)
    const held = []
    for (const id of ids) {
      const info = await fundInfo(id, session); if (!info) continue
      const pos = await fundPosition(m, policy.id, id, session)
      held.push({ ...info, raw: undefined, approvedAllocation: approvedAllocation(policy, id), position: pos })
    }
    const all = await read(m.AssetManagerFund.find({ status: 'Active', type: { $in: SWITCHABLE_TYPES } }).select('name type code assetManagerId status'), session)
    const managers = m.AssetManager ? await read(m.AssetManager.find({ _id: { $in: all.map((f) => f.assetManagerId) } }).select('name'), session) : []
    const destinations = all.map((f) => ({ id: String(f._id), name: f.name, type: f.type, code: f.code || '', assetManagerName: managers.find((x) => String(x._id) === String(f.assetManagerId))?.name || '' }))
    return { held, destinations }
  }

  async function compute(policy, body, session) {
    const { sourceFundId, destinationFundId, effectiveDate } = body || {}
    const mode = body?.mode === 'PERCENT' ? 'PERCENT' : 'AMOUNT'
    const value = str(body?.value).replace(/,/g, '').trim()
    try { validateDate(effectiveDate) } catch { throw fail(400, 'INVALID_DATE', 'Select a valid effective date') }
    if (effectiveDate > todayInBotswana()) throw fail(409, 'FUTURE_DATE', 'Switches cannot be future-dated')
    if (String(policy.status).toUpperCase() !== 'ACTIVE') throw fail(409, 'NOT_ACTIVE', `Policy must be Active (current status: ${policy.status || 'unknown'})`)
    const funding = await read(m.PolicyFunding.findOne({ policyId: policy.id }), session)
    if (funding?.status !== 'confirmed') throw fail(409, 'FUNDING_NOT_CONFIRMED', 'Policy funding must be confirmed first')
    if (!m.isValidId(String(sourceFundId || '')) || !m.isValidId(String(destinationFundId || ''))) throw fail(400, 'INVALID_FUND', 'Select a source and destination fund')
    if (String(sourceFundId) === String(destinationFundId)) throw fail(400, 'SAME_FUND', 'Source and destination funds must be different')
    const ids = await fundsInPolicy(policy, session)
    if (!ids.includes(String(sourceFundId))) throw fail(404, 'FUND_NOT_IN_POLICY', 'The source fund is not part of this policy')
    const src = await fundInfo(String(sourceFundId), session), dst = await fundInfo(String(destinationFundId), session)
    if (!src || !dst) throw fail(404, 'FUND_NOT_FOUND', 'Fund not found')
    if (!SWITCHABLE_TYPES.includes(src.type) || !SWITCHABLE_TYPES.includes(dst.type)) throw fail(409, 'FUND_TYPE', 'Only Prudential and Money Market funds can be switched at present')
    if (dst.status !== 'Active') throw fail(409, 'FUND_INACTIVE', 'The destination fund is not Active')
    const sPos = await fundPosition(m, policy.id, src.id, session)
    if (!sPos || new Decimal(sPos.units).lte(0)) throw fail(409, 'NO_HOLDING', 'The source fund has no units to switch')
    const dPos = await fundPosition(m, policy.id, dst.id, session)
    for (const [p, f] of [[sPos, src], [dPos, dst]]) {
      if (p && effectiveDate < p.priorDate) throw fail(409, 'OUT_OF_ORDER', `${f.name} has a later transaction (${p.priorDate}); switches must follow transaction order`)
    }
    const priceFor = async (f) => {
      if (isMoneyMarket(f.raw)) return { price: MONEY_MARKET_PRICE }
      const v = await read(m.Valuation.findOne({ fundId: f.id, valuationDate: effectiveDate }), session)
      if (!v) throw fail(404, 'PRICE_NOT_FOUND', `No unit price recorded for ${f.name} on ${effectiveDate}. Record it in Investment Managers first.`)
      return { price: full(str(v.unitPrice)).toFixed(), valuationId: String(v._id), valuationRevision: v.revision }
    }
    const sp = await priceFor(src), dp = await priceFor(dst)
    if (isMoneyMarket(src.raw)) assertMoneyMarketPrice(src.raw, sPos.priorPrice)
    if (dPos && isMoneyMarket(dst.raw)) assertMoneyMarketPrice(dst.raw, dPos.priorPrice)

    const year = Number(effectiveDate.slice(0, 4))
    const yearCount = await m.PolicyFundSwitch.countDocuments({ policyId: policy.id, year }).session(session || null)
    const switchNumberInYear = yearCount + 1
    let fee = '0.00', feeSource = 'free'
    if (switchNumberInYear > FREE_SWITCHES_PER_YEAR) {
      const feeConfig = m.FeeConfig ? await read(m.FeeConfig.findOne({ key: 'global' }), session) : null
      const r = resolveSwitchFee(policy, feeConfig)
      if (!r.fee) throw fail(422, 'SWITCH_FEE_MISSING', 'The switch fee is not configured; set it in Fee Configuration before processing this switch')
      fee = feeForSwitch(switchNumberInYear, r.fee); feeSource = r.source
    }
    const calc = fundSwitchCalculation({
      source: { name: src.name, units: sPos.units, balance: sPos.balance, priorPrice: sPos.priorPrice, price: sp.price },
      destination: { name: dst.name, units: dPos?.units || '0', balance: dPos?.balance || '0', priorPrice: dPos?.priorPrice, price: dp.price, opened: !dPos },
      mode, value, fee })

    const ov = await overview(policy, session)
    const balances = ov.held.filter((h) => h.position).map((h) => ({ fundId: h.id, fundName: h.name, balance: h.position.balance }))
    if (!dPos) balances.push({ fundId: dst.id, fundName: dst.name, balance: '0.00' })
    const allocationBefore = allocationByValue(balances)
    const allocationAfter = allocationByValue(balances.map((b) => b.fundId === src.id ? { ...b, balance: calc.source.closingBalance } : b.fundId === dst.id ? { ...b, balance: calc.destination.closingBalance } : b))

    const warnings = []
    const premium = str(policy.form?.funeralPremium).replace(/,/g, '').trim()
    if (DEC.test(premium)) for (const [f, closing] of [[src, calc.source.closingBalance], [dst, calc.destination.closingBalance]]) {
      const share = r2(new Decimal(premium).times(approvedAllocation(policy, f.id)).div(100))
      if (share.gt(0) && new Decimal(closing).lt(share)) warnings.push({ code: 'PREMIUM_EXCEPTION', message: `${f.name} would hold BWP ${closing}, below its allocated funeral premium of BWP ${share.toFixed(2)}. Monthly processing will flag this fund for administrator review.` })
    }
    if (isMoneyMarket(src.raw) && m.resolveSalaryConfig) {
      const cfg = m.resolveSalaryConfig(policy, null)
      if (cfg.amount && cfg.frequency === 'Monthly' && new Decimal(calc.source.closingBalance).lt(cfg.amount))
        warnings.push({ code: 'SALARY_SHORTFALL', message: `The Money Market balance after this switch (BWP ${calc.source.closingBalance}) is below the next monthly salary of BWP ${cfg.amount}.` })
    }
    const legOf = (f, pos, price, c) => ({ fundId: f.id, fundName: f.name, fundType: f.type, assetManagerName: f.assetManagerName,
      sequence: pos ? pos.nextSequence : 1, previousTransaction: pos ? pos.priorRef : 'opened-by-switch', unitPrice: price.price,
      previousUnitPrice: pos ? full(pos.priorPrice).toFixed() : null, unitsBefore: pos ? pos.units : '0', unitsMovement: c.unitsMovement,
      unitsHeldAfter: c.unitsHeldAfter, previousClosingBalance: pos ? pos.balance : '0.00', marketAdjustment: c.marketAdjustment,
      closingBalance: c.closingBalance, valuationId: price.valuationId, valuationRevision: price.valuationRevision, opened: !pos, rows: c.rows })
    const result = { policyId: policy.id, effectiveDate, year, switchNumberInYear, freeSwitchesPerYear: FREE_SWITCHES_PER_YEAR,
      freeSwitchesRemaining: Math.max(0, FREE_SWITCHES_PER_YEAR - switchNumberInYear), mode, requestedValue: value,
      switchAmount: calc.switchAmount, switchFee: calc.switchFee, netTransfer: calc.netTransfer, feeSource,
      unitsRedeemed: calc.source.unitsRedeemed, unitsPurchased: calc.destination.unitsPurchased,
      source: legOf(src, sPos, sp, calc.source), destination: legOf(dst, dPos, dp, calc.destination),
      allocationBefore, allocationAfter, warnings }
    const inputHash = crypto.createHash('sha256').update(JSON.stringify({ ...result, fundingRevision: funding.revision, policyStatus: policy.status })).digest('hex')
    return { ...result, inputHash }
  }
  return { compute, overview, fundsInPolicy }
}

const DEC_LEG = ['unitPrice', 'previousUnitPrice', 'unitsBefore', 'unitsMovement', 'unitsHeldAfter', 'previousClosingBalance', 'marketAdjustment', 'closingBalance']
const view = (s) => {
  const leg = (l) => ({ ...l, ...Object.fromEntries(DEC_LEG.map((k) => [k, l[k] == null ? null : str(l[k])])),
    rows: (l.rows || []).map((r) => ({ ...r, movement: str(r.movement), units: r.units == null ? null : str(r.units), unitPrice: r.unitPrice == null ? null : str(r.unitPrice), closingBalance: str(r.closingBalance) })) })
  return { id: str(s._id), policyId: s.policyId, effectiveDate: s.effectiveDate, year: s.year, switchNumberInYear: s.switchNumberInYear,
    mode: s.mode, requestedValue: s.requestedValue, switchAmount: str(s.switchAmount), switchFee: str(s.switchFee), netTransfer: str(s.netTransfer),
    feeSource: s.feeSource, source: leg(s.source), destination: leg(s.destination), allocationBefore: s.allocationBefore, allocationAfter: s.allocationAfter,
    warnings: s.warnings || [], documentId: s.documentId, authorisedBy: s.authorisedBy, confirmedAt: s.confirmedAt }
}
const docView = (d) => d && ({ id: str(d._id), policyId: d.policyId, category: d.category, fileName: d.fileName, mimeType: d.mimeType, size: d.size,
  status: d.status, switchId: d.switchId, uploadedBy: d.uploadedBy, uploadedAt: d.uploadedAt, linkedAt: d.linkedAt })

/* ----------------------- Routes ----------------------- */
function registerFundSwitch({ app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess, getPolicy, ...models }) {
  const multer = require('multer')
  const { createInvestmentGuards } = require('./investmentAccess.cjs')
  const { createFundingGuard } = require('./fundingAccess.cjs')
  const { getLedgerHeadModel, advanceLedgerHead } = require('./interestDeposit.cjs')
  const PolicyFundSwitch = getFundSwitchModel(mongoose), Counter = getSwitchCounterModel(mongoose), Doc = getSupportingDocumentModel(mongoose)
  const Head = getLedgerHeadModel(mongoose)
  const m = { ...models, PolicyFundSwitch, Head, isValidId: (id) => mongoose.Types.ObjectId.isValid(id), resolveSalaryConfig: require('./salaryPayment.cjs').resolveSalaryConfig }
  const svc = createFundSwitchService(m)
  const { requireInvestmentPolicyAccess } = createInvestmentGuards({ User, Organisation, requireRootOrgAccess, getPolicy })
  const { requireFundingManager } = createFundingGuard({ User, Organisation })
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOC_BYTES, files: 1 } })
  let indexReady
  const ensureIndexes = () => {
    if (!indexReady) indexReady = Promise.all([PolicyFundSwitch.createIndexes(), Counter.createIndexes(), Doc.createIndexes(), Head.createIndexes(), AuditLog.init()]).catch((e) => { indexReady = undefined; throw e })
    return indexReady
  }
  const meta = (req) => ({ ipAddress: req.headers?.['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown', userAgent: req.headers?.['user-agent'] || 'unknown' })
  const send = (res, e) => {
    if (e?.code === 11000 || e?.codeName === 'WriteConflict' || e?.code === 112) return res.status(409).json({ code: 'STATE_ADVANCED', message: 'Another transaction or switch was recorded first. Preview again.' })
    if (e?.status) return res.status(e.status).json({ code: e.code, message: e.message })
    if (e?.validation) return res.status(422).json({ code: 'STATE_REVIEW', message: e.message })
    console.error('Fund switch error:', e)
    res.status(503).json({ code: 'SWITCH_UNAVAILABLE', message: 'The switch could not be processed safely. Nothing was saved; retry after verification.' })
  }
  const base = '/api/policies/:policyId/fund-switches'

  app.get(base, authenticateToken, async (req, res) => {
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try {
      const policy = access.policy
      const records = await PolicyFundSwitch.find({ policyId: policy.id }).sort({ effectiveDate: 1, createdAt: 1 }).lean()
      const docs = await Doc.find({ policyId: policy.id, _id: { $in: records.map((r) => r.documentId).filter(m.isValidId) } }).lean()
      const ov = await svc.overview(policy)
      const year = Number(todayInBotswana().slice(0, 4))
      const used = records.filter((r) => r.year === year).length
      const funding = await models.PolicyFunding.findOne({ policyId: policy.id }).lean()
      const reason = String(policy.status).toUpperCase() !== 'ACTIVE' ? 'Policy must be Active before switching funds'
        : funding?.status !== 'confirmed' ? 'Policy funding must be confirmed first'
        : !ov.held.some((h) => h.position && new Decimal(h.position.units).gt(0)) ? 'No fund holds units yet' : ''
      res.json({ policyStatus: policy.status, canSwitch: !reason && access.permissions.canExecuteInvestmentTransactions, reason,
        year, switchesUsed: used, freeSwitchesPerYear: FREE_SWITCHES_PER_YEAR, freeSwitchesRemaining: Math.max(0, FREE_SWITCHES_PER_YEAR - used),
        today: todayInBotswana(), held: ov.held, destinations: ov.destinations,
        eligibilityNote: 'Current limitation: any Active Prudential or Money Market fund may be selected. Product-specific fund eligibility rules are not yet defined and need client confirmation.',
        records: records.map((r) => ({ ...view(r), document: docView(docs.find((d) => String(d._id) === r.documentId)) })) })
    } catch (e) { send(res, e) }
  })

  app.post(`${base}/preview`, authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try { res.json({ status: 'PREVIEW', ...await svc.compute(access.policy, req.body) }) } catch (e) { send(res, e) }
  })

  app.post(`${base}/documents`, authenticateToken, (req, res, next) => upload.single('file')(req, res, (err) => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ code: 'INVALID_FILE', message: err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 10 MB' : 'The file could not be uploaded' })
    next()
  }), async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try {
      const f = req.file
      if (!f?.buffer?.length) throw fail(400, 'NO_FILE', 'Attach the signed Fund Switching Form')
      if (!DOC_TYPES.includes(f.mimetype)) throw fail(400, 'INVALID_FILE', 'Upload a PDF, JPG or PNG file')
      await ensureIndexes()
      const doc = await Doc.create({ policyId: access.policy.id, category: 'FUND_SWITCH_FORM', fileName: String(f.originalname || 'fund-switch-form').slice(0, 200),
        mimeType: f.mimetype, size: f.size, sha256: crypto.createHash('sha256').update(f.buffer).digest('hex'), data: f.buffer,
        uploadedBy: { id: String(actor.id), name: actor.name }, uploadedAt: new Date() })
      await AuditLog.create({ userId: m.isValidId(String(actor.id)) ? actor.id : undefined, userName: actor.name, action: 'SUPPORTING_DOCUMENT_UPLOADED',
        details: `Fund Switching Form uploaded for policy ${access.policy.id}`, metadata: { policyId: access.policy.id, documentId: String(doc._id), fileName: doc.fileName, sha256: doc.sha256 }, ...meta(req) })
      res.status(201).json(docView(doc.toObject()))
    } catch (e) { send(res, e) }
  })

  app.get(`${base}/documents/:documentId/file`, authenticateToken, async (req, res) => {
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    try {
      if (!m.isValidId(req.params.documentId)) throw fail(400, 'INVALID_DOCUMENT', 'Invalid document')
      const doc = await Doc.findOne({ _id: req.params.documentId, policyId: access.policy.id }).select('+data').lean()
      if (!doc) throw fail(404, 'DOCUMENT_NOT_FOUND', 'Document not found')
      await AuditLog.create({ userId: req.user.userId, userName: req.user.name, action: 'SUPPORTING_DOCUMENT_VIEWED',
        details: `Fund Switching Form viewed for policy ${access.policy.id}`, metadata: { policyId: access.policy.id, documentId: String(doc._id), switchId: doc.switchId }, ...meta(req) })
      res.setHeader('Content-Type', doc.mimeType)
      res.setHeader('Content-Disposition', `inline; filename="${doc.fileName.replace(/["\r\n]/g, '')}"`)
      res.send(Buffer.from(doc.data.buffer || doc.data))
    } catch (e) { send(res, e) }
  })

  app.post(base, authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return
    const access = await requireInvestmentPolicyAccess(req, res); if (!access) return
    const b = req.body || {}
    if (b.confirmed !== true) return res.status(400).json({ code: 'NOT_CONFIRMED', message: 'Tick the confirmation before posting the switch' })
    if (typeof b.idempotencyKey !== 'string' || !/^[\w-]{16,80}$/.test(b.idempotencyKey)) return res.status(400).json({ code: 'INVALID_KEY', message: 'Missing submission key' })
    if (!m.isValidId(String(b.documentId || ''))) return res.status(400).json({ code: 'DOCUMENT_REQUIRED', message: 'Upload the signed Fund Switching Form before confirming' })
    try {
      await ensureIndexes()
      const existing = await PolicyFundSwitch.findOne({ idempotencyKey: b.idempotencyKey }).lean()
      if (existing) return existing.policyId === access.policy.id ? res.status(200).json(view(existing)) : res.status(409).json({ code: 'INVALID_KEY', message: 'Submission key already used' })
      const session = await mongoose.startSession()
      let saved
      try {
        await session.withTransaction(async () => {
          const policy = await read(getPolicy().findOne({ id: access.policy.id }, { 'form.documents': 0 }), session)
          if (!policy?.clientId) throw fail(404, 'NOT_FOUND', 'Client policy not found')
          const doc = await read(Doc.findOne({ _id: b.documentId, policyId: policy.id, category: 'FUND_SWITCH_FORM' }), session)
          if (!doc || doc.status !== 'UPLOADED') throw fail(409, 'DOCUMENT_REQUIRED', 'Upload a new signed Fund Switching Form for this switch')
          const p = await svc.compute(policy, b, session)
          if (p.inputHash !== b.inputHash) throw fail(409, 'PREVIEW_STALE', 'Balances, prices, fees or the switch count changed since the preview. Preview again.')
          // Claims this switch's number in the year; a concurrent switch with the same expected count conflicts.
          await Counter.updateOne({ policyId: policy.id, year: p.year, count: p.switchNumberInYear - 1 }, { $inc: { count: 1 } }, { upsert: true, session })
          const D = (v) => (v == null ? undefined : mongoose.Types.Decimal128.fromString(String(v)))
          const leg = (l) => ({ ...l, ...Object.fromEntries(DEC_LEG.map((k) => [k, D(l[k])])),
            rows: l.rows.map((r) => ({ ...r, movement: D(r.movement), units: D(r.units), unitPrice: D(r.unitPrice), closingBalance: D(r.closingBalance) })) })
          const [rec] = await PolicyFundSwitch.create([{ ...p, switchAmount: D(p.switchAmount), switchFee: D(p.switchFee), netTransfer: D(p.netTransfer),
            source: leg(p.source), destination: leg(p.destination), documentId: String(doc._id), idempotencyKey: b.idempotencyKey,
            authorisedBy: { id: String(actor.id), name: actor.name }, confirmedAt: new Date() }], { session })
          const linked = await Doc.updateOne({ _id: doc._id, status: 'UPLOADED' }, { $set: { status: 'LINKED', switchId: String(rec._id), linkedAt: new Date() } }, { session })
          if (linked.modifiedCount !== 1) throw fail(409, 'DOCUMENT_REQUIRED', 'The signed form was already used by another switch')
          await advanceLedgerHead(Head, { policyId: policy.id, fundId: p.source.fundId, sequence: p.source.sequence, ref: `switch:${rec._id}` }, session)
          await advanceLedgerHead(Head, { policyId: policy.id, fundId: p.destination.fundId, sequence: p.destination.sequence, ref: `switch:${rec._id}` }, session)
          await AuditLog.create([{ userId: m.isValidId(String(actor.id)) ? actor.id : undefined, userName: actor.name, action: 'FUND_SWITCH_RECORDED',
            details: `Fund switch of BWP ${p.switchAmount} from ${p.source.fundName} to ${p.destination.fundName} on ${p.effectiveDate} for policy ${policy.id}`,
            metadata: { switchId: String(rec._id), documentId: String(doc._id), ...p }, ...meta(req) }], { session })
          saved = rec.toObject()
        }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } })
      } finally { await session.endSession() }
      res.status(201).json(view(saved))
    } catch (e) { send(res, e) }
  })
  return { PolicyFundSwitch }
}

module.exports = { FREE_SWITCHES_PER_YEAR, fundSwitchCalculation, feeForSwitch, allocationByValue, resolveSwitchFee, legEntries, loadSwitchLegs,
  openingFromSwitch, sumUnits, fundPosition, createFundSwitchService, getFundSwitchModel, getSwitchCounterModel, getSupportingDocumentModel, registerFundSwitch, todayInBotswana }
