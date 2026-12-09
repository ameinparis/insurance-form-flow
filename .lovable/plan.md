# Staging UAT fixes: performance, statement, monthly checks, salary date, loading states

Note: the sandbox is on a platform edit branch; `checkpoint-salary-approval` is at 11ba5c5. Implementation starts by switching to it and confirming parity with origin.

## Findings (read-only, confirmed in code)

1. **404 on /investment-returns** — `registerPrudentialReturn` (backend/prudentialReturn.cjs) is never called in server.js; only the bulk upload is registered. Every Portfolio Tracking load hits a missing route. The frontend hook swallows the error (no retry loop), so the 404 is a symptom, not the whole slowness. Slowness: Portfolio Tracking fires ~8 independent requests (client, policies, funding, purchases, adjustments, batches, deposits, MM batches, returns, salary), and the salary GET runs the history query twice and a quote lookup each time.
2. **Salary missing from statement** — PortfolioTracking passes salary history to `currentUnitsHeld` (so 171,200 is right) but not to `InvestmentStatementSection`, which calls `buildStatement` without the `salaries` argument. The data is persisted; only the display path drops it.
3. **Monthly processing** — matches agreed rules: Money Market Monthly Interest, Funeral Premium and Admin Fee are three separate rows; premium = policy premium × fund allocation % (20 × 30% = 6 MM; Prudential uses its own 70% = 14); fee = CB1 × central rate, CB1 being after interest/market adjustment and before premium; unique date/sequence indexes plus input hash block duplicates. Will add explicit regression tests for Luba's split.
4. **Salary date validation** — POST only checks the period is the next unpaid one; it never checks the scheduled payment date has arrived, so January 2027 (due 20 Jan) was accepted on 9 Dec 2026.
5. **Flashing states** — `useUnitPurchases` (and interest/salary hooks) start with empty data and no loading flag, so the page renders "not purchased" / unfunded before data arrives.

## Plan

1. Register `registerPrudentialReturn` in server.js with existing deps; reuse the single salary history query; add a regression test that the GET route exists.
2. Pass salary history into `InvestmentStatementSection` → `buildStatement`; test chronological order and that the last running balance equals the displayed closing balance (175,200 → 171,200).
3. Add tests only for monthly rules (Luba split, fee base, duplicate rejection); no calculation changes.
4. Salary POST: reject when scheduled payment date > today (Africa/Gaborone date), code `NOT_YET_DUE`; frontend disables the button with "Next payment due <date>". Test included.
5. Add `loading` to purchases/interest/salary/returns hooks; Portfolio Tracking shows one skeleton until funding and purchase status are known.

6. Real bottlenecks: measure each Portfolio Tracking/Policy Details request against staging timings; remove duplicate fetches (client + policies loaded per card), collapse the salary GET's double history query, add indexes only where a query is unindexed (policyId/fundId on salary and returns), and cache fund lookups per request. Report before/after timings.
7. Statement reconciliation: every persisted movement (purchase, adjustments, monthly batches, interest, returns, salaries) in chronological order with sequence tie-break; test that the final running balance equals the fund's closing balance.
8. Salary date validation on frontend and backend (step 4).
9. Tests: full backend + frontend suites and the real-database integration tests (mongodb-memory-server replica set); commands provided if any cannot run here.
10. roadmap.md (future, not implemented): automatic recurring salary deductions with separate bank payment reconciliation; automatic Money Market pricing at BWP 1.00; centralised unit price processing with eligible policy selection and exclusions; fund-level Excel uploads for client-specific monthly interest and investment returns; individual policy processing retained for exceptions; downloadable client investment statements.

## Staging test transaction (no record changed now)
Leave the January 2027 record untouched. Investigate whether its ledger-head sequence/date (20 Jan 2027) blocks December month-end processing through the out-of-order guard, and report the result. Options for your choice later: (a) keep it, since it will become valid on 20 Jan 2027 — later monthly processing will already reflect it; or (b) add an audited reversal record (reason required, history preserved), never a delete. Recommendation: (a) for staging only, since a reversal workflow does not exist yet.

## Out of scope
Automation, fund switching, redesign, changes to calculations or existing records.
