const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runSalaries, classify } = require("./salaryRun.cjs");
const err = (code, status = 409) => Object.assign(new Error(code), { code, status });

test("missed months are recovered oldest first, then stop when nothing is due", async () => {
  const paid = new Set(); const due = ["2026-02", "2026-03"];
  const actor = { id: "a", name: "A", nextPeriodFor: async () => due.find((p) => !paid.has(p)) || null };
  const r = await runSalaries({ policies: [{ id: "p1" }], actor, paySalaryPeriod: async (_p, _a, period) => { paid.add(period); return { _id: period, amount: "100.00" }; } });
  assert.deepEqual(r.results.map((x) => x.period), ["2026-02", "2026-03"]); assert.equal(r.counts.paid, 2);
});
test("insufficient balance is skipped and flagged with no payment; later periods are not attempted", async () => {
  let calls = 0;
  const actor = { nextPeriodFor: async () => "2026-02" };
  const r = await runSalaries({ policies: [{ id: "p1" }], actor, paySalaryPeriod: async () => { calls++; throw err("INSUFFICIENT_BALANCE"); } });
  assert.equal(calls, 1); assert.equal(r.results[0].outcome, "skipped"); assert.equal(r.results[0].flag, "insufficient-balance"); assert.equal(r.counts.paid, 0);
});
test("a period recorded by a concurrent run is not paid twice", async () => {
  const done = new Set();
  const actor = { nextPeriodFor: async () => (done.has("2026-02") ? null : "2026-02") };
  const r = await runSalaries({ policies: [{ id: "p1" }], actor, paySalaryPeriod: async () => { done.add("2026-02"); throw Object.assign(new Error("dup"), { code: 11000 }); } });
  assert.equal(r.counts.paid, 0); assert.equal(r.results[0].outcome, "already-recorded");
});
test("one policy failing does not stop others; unexpected errors save nothing and are reported", async () => {
  const actor = { nextPeriodFor: async (p) => (p.done ? null : "2026-02") };
  const r = await runSalaries({ policies: [{ id: "bad" }, { id: "ok" }], actor, paySalaryPeriod: async (p) => { if (p.id === "bad") throw new Error("boom"); p.done = true; return { _id: "x", amount: "1.00" }; } });
  assert.deepEqual(r.results.map((x) => x.outcome), ["failed", "paid"]);
});
test("annual and not-configured policies are flagged, never paid", () => {
  assert.equal(classify(err("ANNUAL_PENDING")).outcome, "skipped");
  assert.equal(classify(err("NOT_YET_DUE")).outcome, "not-due");
});
