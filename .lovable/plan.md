# Initial Unit Purchases and Salary Management — UAT Readiness Findings and Targeted Fix Plan

Scope: read-only investigation at commit 8cbf84e (checkpoint-salary-approval). No fund switching, no data changes, no deployment. Backend tests could not be run in the sandbox (backend `mongoose` / `decimal.js` not installed), so the findings below come from reading the real schemas and wiring, not mocks.

## Findings

### A. Runtime blockers (will fail against real MongoDB, invisible to mocked tests)

1. **Salary date calculation crashes.** `salaryPayment.cjs` calls `isWeekend()` in `calculateSalaryPaymentDate`, but the function is never defined or imported. Every GET (once a date is computed) and every POST salary payment throws `ReferenceError`, returned as 503 "Salary processing could not be completed safely."
2. **Salary audit action not in the AuditLog enum.** POST writes `AuditLog.create([{ action: 'SALARY_PAYMENT', ... }], { session })`. The real `auditLogSchema.action` enum (server.js ~395) has no `SALARY_PAYMENT`, so validation fails inside the transaction and every salary payment aborts. `entityType`/`entityId` are also not schema fields (silently dropped).
3. **Initial unit purchase audit silently lost.** `unitPurchase.cjs` logs `INITIAL_UNITS_PURCHASED`, which is also missing from the enum. `logAudit` swallows errors, so purchases save but the audit record is never written. Same for legacy `MARKET_PRICE_ADJUSTMENT_RECORDED`.
4. **Initial unit purchase is not transactional.** The PolicyUnitPurchase insert and audit are two independent writes (no session), unlike Money Market writers. It also does not advance `PolicyFundLedgerHead`; Money Market interest/monthly/salary writers rely on that head for sequencing, so the first Money Market write after a purchase must be verified against real data.

### B. Salary display issue (Luba's policy shows BWP 0, no frequency, no schedule)

5. **The GET hides configuration until units are purchased.** The endpoint returns `unavailable` when there is no initial purchase ("Initial investment date unavailable"), and crashes (item 1) once there is one. Configuration and schedule are therefore never shown together, contrary to the rule that only processing and the first recurring date depend on the purchase.
6. **The UI defaults missing values to zero.** `PolicyRecordView` renders `BWP {Number(salaryAmount ?? 0)}` and treats any non-`unavailable` JSON (including the 503 error body) as data — which is exactly "BWP 0, —, —".
7. **Stored salary amount may not be the salary shown in the wizard.** The wizard stores `annuitySelection.livingAnnuityAmount = guaranteed_annuity` from the quote, but the Salary Details step and Review compute the displayed monthly salary separately (uses the stored value only if within BWP 1 of investment × drawdown ÷ 12, otherwise the computed figure). The BWP 4,000 shown in the conversion may therefore not be what is saved. Also `annuitySelection` is only written if a living option was matched; frequency falls back to the quote's `inputs.frequency`. Luba's stored `annuitySelection` must be read from staging to confirm which case applies (step 1 below).
8. **Annual branch** returns a "next scheduled" date without any purchase or fund check and with amount possibly null; and no endpoint ties salary to the Money Market Fund for display (POST does check Money Market via `resolveInterestState`).

### C. Other observations (no change proposed unless you ask)
- Salary balance check and closing balance use `Number` arithmetic rather than decimal — acceptable to cents for UAT but inconsistent with other writers.
- Holiday calendar is hard-coded for 2026–2027 only; later years block with "Holiday calendar not confirmed".

## Targeted plan

1. **Verify data first (read-only, staging):** read Luba's Policy `annuitySelection`, `form` salary fields, linked quote `inputs.frequency` and any PolicyUnitPurchase / ledger-head rows. Confirms the cause for item 7 before changing anything.
2. **Fix salary date:** add a local UTC weekend check (Sat/Sun) so the 20th rolls back to the preceding working day.
3. **Register audit actions:** add `SALARY_PAYMENT` and `INITIAL_UNITS_PURCHASED` (and legacy `MARKET_PRICE_ADJUSTMENT_RECORDED`) to the AuditLog enum; move salary's `entityType`/`entityId` into `metadata`.
4. **Make initial unit purchase atomic:** write PolicyUnitPurchase and its AuditLog in one transaction (audit failure aborts the purchase), keeping all existing validation, stale-preview and duplicate rules unchanged. Confirm with real data whether the ledger head needs seeding on purchase; change only if step 1 shows Money Market sequencing breaks.
5. **Split salary configuration from schedule (GET):** always return the saved amount, frequency and source fund (Money Market) when configured; return `missing` fields explicitly instead of defaults. Only `nextScheduledDate`, overdue periods and processing eligibility depend on the initial Money Market purchase ("Available after initial unit purchase").
6. **UI:** show "Not configured" for a missing amount/frequency, never BWP 0 or an assumed Monthly; show error responses as an error state; label the payment source as the Money Market Fund.
7. **Salary amount source (depends on step 1):** if the saved amount differs from the reviewed salary, persist the exact salary shown on the Review step at submission for new conversions; existing policies are flagged for review, never rewritten automatically.
8. **Real-database integration tests:** run purchase and salary routes against an in-memory MongoDB replica set (real Mongoose schemas, real AuditLog enum, real transactions) covering: purchase + audit atomic, duplicate purchase, salary date on weekend/holiday, salary before purchase (config visible, processing blocked), non-Money-Market fund rejected, insufficient balance, duplicate period, missing configuration not defaulted.
9. Run backend and frontend tests and build; report changed files. No push or deployment.

## Technical details
- Files: `backend/salaryPayment.cjs`, `backend/unitPurchase.cjs`, `backend/server.js` (AuditLog enum only), `frontend/src/components/client/PolicyRecordView.tsx`, possibly `frontend/src/pages/ConvertToPolicy.tsx` (step 7 only), new integration test using `mongodb-memory-server` (dev dependency).
- Untouched: calculations, approvals, funding, allocations, Prudential and Money Market monthly logic, permissions, fund switching.
