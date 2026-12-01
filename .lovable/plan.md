# Bulk Money Market Monthly Interest Upload

## What exists today (checked)
- `backend/moneyMarketMonthly.cjs` already has the pure calculation (`moneyMarketMonthlyCalculation`), the per-policy computation with all eligibility checks and an input hash (`computeMoneyMarketBatch`), and the atomic save of one batch + audit + ledger-head advance.
- `AuditLog.action` in `backend/server.js` is an enum; `MONEY_MARKET_MONTHLY_RECORDED` is registered, nothing for bulk yet.
- The `xlsx` package is already installed (frontend and backend).
- The latest commit on the working branch is "Fix Money Market monthly audit validation and error logging", on top of Money Market monthly processing. The sandbox branch is named by the platform, not `backup-main`; I will confirm it holds the latest backup-main history before changing anything.

## 1. Where it lives
- An **Upload Monthly Interest** button inside the existing fund management view (fund card/Fund Details) in Administration → Investment Managers, shown only for Money Market funds and only to Root Admins / Super Admins.
- It opens a dialog: asset manager and fund shown read-only from the selected fund; the admin picks the valuation date and uploads the file. No new generic page.

## 2. Template
- **Download template** button produces an `.xlsx` with columns: Policy Number, Client Name, Monthly Interest (fund name and date in the filename only).
- Parsing happens in the browser; only rows (policy number, name, interest text) are sent to the server. The server never trusts browser calculations.

## 3. Validation (server, per row, independent)
Reasons reported in plain words for each row:
- Missing/invalid policy number; duplicate policy number in the file (all copies flagged)
- Policy not found, or not invested in this fund
- Client name mismatch (case/space-insensitive comparison)
- Missing or invalid interest (negative, non-numeric, more than 2 decimals); zero allowed
- Policy not Active; funding not confirmed; no initial unit purchase
- Monthly processing already exists for the date; date not after the latest transaction
- Missing funeral premium, allocation or central admin fee rate; deductions exceed balance
All eligibility/sequence checks reuse `computeMoneyMarketBatch`, so rules match the individual screen exactly.

## 4. Preview
- Summary: total, valid, invalid.
- Table: policy number, client name, previous closing balance, monthly interest, funeral premium, administration fee, resulting closing balance, status/reason.
- Each valid row carries its own input hash.

## 5. Confirm and process
- Checkbox confirmation, then **Process valid records**; invalid rows are skipped.
- Server processes valid rows one by one, each in its own transaction (batch + audit + ledger head), re-running `computeMoneyMarketBatch` and comparing the row's hash. One client's failure does not affect others.
- Outcome per row: Processed, Skipped (invalid at preview, or now duplicate / already processed), Failed (stale preview, conflict, save error) with reason.
- Saved batches are the same `PolicyMoneyMarketBatch` records, so they appear automatically in each client's statement, units held and closing balance.

## 6. Results
- Results summary (processed / skipped / failed) in the dialog.
- **Download results** `.xlsx`: original columns plus Status, Reason, Closing Balance. Failed rows can be corrected and re-uploaded; already processed rows are rejected as duplicates on re-upload, so nothing is posted twice.

## 7. Permissions and safeguards
- Root Admin and Super Admin only (existing funding-manager guard); fund must be Money Market; policy access checks reused.
- Per-row audit stays `MONEY_MARKET_MONTHLY_RECORDED` with an upload reference; add one `MONEY_MARKET_BULK_UPLOAD_PROCESSED` summary action to the AuditLog enum and verify it saves.
- Upload limits enforced on the server (see safeguards); file type checked in the browser.
- No changes to Prudential processing, individual Money Market processing, or historical records.

## Approved safeguards
- **Latest history first:** before any change, compare the sandbox history with backup-main (latest Money Market monthly commits present, no missing commits). If anything is missing, stop and report it instead of building.
- **No timeouts:** the browser sends valid rows to confirm in chunks of 50; each chunk is its own short request, with a progress bar ("Processed 150 of 420"). Preview is also chunked. Each chunk returns per-row outcomes, so a dropped connection loses nothing already saved; re-sending a chunk is safe because saved rows are rejected as duplicates.
- **Truthful summary audit:** the summary audit is written after the last chunk and is built only from outcomes read back from saved batch records for that upload reference, not from browser totals. If the summary audit fails, the committed transactions and their own per-row audits stay valid; the results screen and report say "summary audit not recorded" and an admin can retry writing just the summary.
- **Server-side limits and permissions:** the server enforces Root Admin / Super Admin, Money Market fund type, maximum rows per upload (2,000) and per chunk (50), row field lengths and request size on every preview and confirm request, regardless of what the browser does.

## Technical details
- New `backend/moneyMarketBulk.cjs`: `validateBulkRows(rows)` (pure: shape, duplicates, interest), `previewBulk(deps, fundId, date, rows)` and `confirmBulk(...)`, both calling the existing `computeMoneyMarketBatch` and the existing persist function (export it from `moneyMarketMonthly.cjs` rather than copying).
- Routes: `POST /api/funds/:fundId/money-market-monthly/bulk/preview` and `/bulk/confirm`, registered next to the existing ones.
- Policy lookup by policy number restricted to policies whose saved allocations include the fund ID.
- Frontend: `MoneyMarketBulkUploadDialog.tsx` under `components/admin`, hook `useMoneyMarketBulk.ts`, template/results built with `xlsx`.
- Tests (`moneyMarketBulk.test.cjs`): calculation parity with single processing, matching by number + name, each validation reason, duplicate rows, partial success, re-upload duplicate prevention, concurrent confirm (ledger head), chunk re-send idempotency, server-side limit and role rejection, summary audit reflecting committed rows and summary-audit failure not affecting saved rows, stale hash, per-row rollback when the audit save fails, audit enum registration.
- Record the module rule in AGENTS.md.

## Out of scope
Prudential bulk / Investment Returns, Salary Payments, push or deployment.
