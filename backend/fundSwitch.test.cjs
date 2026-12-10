/** Pure fund switch rules: fee from the 6th switch, fee out of the switched amount, exact reconciliation, price moves. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Decimal = require("decimal.js").clone({ precision: 80 });
const { fundSwitchCalculation, feeForSwitch, allocationByValue, resolveSwitchFee } = require("./fundSwitch.cjs");

const mm = (units, balance) => ({ name: "Money Market Fund", units, balance, priorPrice: "1.00", price: "1.00" });

test("first five switches in a year are free; the sixth onwards pay the configured fee", () => {
  for (let n = 1; n <= 5; n++) assert.equal(feeForSwitch(n, "180.00"), "0.00");
  assert.equal(feeForSwitch(6, "180.00"), "180.00");
  assert.equal(feeForSwitch(9, "180.00"), "180.00");
});

test("the fee comes out of the switched amount and both sides reconcile to the cent", () => {
  const c = fundSwitchCalculation({ source: mm("20000", "20000.00"), destination: { name: "Managed Prudential Fund", units: "1000", balance: "3100.00", priorPrice: "3.1", price: "3.1" }, mode: "AMOUNT", value: "5000", fee: "180" });
  assert.equal(c.switchAmount, "5000.00"); assert.equal(c.switchFee, "180.00"); assert.equal(c.netTransfer, "4820.00");
  assert.equal(c.source.closingBalance, "15000.00");
  assert.equal(c.destination.closingBalance, "7920.00");
  assert.deepEqual(c.source.rows.map((r) => [r.type, r.movement, r.closingBalance]), [["SWITCH_OUT", "-4820.00", "15180.00"], ["SWITCH_FEE", "-180.00", "15000.00"]]);
  assert.equal(new Decimal(c.netTransfer).plus(c.switchFee).toFixed(2), c.switchAmount);
  assert.equal(c.destination.unitsPurchased, new Decimal("4820").div("3.1").toSignificantDigits(34).toFixed());
});

test("Prudential source gets a market price adjustment before redeeming at the effective-date price", () => {
  const c = fundSwitchCalculation({ source: { name: "Managed Prudential Fund", units: "16234.82", balance: "50000.00", priorPrice: "3.0798", price: "3.1" }, destination: { ...mm("0", "0"), opened: false }, mode: "AMOUNT", value: "10000", fee: "0" });
  assert.equal(c.source.marketAdjustment, "327.94");
  assert.equal(c.source.closingBalance, "40327.94");
  assert.equal(c.source.unitsRedeemed, new Decimal("10000").div("3.1").toSignificantDigits(34).toFixed());
  assert.equal(c.source.rows[0].type, "MARKET_ADJUSTMENT");
});

test("100% switches redeem every unit exactly; amounts above the balance are refused", () => {
  const c = fundSwitchCalculation({ source: mm("12345.678", "12345.68"), destination: { ...mm("0", "0"), opened: true }, mode: "PERCENT", value: "100", fee: "0" });
  assert.equal(c.source.unitsHeldAfter, "0"); assert.equal(c.source.closingBalance, "0.00");
  assert.throws(() => fundSwitchCalculation({ source: mm("100", "100.00"), destination: mm("0", "0"), mode: "AMOUNT", value: "100.01", fee: "0" }), /exceeds/);
  assert.throws(() => fundSwitchCalculation({ source: mm("100", "100.00"), destination: mm("0", "0"), mode: "AMOUNT", value: "150", fee: "180" }), /exceeds|more than the switch fee/);
});

test("allocation by value and switch fee source", () => {
  assert.deepEqual(allocationByValue([{ fundId: "a", balance: "75" }, { fundId: "b", balance: "25" }]).map((x) => x.percent), ["75.00", "25.00"]);
  assert.deepEqual(resolveSwitchFee({ form: { switchFee: "BWP 180" } }, { switchFee: "200" }), { fee: "180.00", source: "policy" });
  assert.deepEqual(resolveSwitchFee({ form: {} }, { switchFee: "200" }), { fee: "200.00", source: "fee-configuration" });
  assert.deepEqual(resolveSwitchFee({ form: {} }, {}), { fee: null, source: null });
});
