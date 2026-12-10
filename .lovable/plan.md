# Operational Automation – Investigation and Phased Plan

Branch: checkpoint-salary-approval (staging only, no production). The sandbox is currently checked out on a platform edit branch; work will be applied to checkpoint-salary-approval.

## 1. What already exists

| Area | Current state |
|---|---|
| Money Market price | Fixed BWP 1.00 already enforced for interest, monthly batches, salary and switches. The initial Money Market purchase still requires a recorded valuation on the exact date. |
| Prudential prices | Exact-date valuations with Decimal128 and revision history; recorded per fund in Investment Managers. |
| Prudential processing | Monthly batch (market adjustment, funeral premium, admin fee) and Investment Returns run per policy; Returns also has a bulk upload. |
| Money Market processing | Interest, monthly batch and bulk monthly-interest upload (2,000 rows, 50-row chunks, preview, stale-hash checks, one transaction per client). |
| Bulk matching | Shared by policy number (bulkShared.cjs). A downloadable template exists only for Money Market. |
| Salary | Monthly-only, from Money Market, 20th or preceding working day, starts the month after the initial MM purchase, blocks future dates. Manual per policy. Annual disabled. |
| Statements | Built only from stored records, including switches and salary. |
| Scheduling | No scheduler exists; server.js only runs an in-memory quote job loop. |
| Holidays | Botswana public holidays are hard-coded for 2026–2027 only. |

## 2. Gaps to build

1. Initial Money Market purchase without a manual price.
2. Fund-level processing from Investment Managers (eligibility, select/exclude, reasons, later processing).
3. Prudential Returns template and consistent results/downloads for both uploads.
4. Central salary run, overview, recovery and opt-in automation.
5. Holiday calendar maintained by administrators.
6. Bank payment confirmation, kept separate from the ledger deduction.

## 3. Phased plan

### Phase 1 – Automatic Money Market pricing
- Initial MM purchase previews use the fixed BWP 1.00 directly; date validation, funding checks and audit stay the same.
- Existing MM valuations remain readable; new MM price entries are blocked or shown as not needed.
- Tests: units equal amount; Prudential still requires an exact-date price.

### Phase 2 – Centralised fund-level processing
- New "Process" view per fund in Investment Managers: choose the date and type (initial purchase, monthly processing, market valuation), then preview.
- Eligibility is computed on the server from stored records only: Active policy, confirmed funding, holding in the fund (purchase or switch-in), no record on or after the date, not premature.
- Searchable table with Select All Eligible, individual exclusions with a required reason, and ineligible rows shown with their reason.
- Exclusions are saved (append-only) and appear as "pending" for later processing.
- Confirmation calls the existing per-policy writers, one transaction per policy, with per-row results. No new calculations.

### Phase 3 – Excel upload enhancements
- Add a Prudential Returns template; align matching, validation, preview, confirmation and results download for both uploads.
- Client-specific amounts stay per row; individual manual entry stays.
- Re-check that fees and premiums are applied once only through the existing batch rules.

### Phase 4 – Recurring salary processing
- Central Salary overview: due, successful, pending, failed and exception (low balance, missing configuration, annual).
- "Run due salaries" uses the existing salary writer; the unique period index prevents duplicates, and missed months are processed oldest first.
- Bank payment confirmation is a separate append-only record (paid, reference, date, by whom) and does not touch the ledger.
- Administrator-maintained holiday calendar; a run is blocked when the year has no calendar.
- Scheduled automation is off by default and enabled per environment only by an authorised administrator, with an audit record.

### Phase 5 – Staging scheduling and safeguards
- Recommended: Heroku Scheduler running a one-off daily job that calls the same run code, with a database lock document so only one run executes. No in-process timers, because dynos restart and scale.
- Every run writes a run record with counts and failures, and is idempotent on retry.
- Full regression run, including replica-set integration tests for switching, statements and sequencing.

## 4. Remaining risks and questions for the client
- Prudential monthly processing: should a central run apply only when the policy's own price date exists, and on which day of the month?
- Salary when the balance is insufficient: skip and flag, or partial payment? (Plan assumes skip and flag.)
- Bank payment confirmation: who confirms it, and is a bank reference mandatory?
- Holiday calendar beyond 2027, and who maintains it.
- Product eligibility rules for funds remain undefined.
- Luba's early January salary still needs an audited reversal (not part of this work).
- Heroku Scheduler add-on must be available in staging; MongoDB must stay a replica set for transactions.
- One pre-existing failing test (regression_safeguards) should be fixed or retired.

## Technical details
- New modules: backend/fundProcessing.cjs (eligibility + orchestration only), backend/salaryRun.cjs (run, lock, run records), PolicyProcessingExclusion, SalaryBankConfirmation, HolidayCalendar, AutomationSetting, ProcessingRun collections.
- All writes reuse unitPurchase, monthlyProcessing, moneyMarketMonthly, prudentialReturn and salaryPayment and advance PolicyFundLedgerHead as today.
- Scheduler entry: `node backend/jobs/runSalaries.cjs`, refuses to write unless AutomationSetting is enabled.

## 5. Approved clarifications (folded into the phases)
- Phase 1: initial Money Market purchase eligibility = confirmed funding + approved allocation + no previous opening investment; no existing holding required. Always BWP 1.00.
- Phase 2 (Prudential): one fund-level price entry; preview eligible policies with Select All and exclusions; month-end confirmation creates Market Price Adjustment, Allocated Funeral Cover Premium and Administration Fee (0.0833%) via the existing monthly writer. Interim prices used for initial purchases or switches never trigger monthly fees.
- Phase 3 (Money Market): fund-level Excel upload of client-specific Monthly Interest; preview and confirm Interest, Funeral Premium and Administration Fee (0.0833%) together using the existing methodology.
- Prudential Investment Returns remain a separate upload and never trigger monthly fees.
- Phase 4 (Salary): insufficient balance is skipped and flagged, no partial payments; automation stays off until tested and enabled.
- New safeguard: at most one funeral premium and one administration fee per policy, fund and accounting month, regardless of transaction date or method (database-enforced accounting-month key, checked against existing history without altering it).
- Investigate and fix the failing regression_safeguards test rather than removing it.
- Deferred until client feedback: comprehensive Document Management, downloadable statements, Claims Management, further redesign. These go to roadmap.md.
- Phase 5 ends with full regression and replica-set integration tests, then staging deployment for UAT. No production.
