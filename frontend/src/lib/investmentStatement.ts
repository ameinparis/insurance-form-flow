/** Investment statement rows, built only from stored transaction records. No balances are recomputed here. */
export type StatementEntryType =
  | "INITIAL_PURCHASE" | "MARKET_PRICE_ADJUSTMENT" | "FUNERAL_COVER_PREMIUM" | "ADMINISTRATION_FEE"
  | "INVESTMENT_RETURN" | "SALARY_PAYMENT" | "MONTHLY_INTEREST" | "INTEREST_ON_DEPOSIT" | "FUND_SWITCH_OUT" | "FUND_SWITCH_IN" | "SWITCH_FEE" | "OTHER"

export const STATEMENT_DESCRIPTIONS: Record<StatementEntryType, string> = {
  INITIAL_PURCHASE: "Net Investment Amount", MARKET_PRICE_ADJUSTMENT: "Market Price Adjustment",
  FUNERAL_COVER_PREMIUM: "Funeral Cover Premium", ADMINISTRATION_FEE: "Administration Fee",
  INVESTMENT_RETURN: "Investment Return", SALARY_PAYMENT: "Salary Payment", MONTHLY_INTEREST: "Monthly Interest", OTHER: "Other",
  INTEREST_ON_DEPOSIT: "Interest on Deposit", FUND_SWITCH_OUT: "Fund Switch Out", FUND_SWITCH_IN: "Fund Switch In", SWITCH_FEE: "Switch Fee",
}

/** A stored fund switch: each leg carries its own statement rows (optional market adjustment, switch, fee). */
export interface StoredSwitchLeg { fundId: string; sequence: number; rows: { type: string; description: string; movement: string; units: string | null; unitPrice: string | null; closingBalance: string }[] }
export interface StoredFundSwitchRows { effectiveDate: string; source: StoredSwitchLeg; destination: StoredSwitchLeg }
const SWITCH_TYPES: Record<string, StatementEntryType> = { MARKET_ADJUSTMENT: "MARKET_PRICE_ADJUSTMENT", SWITCH_OUT: "FUND_SWITCH_OUT", SWITCH_IN: "FUND_SWITCH_IN", SWITCH_FEE: "SWITCH_FEE" }

/** All numeric fields are exact decimal strings as stored; signed where they represent movements. */
export interface StatementEntry {
  type: StatementEntryType; date: string; description: string
  units: string | null; unitPrice: string | null; marketValue: string; closingBalance: string
}

export interface StoredPurchase { fundId: string; purchaseDate: string; investmentAmount: string; unitPrice: string; units: string; closingBalance: string }
export interface StoredInterestDeposit { fundId: string; transactionDate: string; interestAmount: string; unitPrice: string; addedUnits: string; closingBalance: string; sequence: number; authorisedBy?: { id: string; name?: string }; confirmedAt?: string }
export interface StoredSalaryPayment { fundId: string; paymentDate: string; amount: string; units?: string | null; unitPrice?: string | null; closingBalance?: string | null; sequence?: number }

export interface StoredInvestmentReturn { fundId: string; valuationDate: string; sequence: number; investmentReturn: string; unitPrice: string; unitsAcquired: string; unitsHeldAfter: string; closingBalance: string }

export interface StoredMarketAdjustment { fundId: string; valuationDate: string; newUnitPrice: string; previousUnitPrice?: string; adjustment: string; newClosingBalance: string; sequence?: number }

export interface StoredMonthlyBatch { fundId: string; valuationDate: string; newUnitPrice: string; previousUnitPrice?: string; sequence?: number; funeralUnits?: string | null; adminFeeUnits?: string | null; unitsHeldAfter?: string | null
  kind?: "MONEY_MARKET"; interestUnits?: string | null
  rows: { type: string; description: string; movement: string; closingBalance: string }[] }

const BATCH_TYPES: Record<string, StatementEntryType> = { MARKET_ADJUSTMENT: "MARKET_PRICE_ADJUSTMENT", FUNERAL_PREMIUM: "FUNERAL_COVER_PREMIUM", ADMIN_FEE: "ADMINISTRATION_FEE", MONTHLY_INTEREST: "MONTHLY_INTEREST" }

/** The preview and confirmed statement read the same stored unit fields. */
export function batchRowUnits(b: Pick<StoredMonthlyBatch, "interestUnits" | "funeralUnits" | "adminFeeUnits">, rowType: string): string | null {
  if (rowType === "MONTHLY_INTEREST") return b.interestUnits || null
  if (rowType === "FUNERAL_PREMIUM") return b.funeralUnits || null
  if (rowType === "ADMIN_FEE") return b.adminFeeUnits || null
  return null
}

/** Rows from stored records only. Market Price Adjustment rows leave Number of Units blank (Excel convention). */
export function buildStatement(purchases: StoredPurchase[], fundId: string | undefined, adjustments: StoredMarketAdjustment[] = [], batches: StoredMonthlyBatch[] = [], deposits: StoredInterestDeposit[] = [], returns: StoredInvestmentReturn[] = [], salaries: StoredSalaryPayment[] = [], switches: StoredFundSwitchRows[] = []): StatementEntry[] {
  if (!fundId) return []
  const rows: StatementEntry[] = [
    ...deposits.filter(d => d.fundId === fundId).sort((a, b) => a.sequence - b.sequence).map(d => ({ type: "INTEREST_ON_DEPOSIT" as const,
      date: d.transactionDate, description: STATEMENT_DESCRIPTIONS.INTEREST_ON_DEPOSIT, units: d.addedUnits,
      unitPrice: d.unitPrice, marketValue: d.interestAmount, closingBalance: d.closingBalance, seq: d.sequence })),
    ...salaries.filter(s => s.fundId === fundId).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).map(s => ({ type: "SALARY_PAYMENT" as const,
      date: s.paymentDate, description: STATEMENT_DESCRIPTIONS.SALARY_PAYMENT, units: s.units ?? null,
      unitPrice: s.unitPrice ?? null, marketValue: `-${s.amount}`, closingBalance: s.closingBalance ?? "", seq: s.sequence })),
    ...purchases.filter((p) => p.fundId === fundId).map((p) => ({ type: "INITIAL_PURCHASE" as const, date: p.purchaseDate, description: STATEMENT_DESCRIPTIONS.INITIAL_PURCHASE,
      units: p.units, unitPrice: p.unitPrice, marketValue: p.investmentAmount, closingBalance: p.closingBalance, seq: 0 })),
    ...adjustments.filter((a) => a.fundId === fundId).map((a) => ({ type: "MARKET_PRICE_ADJUSTMENT" as const, date: a.valuationDate,
      description: STATEMENT_DESCRIPTIONS.MARKET_PRICE_ADJUSTMENT, units: null, unitPrice: batchRowUnitPrice(a, "MARKET_ADJUSTMENT"), marketValue: a.adjustment, closingBalance: a.newClosingBalance })),
    // Each monthly batch expands into its stored rows, in stored order (expense units not yet calculated).
    ...batches.filter((b) => b.fundId === fundId).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).flatMap((b) => b.rows.map((r) => {
      const type = BATCH_TYPES[r.type] || "OTHER"
      return { type, date: b.valuationDate, description: r.description || STATEMENT_DESCRIPTIONS[type], units: batchRowUnits(b, r.type), unitPrice: batchRowUnitPrice(b, r.type), marketValue: r.movement, closingBalance: r.closingBalance, seq: b.sequence }
    })),
    // Investment Returns follow monthly processing on a shared date (listed after batches; the sort keeps that order).
    ...returns.filter((r) => r.fundId === fundId).sort((a, b) => a.sequence - b.sequence).map((r) => ({ type: "INVESTMENT_RETURN" as const, date: r.valuationDate,
      description: STATEMENT_DESCRIPTIONS.INVESTMENT_RETURN, units: r.unitsAcquired, unitPrice: r.unitPrice, marketValue: r.investmentReturn, closingBalance: r.closingBalance })),
    // Fund switches: the leg for this fund expands into its stored rows, in stored order.
    ...switches.flatMap((sw) => [sw.source, sw.destination].filter((l) => l?.fundId === fundId).flatMap((l) => l.rows.map((r) => {
      const type = SWITCH_TYPES[r.type] || "OTHER"
      return { type, date: sw.effectiveDate, description: r.description || STATEMENT_DESCRIPTIONS[type], units: r.units, unitPrice: r.unitPrice, marketValue: r.movement, closingBalance: r.closingBalance, seq: l.sequence }
    }))),
  ] as (StatementEntry & { seq?: number })[]
  // Chronological: date, then stored ledger sequence (when both rows have one), then listing order.
  return rows.map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1
      : a.e.seq != null && b.e.seq != null && a.e.seq !== b.e.seq ? a.e.seq - b.e.seq : a.i - b.i))
    .map(({ e: { seq: _seq, ...e } }) => e as StatementEntry)
}

/** Latest stored closing balance (last row), never recomputed. */
export const latestClosingBalance = (rows: StatementEntry[]) => (rows.length ? rows[rows.length - 1].closingBalance : null)

/** Half-up rounding on a decimal string, without floating point. */
export function roundDecimal(value: string, places: number): string {
  const neg = value.trim().startsWith("-")
  const [ip, fp = ""] = value.trim().replace(/^[-+]/, "").split(".")
  const digits = (ip.replace(/^0+(?=\d)/, "") || "0") + fp.padEnd(places + 1, "0").slice(0, places + 1)
  let n = BigInt(digits.slice(0, -1) || "0")
  if (Number(digits.slice(-1)) >= 5) n += 1n
  const s = n.toString().padStart(places + 1, "0")
  const out = places ? `${s.slice(0, -places)}.${s.slice(-places)}` : s
  return neg && n !== 0n ? `-${out}` : out
}

const group = (v: string) => { const [i, d] = v.split("."); return i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (d !== undefined ? `.${d}` : "") }
const signed = (v: string, places: number, prefix = "") => {
  const r = roundDecimal(v, places)
  return r.startsWith("-") ? `(${prefix}${group(r.slice(1))})` : `${prefix}${group(r)}`
}
export const formatMoney = (v: string) => signed(v, 2, "BWP ")
export const formatUnits = (v: string) => signed(v, 2)
export const formatPrice = (v: string) => `BWP ${group(roundDecimal(v, 6))}`
export const formatDate = (iso: string) => iso.slice(0, 10).split("-").reverse().join(".")

/** Exact a - b on decimal strings (BigInt, no floating point). */
export function subtractDecimal(a: string, b: string): string {
  const parse = (v: string) => { const t = v.trim(); const neg = t.startsWith("-"); const [i, f = ""] = t.replace(/^[-+]/, "").split("."); return { neg, i, f } }
  const x = parse(a), y = parse(b), places = Math.max(x.f.length, y.f.length)
  const big = (p: { neg: boolean; i: string; f: string }) => { const n = BigInt((p.i || "0") + p.f.padEnd(places, "0")); return p.neg ? -n : n }
  const d = big(x) - big(y), neg = d < 0n, s = (neg ? -d : d).toString().padStart(places + 1, "0")
  const out = places ? `${s.slice(0, -places)}.${s.slice(-places)}` : s
  return neg ? `-${out}` : out
}

/** Excel convention: the Market Price Adjustment row shows the price movement (stored new - stored previous); other rows show the new price. */
export function batchRowUnitPrice(b: { newUnitPrice: string; previousUnitPrice?: string }, rowType: string): string {
  return rowType === "MARKET_ADJUSTMENT" && b.previousUnitPrice ? subtractDecimal(b.newUnitPrice, b.previousUnitPrice) : b.newUnitPrice
}

/** Current units held: last monthly batch's stored unitsHeldAfter (legacy batches deduct nothing), else purchase units. */
export function currentUnitsHeld(purchaseUnits: string, batches: StoredMonthlyBatch[], fundId: string, deposits: StoredInterestDeposit[] = [], returns: StoredInvestmentReturn[] = [], salaries: StoredSalaryPayment[] = []): string {
  if (deposits.some(d => d.fundId === fundId) || salaries.some(s => s.fundId === fundId) || batches.some(b => b.fundId === fundId && b.kind === "MONEY_MARKET")) {
    // Money Market: purchase units plus every stored unit movement, each exactly once.
    let held = purchaseUnits
    for (const batch of batches.filter(b => b.fundId === fundId && b.funeralUnits))
      for (const u of [batch.interestUnits, batch.funeralUnits, batch.adminFeeUnits]) if (u) held = subtractDecimal(held, subtractDecimal("0", u))
    for (const deposit of deposits.filter(d => d.fundId === fundId)) held = subtractDecimal(held, subtractDecimal("0", deposit.addedUnits))
    for (const salary of salaries.filter(s => s.fundId === fundId)) if (salary.units) held = subtractDecimal(held, subtractDecimal("0", salary.units)) // stored as signed (negative) units
    return held
  }
  // Prudential: the latest stored record (by ledger sequence) carries the holdings, including Investment Return units.
  const b = [...batches.filter((x) => x.fundId === fundId && x.unitsHeldAfter), ...returns.filter((r) => r.fundId === fundId)]
    .sort((a, c) => (a.sequence ?? 0) - (c.sequence ?? 0))
  return b.length ? (b[b.length - 1].unitsHeldAfter as string) : purchaseUnits
}
