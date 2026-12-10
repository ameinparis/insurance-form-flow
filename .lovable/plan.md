# Fund Switching — targeted plan (checkpoint-salary-approval, staging only)

## What exists today (inspected)
- No switching code anywhere in the backend or frontend.
- The central Fee Configuration (`FeeConfig`, key "global") holds only `administrationFeePct`. There is no configured switch fee yet, so the BWP 180 must be added as a new configured value (not hard-coded).
- Each writer rebuilds a fund's holdings and closing balance on its own from its record types: Prudential monthly (`monthlyProcessing.cjs`: purchase + batches + investment returns), Money Market monthly / interest (`moneyMarketMonthly.cjs`, `interestDeposit.cjs`), salary (`salaryPayment.cjs`) and the bulk modules. A switch therefore has to be added to every one of these readers, or later transactions would ignore it.
- Monthly funeral premium = policy premium × the approved allocation % read from `form.portfolioAllocations` (both funds).
- Every writer requires an initial purchase for the fund, and orders by date + `PolicyFundLedgerHead` sequence.

## Decisions needed before building
1. Switch fee (decided): deducted from the source fund, out of the amount being switched out (net = switch amount − fee).
2. Funeral premium (decided): a switch triggers no funeral premium or administration fee deduction or recalculation. Later monthly processing keeps the approved allocation percentages. When a fund's balance cannot cover its allocated premium, monthly processing blocks that fund with an "Insufficient balance for allocated premium" exception for administrator review (shown on Portfolio Tracking and in the switch review as a warning). No automatic redistribution.
3. Whether a switch can go into a fund the policy does not already hold.

## Proposed build (after answers)
1. Configuration: add `switchFeeAmount` and `freeSwitchesPerYear` (5) to Fee Configuration with the existing Administration edit/audit; switching blocks when the fee is blank.
2. Shared holdings reader: one `fundPosition.cjs` that returns units, balance, last date and next sequence for a policy/fund from all stored record types, including switches. Existing writers switch to it with identical results for existing records (regression tests prove every current figure is unchanged).
3. `fundSwitch.cjs` (pure calculation + preview + confirm), using decimal arithmetic:
   - Source price: Money Market fixed 1.00; Prudential exact-date recorded price (no fallback).
   - Amount or % of source balance; units redeemed = amount ÷ source price (full precision); destination units = net amount ÷ destination price.
   - Annual count = successful switches for the policy in that calendar year (Botswana date); fee 0 for 1–5, configured fee from 6.
   - Guards: Root Admin/Super Admin via existing investment access, Active policy, confirmed funding, initial purchase on the source fund, source ≠ destination, amount > 0 and ≤ balance (fee included), not future-dated, date not before either fund's last transaction, stale preview hash, idempotency key against double submit.
   - One immutable `PolicyFundSwitch` record (source leg, destination leg, fee leg, switch number in year, before/after allocation by value) plus both ledger heads and audit, in one Mongo transaction.
4. Statements: three clearly named rows — "Fund Switch to <fund>" (source), "Switch Fee" (if any), "Fund Switch from <fund>" (destination) — from stored records only.
5. UI: "Switch Funds" button on the Investment Portfolio card (admins, eligible policies only); dedicated route `/clients/:id/policies/:policyId/switch` with client/policy header, source/destination picks with balances and units, amount/% toggle, date picker, free-switch counter, review step with before/after allocation (approved allocation shown separately and unchanged), checkbox confirmation, then a completion summary. Uses the existing design system.
6. Tests: pure calculation, fee counting across years, all guards, regression of existing writers, plus a real replica-set integration test (commands supplied if it cannot run here).

## Not in scope
No automation, no changes to existing staging transactions or approved allocations, no redesign of other screens, no deployment.
