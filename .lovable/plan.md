# Prudential Investment Return bulk upload

## Pre-check
- The Money Market policy-number matching fix must be present (rows matched on displayed `form.policyNumber`) before shared matching is extracted. Check this first.
- The sandbox is on a platform edit branch whose head matches `origin/backup-main` (edbbc1e, which includes the bulk Money Market upload). Before writing any code, confirm we have the latest backup-main again.

## What the administrator sees
- Administration → Investment Managers → a Prudential fund's details → new **Upload Investment Returns** button. It only appears for Prudential funds and authorised Root/Super Admins, and is separate from monthly processing.
- Download an Excel template with three columns: Policy Number, Client Name, Investment Return.
- Pick the valuation date, then upload the file. The preview shows one line per client: previous closing balance, investment return, unit price (full precision), units acquired (2 decimals shown), new closing balance, plus a status and a reason for any rejected row.
- Process the valid rows. Invalid rows are skipped. You get the same progress bar, results summary and downloadable Excel report as the Money Market upload.
- The policy's Portfolio Tracking statement shows an **Investment Return** row. Current units held include the new units.

## Calculation (per client, one transaction)
- Unit price = the recorded valuation for the fund on the selected date at full stored precision. If no price exists for that date, the upload is blocked. It never falls back to another date.
- Market Value = uploaded return (rounded half-up to cents; a value with more than 2 decimals is rejected).
- Units = return ÷ unit price, stored at full precision.
- Closing balance = previous closing balance + return.
- Units held = previous units held + new units.
- No funeral premium, admin fee or market adjustment.
- Only positive returns are accepted. Zero and negative amounts are rejected.

## Validation (reusing the Money Market bulk matcher)
- Match on the displayed `form.policyNumber`. Check the client name (normalised), that the fund is Prudential, that the policy has an approved allocation to this fund, that the stored Policy.status is ACTIVE, that funding is confirmed, and that the initial purchase exists.
- Duplicate policy rows in one file are rejected. A return already recorded for the same policy, fund and date is rejected.
- Rows must not be dated before the latest transaction on that fund.
- The server enforces the 2,000-row limit and 50-row chunks, plus role and policy access, on every request.

## Same-date coexistence and ordering
- Every Prudential writer claims its next sequence through the shared `PolicyFundLedgerHead` in the same transaction. The statement orders by date, then sequence.
- On a shared valuation date, monthly processing must come first and the Investment Return second, as in the client's Excel sheet. A return is accepted on date D even when D's monthly batch already exists. A monthly batch on D is rejected if a return already exists on D.
- Newly acquired return units are included in units held for every later monthly batch, including its market adjustment.

## Safeguards
- One transaction per client: the immutable `PolicyInvestmentReturn` record, the ledger head advance and the per-row audit are committed together.
- The preview input hash (prior transaction, valuation ID/revision, amount) is rechecked at confirmation, so a stale preview is rejected.
- A unique index on policy/fund/date and on policy/fund/sequence.
- New audit actions are added to the real AuditLog enum: `PRUDENTIAL_INVESTMENT_RETURN_RECORDED` and `PRUDENTIAL_INVESTMENT_RETURN_BULK_SUMMARY`. The summary counts only committed rows, and a summary failure never rolls back or misreports saved rows.
- Historical purchases, batches, Money Market writers and calculations stay unchanged. Existing Prudential batches without a ledger head are seeded from their max sequence on first write.

## Technical details
- New `backend/prudentialReturn.cjs`: a pure `computeInvestmentReturn` (Decimal.js), the model, `registerPrudentialReturn` (persist with session).
- New `backend/prudentialReturnBulk.cjs`: reuses `validateBulkRows`/`checkChunk` and the policy matcher from moneyMarketBulk (shared helpers extracted, no behaviour change). Routes: `.../bulk/preview`, `.../bulk/process`.
- `monthlyProcessing.cjs`: the prior-state candidates include returns, and units held include return units. A monthly batch is blocked when a return exists on or after its date. The ledger head is advanced in the batch transaction.
- Frontend: the upload dialog in Fund Details (cloned from the Money Market dialog), the template/report in `xlsx`, and an `investmentStatement.ts` row type `INVESTMENT_RETURN`.
- Tests: the pure calculation (precision, rounding, negative/zero cases), bulk validation (policy number vs ID, name mismatch, non-Prudential fund, no allocation, inactive policy, duplicates, limits), the stale hash, concurrency on the ledger head, same-date ordering (monthly then return accepted, return then monthly rejected), zero/negative rejected, the next monthly batch including return units, the audit enum, summary accuracy, and Money Market/Prudential regression suites unchanged.
