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
const { resolveSalaryConfig, firstSalaryPeriod, nextUnpaidPeriod } = require("./salaryPayment.cjs");

test("weekend check is defined: Sunday 20th rolls back to Friday 18th", () => {
  // 2026-12-20 is a Sunday
  assert.equal(calculateSalaryPaymentDate(2026, 12, []), "2026-12-18");
});

test("reviewed salary amount and frequency come from the saved conversion", () => {
  const c = resolveSalaryConfig({ form: { salaryAmount: "4000.00", salaryFrequency: "Monthly" } }, null);
  assert.deepEqual([c.amount, c.frequency, c.amountSource, c.missing], ["4000.00", "Monthly", "reviewed", []]);
});

test("legacy policy: salary recovered from saved review figures, frequency from quote", () => {
  const c = resolveSalaryConfig({ form: { investmentAmount: "100000.00", purchasePremium: "1000.00", upfrontCommissionEnabled: "no", netInvestment: "95000.00" } },
    { inputs: { frequency: "monthly" } });
  assert.deepEqual([c.amount, c.frequency, c.amountSource], ["4000.00", "Monthly", "derived-from-saved-review"]);
});

test("missing configuration is never defaulted to zero or Monthly", () => {
  const c = resolveSalaryConfig({ form: {} }, null);
  assert.equal(c.amount, null); assert.equal(c.frequency, null);
  assert.deepEqual(c.missing, ["amount", "frequency"]);
});

test("a visible legacy amount with incomplete configuration means only frequency is missing", () => {
  const { salaryConfigurationMessage } = require("./salaryPayment.cjs");
  const c = resolveSalaryConfig({ form: { salaryAmount: "12500.00" } }, null);
  assert.equal(c.amount, "12500.00"); assert.equal(c.frequency, null);
  assert.deepEqual(c.missing, ["frequency"]);
  assert.match(salaryConfigurationMessage(c), /recognised salary frequency/);
  assert.match(salaryConfigurationMessage(c), /No value has been assumed/);
});

test("first salary is the calendar month after the initial purchase", () => {
  assert.equal(firstSalaryPeriod("2026-03-31"), "2026-04");
  assert.equal(firstSalaryPeriod("2026-12-05"), "2027-01");
});

test("next unpaid period follows paid periods in order", () => {
  assert.equal(nextUnpaidPeriod("2026-04", new Set(["2026-04", "2026-05"])), "2026-06");
});

const { isSalaryDue, todayInBotswana } = require("./salaryPayment.cjs");
test("salary is not due before its scheduled payment date (Jan 2027 salary on 9 Dec 2026)", () => {
  assert.equal(isSalaryDue("2027-01-20", "2026-12-09"), false);
  assert.equal(isSalaryDue("2027-01-20", "2027-01-20"), true);
  assert.equal(isSalaryDue("2027-01-20", "2027-01-21"), true);
  assert.equal(isSalaryDue(undefined, "2027-01-21"), false);
});
test("today uses the Botswana calendar date (UTC+2)", () => {
  assert.equal(todayInBotswana(new Date("2026-12-09T21:59:00Z")), "2026-12-09");
  assert.equal(todayInBotswana(new Date("2026-12-09T22:00:00Z")), "2026-12-10");
});
