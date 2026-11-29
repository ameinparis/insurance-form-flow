# Phase 4A — Money Market: Interest on Deposit

## What the inspection found
- Funds have a saved **type** (`Money Market`, `Prudential`, etc.) and stable IDs. Eligibility must use that type and ownership, never a fund-name match.
- Money Market prices currently use the same variable-price valuation and purchase pathways as other funds; BWP 1.00 is not enforced.
- Policy funding is already one policy-wide record. Existing investment access checks can be reused without changing approval or funding permissions.
- Portfolio Tracking currently offers monthly processing to every purchased fund. Its holdings and latest-balance readers know only purchases, legacy adjustments and monthly batches; adding an interest row alone would not update holdings safely.
- The Initial Units Purchased label currently uses the current-holdings reader. It must display the original purchase units, while Current Units Held includes later movements.
- The audit helper catches errors, and the audit action enum needs an interest entry. Interest confirmation must not silently succeed without its audit entry.

## Proposed implementation
### 0. Verify saved fund classifications before proceeding
- Read the actual development fund records, grouped by asset manager and stable fund ID. **Managed Prudential Fund must be Prudential; Money Market Fund must be Money Market.** Check every matching record across managers independently.
- Report the saved name, manager, ID and type for each match, including missing/ambiguous matches and any incorrect classification. Do not infer classifications from names or silently correct records.
- This is a mandatory implementation gate. No application implementation proceeds until the saved classifications are verified and any mismatch is reported and resolved through an explicitly authorised separate action.
- Screenshot evidence supplied on 29 November 2026 shows two funds under **Vunani Fund Managers**: **Money Market Fund → Money Market (correct)**; **Managed Prudential Fund → Money Market (incorrect; required type: Prudential)**. Stable fund IDs are not visible, and other asset managers are not shown. This verifies the displayed classifications, not a direct database read.
- Implementation remains blocked by the incorrect Managed Prudential classification. Do not automatically edit it or allow it onto the Money Market fixed-price/interest path. Obtain an explicitly authorised correction through the existing fund edit action and verify the saved result before proceeding. No records have been changed.

### 1. Fixed-price Money Market safeguards
- Define a shared, server-side Money Market price rule: **BWP 1.00**, stored as an exact decimal and displayed using the existing six-decimal unit-price format.
- Validate new Money Market valuation recordings/corrections against that rule. Keep the existing exact-date recorded-valuation requirement for initial purchases, but refuse a Money Market purchase preview/confirmation if that recorded price is not 1.00. Do not manufacture valuations.
- Interest itself uses the fixed 1.00 rule recorded on its transaction; it does not need an unrelated-date valuation lookup.
- Never rewrite historical valuations, purchases or transactions. If an existing Money Market purchase/latest transaction uses another price or required saved state is missing/invalid, block interest and identify the record for review rather than converting its holdings or balance. A legitimate money-versus-units gap from earlier non-unitised administration fees is preserved, not treated as an error.
- Leave every non-Money-Market price and purchase calculation unchanged.

### 2. Separate interest preview and confirmation
- Add **Add Interest on Deposit** on the individual policy's Money Market Portfolio Tracking page.
- Show it only to Root Organisation Admins and Super Admins when the policy is **ACTIVE**, policy funding is confirmed, and this fund has a recorded initial purchase. Approved-but-not-Active policies cannot add interest.
- Collect a positive BWP interest amount (up to two decimal places) and transaction date. Reject invalid, zero or negative amounts; no automatic monthly interest calculation.
- Preview: transaction date, interest amount, fixed unit price, added units, units before/after, closing balance before/after.
- Calculate on the server using decimal-safe arithmetic:
  - Added units = interest amount ÷ 1.00.
  - Units after = existing full-precision units + added units.
  - Closing balance after = latest stored closing balance + interest amount, rounded half-up to BWP cents.
- Preserve high-precision units internally; display units to two decimals. Do not derive existing holdings from the monetary balance or use display-rounded units in calculations.
- Confirmation requires a separate checkbox and button. Disable immediately while saving. Recheck eligibility and all inputs on the server; reject a stale preview if another transaction or relevant input changed.

### 3. Immutable persistence, ordering and audit
- Add an isolated `PolicyInterestDeposit` collection rather than modifying initial purchases or monthly batches.
- Store policy/fund IDs, fund identity/type at confirmation, transaction date, decimal amount/price/added units, units before/after, balance before/after, original purchase reference, predecessor transaction, sequence, preview hash, administrator and confirmation timestamp.
- Confirm using one MongoDB transaction for the interest record and existing AuditLog entry, with a new accepted `INTEREST_ON_DEPOSIT_RECORDED` action. Preserve the existing audit helper's behaviour for other workflows; the new path must fail safely if its audit cannot persist.
- Proposed duplicate rule: **one Interest on Deposit per policy/fund/date**, enforced by a unique database index. Also protect policy/fund/sequence so simultaneous confirmations cannot both build on the same prior balance. A rejected duplicate never overwrites a record.
- Require the date to be strictly after the latest stored transaction for that policy fund, matching the current chronological processing rule. No backdating or inserting entries into confirmed history in Phase 4A.
- Initialise and verify the required indexes before accepting confirmations. Check MongoDB transaction support; do not fall back to a partially saved interest/audit operation.
- Keep Money Market on this separate manual-interest path for Phase 4A: stop offering/accepting new three-row monthly batches for Money Market funds, since their deductions and monthly interest are deferred. Preserve all old batches and keep Prudential monthly processing unchanged. Separate collection indexes alone cannot protect an interest-versus-monthly race; this server-side Money Market writer boundary is necessary. Before later Money Market deductions are enabled, both writers must share a concurrency-safe prior-state mechanism.
- Protect fund deletion and type changes once interest history exists, so reclassification cannot bypass the Money Market writer boundary or hide its holdings. Names and unrelated fund administration remain unaffected.

### 4. Statement and holdings integration
- Add a stored-record **Interest on Deposit** statement entry, distinct from the future Monthly Interest entry.
- Show date, positive added units, fixed unit price, positive interest money movement and the stored resulting closing balance in the existing six-column statement.
- Include interest records when resolving the latest transaction and closing balance.
- Calculate current holdings from original purchase units plus each stored unit movement exactly once: existing funeral deductions and new interest additions. Do not add cumulative units-after snapshots to purchase units, which would double-count movements.
- Keep Initial Units Purchased pinned to the original purchase record. No edit, correction, deletion or bulk-upload controls for interest in this phase.
- Advisors remain read-only on policies they already may access; External Organisation users gain no new policy access. Every write checks the database role/organisation and policy/fund ownership independently of the UI.

## Likely files
- New `backend/interestDeposit.cjs` and focused tests.
- `backend/server.js`: module registration, interest audit action and narrow fund-type history guard.
- `backend/fundValuations.cjs`, `backend/purchasePreview.cjs`: Money Market fixed-price validation and retention safeguards.
- `backend/monthlyProcessing.cjs`: Money Market-only routing guard; no Prudential formula changes.
- New interest hook/action section; `PortfolioTracking.tsx`, `InvestmentStatementSection.tsx`, `investmentStatement.ts` and tests for stored-record integration.
- `AGENTS.md` and roadmap for implementation boundaries.

## Verification and exit checks
- Concrete tests for the fixed 1.00 price, amount ÷ price, full-precision holdings, cent-safe balance addition, sequential interest entries and no double deductions.
- Tests for ACTIVE versus APPROVED, funding/purchase prerequisites, trusted fund type/ownership, allowed and denied roles, duplicate date/sequence protection, concurrent confirmations, stale previews and atomic audit failure.
- Preserve and regression-test saved purchases, historical statements and Managed Prudential monthly calculations.
- Browser-check authorised preview → checkbox confirmation → refresh → persisted statement/holdings; verify read-only roles, multiple policy funds, mobile layout and no automatic purchases.
- Verify real staging MongoDB Decimal128 roundtrip, indexes, transaction support, concurrent writes and durable audit/readback. Report any live checks unavailable because no development session/database access is supplied.

## Scope boundaries
Work only on `backup-main`, staging only; no push or deployment. No changes to approval, funding records, approved allocations, Prudential formulas, historical transactions or policy activation. Monthly Interest, bulk Excel uploads, other deductions and interest corrections remain separate later phases. Await approval before application implementation.