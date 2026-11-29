# Policy-level funding confirmation

## Inspection findings
- Funding is already policy-level: `PolicyFunding` has a unique `policyId`, with confirmation identity, timestamp, revision and append-only history. No fund ID is stored.
- The confirmation button currently lives in the **Client Policy Record → Investment Funding** card. Individual Portfolio Tracking pages already read the same policy funding status and have no funding confirmation button.
- The Admin review/approval screen is `PolicyDraftPreview`. Approval updates the existing Policy record in place and attaches its client ID; the policy ID remains unchanged. Funding can therefore reuse that ID without copying records.
- Funding endpoints already accept only authorised, accessible **Approved or Active** client policies. Root Organisation Admins and Super Admins may confirm; Advisors cannot. External Organisation access must not be widened.
- Unit purchases remain policy-and-fund specific and already require confirmed policy funding.

## Smallest proposed changes
### 1. Move the confirmation action
- Add a distinct **Investment Funding** section to the Admin policy review/approval screen, using the existing funding card and API.
- Keep **Approve Conversion** and **Confirm Funds Received** independent. Pending, draft and returned policies cannot confirm funding.
- After a successful approval response, load funding status for the saved policy ID. Also support reopening an already Approved or Active policy.
- Show the existing saved gross/net amounts and gross-mapping warning unchanged. Reuse the checkbox, immediate disabled/loading state, errors, confirmation identity and timestamp.
- Only show confirmation when the server authorises it. Do not tie funding permission to the assigned reviewer or policy self-approval restriction: those remain approval-only rules.

### 2. Keep client and fund views read-only for funding
- Give the shared funding card an explicit presentation mode: read-only by default; confirmation enabled only on the Admin review screen, subject to server permission.
- Keep the Client Policy Record funding section, but remove its checkbox and confirmation button for every role.
- Keep each fund's funding status sourced directly from the same policy funding endpoint. Do not create fund funding records or copy status into allocations.
- Ensure revisiting the policy/fund views reads the confirmed status from the server, and status does not linger from another policy or a failed request.
- Leave per-fund initial purchase previews, confirmations, monthly processing and statements unchanged. Confirming funding never calls a purchase or activation action.

### 3. Preserve storage and permissions
- Reuse `PolicyFunding`, its existing unique index, funding endpoints and audit mechanism unchanged; no migration or historical rewrite is required.
- Preserve all existing funding confirmations and history. Previously confirmed policies show their original confirmation immediately and cannot be confirmed again.
- Keep backend funding guards, policy access, approval assignment rules and organisation boundaries unchanged. No `server.js` or model change is expected.

## Verification after approval
- Add focused tests for Approved and Active funding eligibility, blocked pending/draft/returned policies, existing-record preservation, duplicate confirmation rejection, and policy-wide funding shared by multiple funds.
- Run funding/access and initial-purchase regressions: Root Admin/Super Admin allowed; Advisors/External Admins denied writes; policy approval does not create funding; funding confirmation does not create purchases or change policies/allocations.
- Browser-check the real sequence: approve policy → independently confirm funding → refresh/reopen review → see original confirmer/time → open each allocated fund → see the same funding status while purchase status stays independent.
- Verify no confirmation control remains on Client Policy Record or fund tracking pages, including mobile views.
- Use a real authorised development account and staging data where available; report any unavailable live verification separately from sample checks. Confirm development MongoDB retains the existing record, unique-policy protection and audit entry.

## Likely files
- `frontend/src/pages/PolicyDraftPreview.tsx`
- `frontend/src/components/client/InvestmentFundingCard.tsx`
- `frontend/src/components/client/PolicyRecordView.tsx`
- `frontend/src/hooks/usePolicyFunding.ts` (safe conditional loading/reset on policy changes)
- Focused tests, `AGENTS.md` and roadmap documentation as needed.
- `PortfolioTracking.tsx` only if a read-only status-refresh adjustment is necessary; no purchase or monthly calculation changes.

## Boundaries
Work only on `backup-main`, for staging. No push or deployment. No changes to approvals, submitted amounts, allocations, unit holdings, prices, confirmed transactions or historical funding records. Stop after implementing and verifying this approved scope.