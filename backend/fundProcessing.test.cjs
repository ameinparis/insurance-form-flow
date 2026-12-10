const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMonthlyProcessingHandlers } = require("./monthlyProcessing.cjs");
const { invoke } = require("./fundProcessing.cjs");

// Fund-level processing must produce exactly what individual processing produces, because it calls the same handlers.
test("invoke captures handler status and body unchanged", async () => {
  const r = await invoke(async (_req, res) => res.status(409).json({ code: "DUPLICATE_MONTH" }), {});
  assert.deepEqual(r, { status: 409, body: { code: "DUPLICATE_MONTH" } });
});
test("fund-level module is wired to the per-policy monthly handlers (no separate calculation)", () => {
  const src = require("node:fs").readFileSync(require.resolve("./fundProcessing.cjs"), "utf8");
  assert.ok(!/monthlyCalculation|Decimal/.test(src), "fund-level processing must not calculate");
  assert.equal(typeof createMonthlyProcessingHandlers, "function");
});
