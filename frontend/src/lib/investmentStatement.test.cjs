const { test } = require("node:test")
const assert = require("node:assert/strict")
const ts = require("typescript")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const src = ts.transpileModule(readFileSync(join(__dirname, "investmentStatement.ts"), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
const m = { exports: {} }; new Function("module", "exports", "require", src)(m, m.exports, require)
const { buildStatement, formatUnits, formatPrice, formatMoney } = m.exports
const p = (o) => ({ fundId: "f1", purchaseDate: "2026-03-01", investmentAmount: "1000.00", unitPrice: "2.123456", units: "470.9325861106612524136649570588374", closingBalance: "1000.00", ...o })

test("no purchase gives no rows", () => assert.deepEqual(buildStatement([], "f1"), []))
test("initial purchase maps stored values exactly", () => {
  const [r] = buildStatement([p()], "f1")
  assert.equal(r.description, "Net Investment Amount")
  assert.equal(r.units, "470.9325861106612524136649570588374")
  assert.equal(formatUnits(r.units), "470.93")
  assert.equal(formatPrice(r.unitPrice), "BWP 2.123456")
  assert.equal(formatMoney(r.marketValue), "BWP 1,000.00")
  assert.equal(r.closingBalance, "1000.00")
})
test("other fund excluded", () => assert.equal(buildStatement([p({ fundId: "f2" })], "f1").length, 0))
test("chronological order", () => {
  const rows = buildStatement([p({ purchaseDate: "2026-05-01" }), p({ purchaseDate: "2026-01-01" })], "f1")
  assert.deepEqual(rows.map((r) => r.date), ["2026-01-01", "2026-05-01"])
})
test("rounds half-up and brackets negatives", () => {
  assert.equal(formatUnits("442642.3793752841"), "442,642.38")
  assert.equal(formatMoney("-12.345"), "(BWP 12.35)")
})
const { latestClosingBalance } = m.exports
const adj = (o) => ({ fundId: "f1", valuationDate: "2026-04-01", newUnitPrice: "2.2", adjustment: "-35.5", newClosingBalance: "964.50", ...o })
test("market adjustment row: blank units, signed movement, stored balance", () => {
  const rows = buildStatement([p()], "f1", [adj()])
  assert.equal(rows[1].description, "Market Price Adjustment")
  assert.equal(rows[1].units, null)
  assert.equal(formatMoney(rows[1].marketValue), "(BWP 35.50)")
  assert.equal(latestClosingBalance(rows), "964.50")
})
test("adjustments interleave chronologically and other funds excluded", () => {
  const rows = buildStatement([p()], "f1", [adj({ valuationDate: "2026-06-01", newClosingBalance: "9" }), adj(), adj({ fundId: "f2" })])
  assert.deepEqual(rows.map((r) => r.date), ["2026-03-01", "2026-04-01", "2026-06-01"])
  assert.equal(latestClosingBalance(rows), "9")
})

test("monthly batch expands into three consecutive rows with negative expenses", () => {
  const b = { fundId: "f1", valuationDate: "2026-03-31", newUnitPrice: "2.2", sequence: 1, rows: [
    { type: "MARKET_ADJUSTMENT", description: "Market Price Adjustment", movement: "36.85", closingBalance: "1036.85" },
    { type: "FUNERAL_PREMIUM", description: "Funeral Cover Premium", movement: "-14.00", closingBalance: "1022.85" },
    { type: "ADMIN_FEE", description: "Administration Fee", movement: "-0.86", closingBalance: "1021.99" }] }
  const rows = buildStatement([p()], "f1", [], [b, { ...b, fundId: "other" }])
  assert.deepEqual(rows.map((r) => r.description), ["Net Investment Amount", "Market Price Adjustment", "Funeral Cover Premium", "Administration Fee"])
  assert.equal(rows[2].units, null); assert.equal(rows[3].unitPrice, "2.2")
  assert.equal(formatMoney(rows[2].marketValue), "(BWP 14.00)"); assert.equal(formatMoney(rows[3].marketValue), "(BWP 0.86)")
  assert.equal(rows[3].closingBalance, "1021.99")
})

test("market adjustment row shows price movement; deductions show new price", () => {
  const rows = (pp, np) => m.exports.buildStatement([], "f", [], [{ fundId: "f", valuationDate: "2026-11-24", previousUnitPrice: pp, newUnitPrice: np, sequence: 1,
    rows: [{ type: "MARKET_ADJUSTMENT", description: "MA", movement: "1", closingBalance: "1" }, { type: "FUNERAL_PREMIUM", description: "FP", movement: "-1", closingBalance: "0" }, { type: "ADMIN_FEE", description: "AF", movement: "-1", closingBalance: "-1" }] }])
  const up = rows("3.0798", "3.1024")
  assert.equal(m.exports.roundDecimal(up[0].unitPrice, 6), "0.022600")
  assert.equal(up[1].unitPrice, "3.1024"); assert.equal(up[2].unitPrice, "3.1024")
  assert.equal(m.exports.roundDecimal(rows("3.1024", "3.0798")[0].unitPrice, 6), "-0.022600")
})

test("legacy market adjustment row also shows price movement", () => {
  const r = m.exports.buildStatement([], "f", [{ fundId: "f", valuationDate: "2026-11-24", previousUnitPrice: "3.0798", newUnitPrice: "3.1024", adjustment: "1", newClosingBalance: "1" }])
  assert.equal(m.exports.roundDecimal(r[0].unitPrice, 6), "0.022600")
})

test("preview and statement share stored funeral and administration fee units", () => {
  const { batchRowUnits } = m.exports
  const b = { interestUnits: "5", funeralUnits: "-4.512635379061371", adminFeeUnits: "-0.87" }
  assert.equal(batchRowUnits(b, "FUNERAL_PREMIUM"), "-4.512635379061371")
  assert.equal(batchRowUnits(b, "ADMIN_FEE"), "-0.87")
  assert.equal(batchRowUnits(b, "MARKET_ADJUSTMENT"), null)
})

test("funeral row shows stored units; fee and market rows blank; legacy batch blank", () => {
  const rows = [{ type: "MARKET_ADJUSTMENT", description: "M", movement: "1", closingBalance: "1" }, { type: "FUNERAL_PREMIUM", description: "F", movement: "-14.00", closingBalance: "1" }, { type: "ADMIN_FEE", description: "A", movement: "-1", closingBalance: "1" }]
  const s = buildStatement([], "f1", [], [{ fundId: "f1", valuationDate: "2026-06-30", newUnitPrice: "3.1024", previousUnitPrice: "3.0798", funeralUnits: "-4.512635379061371", unitsHeldAfter: "442637.8667", rows }])
  assert.deepEqual(s.map((r) => r.units), [null, "-4.512635379061371", null])
  assert.equal(formatUnits(s[1].units), "(4.51)")
  assert.equal(buildStatement([], "f1", [], [{ fundId: "f1", valuationDate: "2026-06-30", newUnitPrice: "3.1", rows }])[1].units, null)
  assert.equal(m.exports.currentUnitsHeld("100", [{ fundId: "f1", sequence: 1, unitsHeldAfter: "95.5", rows: [] }, { fundId: "f1", sequence: 2, rows: [] }], "f1"), "95.5")
})

test("Interest row uses stored positive units, 1.00 price, movement and closing balance", () => {
  const deposits = [{ fundId: "f1", transactionDate: "2026-04-01", sequence: 1, unitPrice: "1.00", addedUnits: "12.34", interestAmount: "12.34", closingBalance: "1012.34" }]
  const rows = buildStatement([p({ unitPrice: "1.00", units: "1000" })], "f1", [], [], deposits)
  assert.equal(rows[1].description, "Interest on Deposit")
  assert.equal(rows[1].units, "12.34"); assert.equal(rows[1].unitPrice, "1.00")
  assert.equal(rows[1].marketValue, "12.34"); assert.equal(latestClosingBalance(rows), "1012.34")
  assert.equal(buildStatement([], "other", [], [], deposits).length, 0)
})
test("Interest and funeral movements affect holdings exactly once, not cumulative snapshots", () => {
  const batches = [{ fundId: "f1", sequence: 1, funeralUnits: "-2.5", unitsHeldAfter: "97.5", rows: [] }]
  const deposits = [{ fundId: "f1", addedUnits: "12.34", unitsHeldAfter: "109.84" }, { fundId: "f1", addedUnits: "5.01", unitsHeldAfter: "114.85" }]
  assert.equal(m.exports.currentUnitsHeld("100.123456789", batches, "f1", deposits), "114.973456789")
})
test("Money Market monthly batch shows signed units per row and units held include interest, premium and fee", () => {
  const b = { kind: "MONEY_MARKET", fundId: "f", valuationDate: "2026-02-01", newUnitPrice: "1.00", sequence: 1, interestUnits: "5", funeralUnits: "-6", adminFeeUnits: "-0.84",
    rows: [{ type: "MONTHLY_INTEREST", description: "Monthly Interest", movement: "5.00", closingBalance: "1005.00" },
      { type: "FUNERAL_PREMIUM", description: "Funeral Cover Premium", movement: "-6.00", closingBalance: "999.00" },
      { type: "ADMIN_FEE", description: "Administration Fee", movement: "-0.84", closingBalance: "998.16" }] }
  const rows = m.exports.buildStatement([], "f", [], [b])
  assert.deepEqual(rows.map(r => [r.description, r.units]), [["Monthly Interest", "5"], ["Funeral Cover Premium", "-6"], ["Administration Fee", "-0.84"]])
  assert.equal(m.exports.currentUnitsHeld("1000", [b], "f", []), "998.16")
})

test("Investment Return row follows same-date monthly batch; its units count in holdings", () => {
  const b = { fundId: "f1", valuationDate: "2026-02-28", newUnitPrice: "3.1024", previousUnitPrice: "3.0798", sequence: 1, funeralUnits: "-4.5", adminFeeUnits: "-1", unitsHeldAfter: "994.5",
    rows: [{ type: "MARKET_ADJUSTMENT", description: "Market Price Adjustment", movement: "1", closingBalance: "1001" }, { type: "FUNERAL_PREMIUM", description: "Funeral Cover Premium", movement: "-14", closingBalance: "987" }, { type: "ADMIN_FEE", description: "Administration Fee", movement: "-1", closingBalance: "986" }] }
  const r = { fundId: "f1", valuationDate: "2026-02-28", sequence: 2, investmentReturn: "100.00", unitPrice: "3.1024", unitsAcquired: "32.2331", unitsHeldAfter: "1026.7331", closingBalance: "1086.00" }
  const rows = m.exports.buildStatement([p({ purchaseDate: "2026-01-01" })], "f1", [], [b], [], [r])
  assert.deepEqual(rows.map(x => x.description).slice(-2), ["Administration Fee", "Investment Return"])
  assert.equal(rows[rows.length - 1].units, "32.2331")
  assert.equal(m.exports.currentUnitsHeld("1000", [b], "f1", [], [r]), "1026.7331")
})

test("Money Market salary payments reduce units held once and appear as statement rows", () => {
  const { currentUnitsHeld } = m.exports
  const salaries = [{ fundId: "mm", paymentDate: "2026-04-20", amount: "4000.00", units: "-4000.00", unitPrice: "1.00", closingBalance: "16000.00", sequence: 1 }]
  assert.equal(Number(currentUnitsHeld("20000", [], "mm", [], [], salaries)), 16000)
  const rows = buildStatement([p({ fundId: "mm", units: "20000", unitPrice: "1.00", investmentAmount: "20000.00", closingBalance: "20000.00" })], "mm", [], [], [], [], salaries)
  const row = rows.find((r) => r.type === "SALARY_PAYMENT")
  assert.equal(row.marketValue, "-4000.00"); assert.equal(row.closingBalance, "16000.00"); assert.equal(row.units, "-4000.00")
})

test("salary payment appears in the statement and the last balance reconciles with the fund balance", () => {
  const purchase = p({ purchaseDate: "2026-11-30", investmentAmount: "175200.00", unitPrice: "1", units: "175200", closingBalance: "175200.00" })
  const salary = { fundId: "f1", paymentDate: "2027-01-20", amount: "4000.00", units: "-4000", unitPrice: "1", closingBalance: "171200.00", sequence: 1 }
  const rows = buildStatement([purchase], "f1", [], [], [], [], [salary])
  assert.deepEqual(rows.map(r => r.type), ["INITIAL_PURCHASE", "SALARY_PAYMENT"])
  assert.equal(rows[1].marketValue, "-4000.00")
  assert.equal(rows[rows.length - 1].closingBalance, "171200.00")
})
test("same-date movements follow their stored ledger sequence", () => {
  const purchase = p({ purchaseDate: "2026-11-30", closingBalance: "100.00" })
  const dep = { fundId: "f1", transactionDate: "2026-12-20", interestAmount: "5.00", unitPrice: "1", addedUnits: "5", closingBalance: "105.00", sequence: 1 }
  const sal = { fundId: "f1", paymentDate: "2026-12-20", amount: "10.00", units: "-10", unitPrice: "1", closingBalance: "95.00", sequence: 2 }
  const rows = buildStatement([purchase], "f1", [], [], [dep], [], [sal])
  assert.deepEqual(rows.map(r => r.closingBalance), ["100.00", "105.00", "95.00"])
})

test("fund switch rows appear in each fund's statement in stored order, from stored values only", () => {
  const sw = { effectiveDate: "2026-03-10",
    source: { fundId: "f1", sequence: 4, rows: [
      { type: "SWITCH_OUT", description: "Fund Switch to Money Market Fund", movement: "-820.00", units: "-820", unitPrice: "1", closingBalance: "180.00" },
      { type: "SWITCH_FEE", description: "Switch Fee", movement: "-180.00", units: "-180", unitPrice: "1", closingBalance: "0.00" }] },
    destination: { fundId: "f2", sequence: 2, rows: [{ type: "SWITCH_IN", description: "Fund Switch from Managed Prudential Fund", movement: "820.00", units: "820", unitPrice: "1", closingBalance: "820.00" }] } }
  const src = buildStatement([p()], "f1", [], [], [], [], [], [sw])
  assert.deepEqual(src.slice(1).map((r) => [r.type, r.marketValue, r.closingBalance]), [["FUND_SWITCH_OUT", "-820.00", "180.00"], ["SWITCH_FEE", "-180.00", "0.00"]])
  const dst = buildStatement([], "f2", [], [], [], [], [], [sw])
  assert.deepEqual(dst.map((r) => [r.description, r.closingBalance]), [["Fund Switch from Managed Prudential Fund", "820.00"]])
})
