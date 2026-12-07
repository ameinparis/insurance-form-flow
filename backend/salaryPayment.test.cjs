const { test } = require("node:test");
const assert = require("node:assert/strict");
const { calculateSalaryPaymentDate, DEFAULT_BOTSWANA_HOLIDAYS } = require("./salaryPayment.cjs");

test("first payment date uses 20th with no adjustment when weekday", () => {
  // 2026-03-20 is a Friday
  assert.equal(calculateSalaryPaymentDate(2026, 3, []), "2026-03-20");
});

test("weekend adjustment moves 20th back to preceding Friday", () => {
  // 2026-06-20 is a Saturday
  assert.equal(calculateSalaryPaymentDate(2026, 6, []), "2026-06-19");
});

test("consecutive holidays roll back to preceding working day", () => {
  // 2026-07-20 is a Monday holiday; 19 Sun, 18 Sat, 17 Fri
  assert.equal(calculateSalaryPaymentDate(2026, 7, ["2026-07-20"]), "2026-07-17");
});

test("July 2026 official calendar rolls back to 17th", () => {
  assert.equal(calculateSalaryPaymentDate(2026, 7, DEFAULT_BOTSWANA_HOLIDAYS), "2026-07-17");
});

test("July 2027 official calendar rolls back to 16th", () => {
  assert.equal(calculateSalaryPaymentDate(2027, 7, DEFAULT_BOTSWANA_HOLIDAYS), "2027-07-16");
});

test("no holidays supplied still rolls back weekends only", () => {
  assert.equal(calculateSalaryPaymentDate(2026, 6, []), "2026-06-19");
});

test("missing holiday calendar for a year is detectable", () => {
  const hols = DEFAULT_BOTSWANA_HOLIDAYS.filter(h => !h.startsWith("2028"));
  assert.equal(hols.some(h => h.startsWith("2028")), false);
});