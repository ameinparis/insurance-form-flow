# Policy approval preview parity

## UAT — Staging fixes (Dec 2026)
- Staging check of the UAT fixes (salary in statement, no investment-returns 404, faster Portfolio Tracking, salary due-date block).
- Decide reconciliation of Luba's early January 2027 salary (it blocks December month-end processing); recommended: audited salary reversal record.

## Operational automation (before client UAT)
- [x] Verified newly converted policies persist the reviewed salary amount and frequency; legacy POL-2026-422516 remains an exception with no fallback or record modification.
- [x] Local UAT corrections: full client names and name search, single BWP price label, Last run processed, statement-consistent funeral units, and Botswana-date confirmation guards for individual/central/bulk monthly processing.
- [x] Verified fixed-price Money Market purchase confirmation without a valuation, Excel upload regressions and central exclusion persistence; all backend and frontend automated tests pass, including replica-set integration.
- [x] Money Market initial purchases always use BWP 1.00; no manual price needed.
- [x] Fund-level Prudential month-end processing (preview, select all eligible, exclusions with reasons) through the existing per-policy writer.
- [x] One funeral premium and administration fee per policy, fund and accounting month, whatever the date or method.
- [x] Central salary run: missed months oldest first, insufficient balance skipped and flagged, idempotent; bank payment confirmation kept separate; scheduled processing off by default.
- [x] Investigated regression_safeguards test: it fails only when backend packages are not installed; passes otherwise.
- [x] Money Market monthly interest and Prudential returns uploads already have templates, preview, confirmation and results downloads.
- [ ] Staging: add Heroku Scheduler daily job `node backend/jobs/runSalaries.cjs` with APP_URL and SALARY_RUN_TOKEN set — waits on staging access.
- [ ] Staging browser check of month-end processing and salary overview with real policies — waits on staging deploy.
- [ ] Botswana public holiday calendar beyond 2027 — waits on confirmed dates.
- [ ] Bank payment confirmation: confirm who records it and whether a bank reference is mandatory — waits on client.

### Deferred until client feedback
- Downloadable client investment statements.
- Claims Management.
- Further redesign.
- Document Management (expands the policy Documents section): one secure store and viewer for policy documents, fund switching instructions, investment statements, banking documents and other supporting documents, with categories, upload history, access control and audit. Fund switching forms already use the separate supporting-documents store as its first category.

## UAT — Initial unit purchases and salary management
- [x] Fixed salary runtime blockers (missing weekend check, wrong policy route parameter, unregistered audit actions, missing models).
- [x] Initial unit purchase and its audit now commit together.
- [x] Salary configuration shown before purchase from the reviewed amount; schedule/processing after the initial Money Market purchase; Money Market only; monthly only.
- [x] Salary payments flow into statement, units held, closing balance and later Money Market processing; real-database tests pass.
- [ ] Staging check of Luba's policy: confirm the displayed salary matches the approved conversion (legacy amount is recovered from saved review figures and flagged).
- [ ] Annual salary processing — waits on business rules.
- [x] Fund switching implemented (both legs + fee + yearly counter + signed form + audit in one transaction); unit and real replica-set tests pass.
- [ ] Staging check of fund switching on an Active policy (set the Switch Fee in Fee Configuration first; the server needs it saved once).
- [ ] Client to confirm product-specific fund eligibility for switches (currently any Active Prudential or Money Market fund).
- [ ] Salary schedule for a Money Market fund opened only by a switch (no initial purchase) — waits on business rules.

## Phase 4B — Money Market monthly processing
- [x] Confirmed latest backup-main (45f804c, admin fee unit deductions) before implementing.
- [x] Pure reusable calculation, atomic batch + audit, central Fee Configuration rate, zero interest/explicit zero premium, shared sequence guard with interest; Prudential path untouched.
- [x] 153 automated tests passed.
- [ ] Real staging run on an Active Money Market policy (persistence, indexes, transactions). Blocker: no authenticated staging access.

## Phase 4A — Active status discrepancy
- [x] Trace client badge, policy API, investment access and interest preview/confirmation checks; client ACTIVE and policy APPROVED are separate lifecycle values.
- [x] Identify policy status explicitly on the policy record and portfolio tracking, including the server-checked status; retain the strict stored Policy.status ACTIVE requirement and all existing permissions/calculations.
- [x] 145 regression tests passed; isolated browser verified an Active client cannot enable interest for an Approved policy, while a stored Active policy enables the existing control; preview compilation passed.
- [ ] Read back POL-2026-422516 on staging. Blocker: the existing app's authenticated session is unavailable; no policy status may be changed or inferred from client status.

## Phase 4A — Money Market Interest on Deposit
- [x] Inspect fund types, fixed-price gaps, policy funding, purchases, monthly state and statement readers.
- [x] Inspect supplied screenshot and report classifications under Vunani Fund Managers: Money Market Fund → Money Market (correct); Managed Prudential Fund → Money Market (incorrect, must be Prudential). No records changed; fund IDs and other managers are not visible.
- [x] User confirmed Managed Prudential Fund corrected to Prudential and verified on staging; no records changed by this implementation.
- [x] Phase 4A implementation authorised on 29 November 2026.
- [x] Implement isolated Money Market interest preview/confirmation, Decimal128 interest plus atomic audit persistence, fixed-price safeguards, trusted policy/fund access, unique date/sequence protection and stored-record statement/holdings readers; original purchases/history unchanged.
- [x] Verify automated regressions and isolated desktop/mobile browser flow: 122 backend and 39 frontend tests passed, including audit rollback, Decimal128 roundtrip, concurrent confirmations, precise holdings, stale previews and Prudential regressions; preview compilation passed.
- [ ] Verify real staging persistence, indexes, MongoDB transaction support, audit history and Active-policy readback. Blocker: no real development sign-in/database access available; browser used isolated API fixtures. Confirmation fails safely rather than saving without an audit on databases that cannot run transactions.

## Policy-level funding confirmation relocation
- [x] Inspect current policy funding storage, approval screen, fund tracking and permission boundaries.
- [x] Plan approved; moved confirmation to the issued policy review screen and made Client Policy Record funding read-only.
- [x] Preserve policy-wide status and separate fund purchases; 67 backend and 31 frontend regression tests pass, plus isolated sample browser checks for approval → confirmation → refresh, Active policies, both funds and mobile display.
- [ ] Verify real staging policy funding confirmation, historical record readback and MongoDB audit/unique-index preservation. Blocker: the app's own authenticated development session/database access is unavailable; browser checks used isolated API fixtures, not live records.

## Fund Details and Unit Price History

- [x] Implement fund-scoped valuation storage with six-decimal precision, unique valuation dates and append-only correction revisions.
- [x] Add simple Fund Details profile, latest valuation, history/chart and administrator recording/correction actions.
- [x] Prevent permanent deletion of funds/managers with valuation history or policy relationships; use Active/Inactive.
- [x] Test permissions, precision, history integrity and sample UI flows; document development MongoDB verification requirements.
- [ ] Verify live development MongoDB Decimal128 roundtrip, unique index/concurrent writes, persisted correction history and deletion guards. Blocker: no live development database/session access available in this workspace.

- [x] Sweep portfolio selection, draft resume, review entry points, client policy display and policy storage operations; 12 tests and sample browser flows pass. No settled records were written.
- [x] Restore investment portfolio visibility for saved policies without a complete review snapshot; nine regression checks and sample advisor submission/reviewer readback pass, including absent and empty portfolio snapshots. Live policy readback remains unverified because authenticated API access is unavailable.
- [x] Share final-review display data between the wizard and approval preview.
- [x] Preserve submitted figures, selected funds and document details in the existing saved form.
- [x] Check all nine steps and submission/readback parity with sample API responses; frontend and regression tests pass. Hosted authenticated readback remains unverified because no managed session is available.

## Portfolio flow audit

- Wizard selection: fixed manager name loss for manager-specific fund responses.
- Draft reopen (Conversions and preview Edit/Resubmit): fixed investment input restoring the already-deducted net value; original gross input now takes precedence without changing formulas.
- Step 9, queued autosave, final save before submit and approval preview: read code and ran sample submission/readback; saved snapshots and allocations remain intact.
- Conversions tabs, notification View Policy and Dashboard Recent Activity: read navigation code; all open the same policy review screen. Notification approval/return actions preserve the policy form.
- Client details and explicit client policy page: removed current-catalogue lookups; browser-tested saved portfolio readback and no mutation of the sample settled record.
- Policy create/edit/submit/readback/pipeline/reassign/approve/return/client-policy handlers: read code; the Mixed form is stored/returned unchanged, status actions do not recalculate allocations. Unused top-level fundAllocations is not accepted, but authoritative allocations and snapshots are stored inside form.
- Background calculation job context and socket/notification hooks: read code; no fund allocation calculation or storage. No matching portfolio path found in email sources.
- Live authenticated policy and database readback remain unverified; checks used sample responses. Permissions, settings, financial formulas and settled records were not modified.

# Investment Managers interface

- [x] Build asset manager profile cards and create/edit forms.
- [x] Build manager-specific fund lists and create/edit forms with risk classification.
- [x] Verify interface flows with sample data, light/dark layouts and frontend checks.

Scope: frontend only; no persistent storage, APIs, investment calculations or changes to other administration tabs or the policy wizard. Editing workspace starts at the same revision as backup-main; no commit, push or deployment.
## Interactive Policy Record & Investment Funding
- [x] Stage 1: clickable policy sections and per-fund details
- [x] Stage 2: Root Organisation funding permissions
- [x] Stage 2 revision: separate policy-scoped investment viewing/request permissions and administrator transaction authority; regression-test existing access without adding controls or workflows. Live development account checks remain unavailable; later-stage routes must wire the prepared guards before use.
- [x] Stage 3 (simplified): one-time Funds Received confirmation + Investment Funding card
- [x] Stage 3: trace investmentAmount as gross; flag when saved deductions don't reconcile
- [x] Stage 3: funding record extensible (status/revision/history) for a future reversal, which hasn't been built
- [ ] Verify against development MongoDB: PolicyFunding unique index, concurrent duplicate confirm returns 409, FUNDS_CONFIRMED audit entries persist (blocker: no live dev database/session access)
- [ ] Review: annuity quotes with separate living + life purchase amounts — confirm which one is the gross payable (blocker: business confirmation)
- [ ] Stage 4: Investment Funding section
- [ ] Stage 5: Tests and verification

## Prudential activation and valuation — proposed, not implemented
- [x] Inspect existing valuations, approved allocations, funding, permissions and policy fund panel; existing 58 regression tests pass.
- [x] Phase 1 Excel inspection: uploaded XLSB confirms D17 = 3.0798 and C17 = E17/D17; decimal preview reproduces 442,642.38 displayed units. All 74 regression/reference tests pass; no live purchase writes.
- [x] Unit precision decision: retain high-precision actual holdings for storage/calculations; two decimals are display-only, never issued-unit rounding.
- [ ] Phase 1 exit gate: verify real approved inputs/funding/recorded valuation in development MongoDB. Blocker: live development database verification; retain high-precision holdings in the later purchase implementation.
- [ ] Deferred by user: monthly fees, deductions and performance. Excel remains a calculation-understanding reference, not authority for inconsistent entries. Blocker: verified calculation rules; no verified Prudential statement is currently available. Focus on initial purchase validation, without treating monthly reconciliation as its prerequisite.
- [ ] Phase 2: explicit, permission-checked initial Prudential purchase and immutable holdings. Blocker: Phase 1 validation and approval.
- [ ] Phase 3: policy-specific valuation history and chart. Blocker: verified purchase flow and approval.
- [x] Phase 3B: Portfolio Tracking page + Market Price Adjustment (blank units on adjustment rows).
- [ ] Phase 3B staging check: real Active policy, confirm an adjustment, refresh. Blocker: user review on staging.
- [ ] Phase 4: Excel-validated monthly performance. Blocker: confirmed monthly methodology and approval.

## Initial Unit Purchase Preview (read-only)
- [x] Backend preview endpoint (exact-date price, confirmed funding, Root Admin/Super Admin, no writes) + tests
- [x] "Purchase Preview — Not Yet Activated" in fund panel
- [ ] Joint test against development data (blocker: needs user session + dev DB)
- [x] Confirm initial unit purchase + initial closing balance (Phase 2)
- [ ] Verify Phase 2 on staging with the Active test policy (unique index, Decimal128, real confirmation)

## Phase 3C — Monthly Portfolio Processing
- [x] Atomic monthly batch (market adjustment, funeral premium, admin fee) with cent rounding per step
- [x] Fund-level monthly administration fee % with audit trail
- [x] Statement expands batches; Fund Summary shows final balance
- [ ] Staging check: set fund fee %, preview and confirm first batch on the Active test policy (waiting for your review)
- [x] Bulk Money Market monthly interest upload (Fund Details → Upload Monthly Interest): template, chunked validation/preview/processing with progress, per-client atomic saves, results report, summary audit from committed records. Staging click-through with a real file still to verify.

## Visual redesign — Phase 1
- [x] Inspect existing theme architecture; backup-main HEAD matches available remote tracking history.
- [x] Establish Glacier/Midnight semantic colours and licensed Satoshi/Inter typography without layout or workflow changes.
- [x] Verify 52 frontend tests, automatic compilation, baseline-identical lint results, font loading, theme toggle and contrast; delivered full Phase 1 report.
- [ ] Authenticated Administration visual review: no available app session.
- [ ] Light secondary text on canvas contrast: supplied colours yield 3.95:1; awaiting palette review.
- [ ] Next phase: waiting for user review and approval; not implemented.
