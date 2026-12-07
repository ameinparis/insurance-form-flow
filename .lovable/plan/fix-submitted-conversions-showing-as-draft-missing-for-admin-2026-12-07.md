# Fix: submitted conversions showing as Draft / missing for Admin

## Root cause (confirmed in code)

Every screen reads conversions only from the browser's cached copy (localStorage key `policy_drafts_v1`), never directly from the API response. The cache write fails silently when storage is full, so screens keep showing the old data.

1. `DocumentChecklist.tsx` stores each document inline as base64 text in the policy form, up to 3 MB per file (about 4 MB once encoded). Browsers allow about 5 MB of localStorage per site.
2. `write()` in `usePolicyDrafts.ts` wraps `localStorage.setItem` in `try { } catch { /* ignore */ }`, then dispatches the update event anyway. When the quota is exceeded, nothing is saved, and every listener runs `setDrafts(read())`, which returns the **old** cache.
3. As a result:
   - **Advisor Conversions**: the correct `PENDING_APPROVAL` pipeline response is fetched, `mergeRemote` runs, the write fails, and the old local `draft` / unassigned copy is still shown. This is why the earlier `mergeRemote` fix had no effect: the merge logic is fine, but its result is never stored.
   - **Admin Conversions/Approvals**: the Admin's cache never holds the record, because the pipeline with inline documents is too large to store, so filtering has nothing to show.
   - **View Policy from the notification**: `PolicyDraftPreview` calls `fetchPolicy` (successfully), but the screen reads `drafts.find(id)` from the cache. The record is never there, so the placeholder stays up ("Loading conversion…" and then not found).
   - **Autosave 400**: the stale cache still says `draft`, so draft-only editing paths stay enabled and send a PATCH for a record the server has already submitted. A second cause is in `ConvertToPolicy.tsx`: `isEditable.current = false` is set only after `await refresh()`. An autosave scheduled while submit is still awaiting can therefore still fire after the submit.

Status normalisation is not the cause: labels and filters already lowercase both `PENDING_APPROVAL` and `pending_approval`.

## Targeted fix (frontend only)

1. **Keep API data in memory first.** In `usePolicyDrafts.ts`, keep a module-level list that `mergeRemote`, `cacheOne` and `writeOne` update. Hook consumers get their data from that list instead of `read()`. Persisting to localStorage becomes best-effort.
2. **Keep the cache small.** Before writing to localStorage, remove the base64 `data` inside the document entries of `form`, keeping only the name and type. Server records keep their documents unchanged.
3. **Stop failing silently.** When `setItem` throws, clear `policy_drafts_v1`, retry with the slimmed copy, and only log the failure. The in-memory list still drives the UI.
4. **Policy preview.** In `PolicyDraftPreview`, keep the record returned by `fetchPolicy` in local state and render it when it is not found in `drafts`.
5. **Autosave guard.** In `ConvertToPolicy.tsx`, set `isEditable.current = false` and clear the timer before `submitPolicy`, and reset them if submit fails. Skip autosave whenever the record's status is not draft or returned.
6. **One-time cleanup.** On load, rewrite any existing oversized `policy_drafts_v1` cache in its slimmed form.

No changes to the backend, database, permissions, design, salary or investment features, status values or filters.

## Verification

- Add unit tests: a cache write that hits the quota still updates the in-memory list, and pipeline `PENDING_APPROVAL` replaces a stale local draft.
- On staging, with a large attached document: the Advisor sees "Pending Review" with the assigned Admin, the Admin sees the conversion in Pending/Assigned to Me, View Policy opens from the notification, and no 400 errors appear in the network log after submitting.

## Approved safeguards

- **Documents are never lost.** Slimming applies only to the localStorage copy. The in-memory list and every API payload keep the full document data. The wizard and the preview build their save payloads from the live form state, never from a slimmed cache entry. When the only available copy of a record is a slimmed one, it is marked `_slim`, and that record is never used to build a save until it has been fetched again from the server. Resume always fetches the server record before the form is filled.
- **Per-user isolation.** The cache key and the in-memory list are scoped to the signed-in user ID (`policy_drafts_v1:<userId>`). They are cleared on logout and whenever the stored user or token changes. Existing unscoped caches are removed.
- **Submit sequence.** Cancel the autosave timer, block new autosaves, run one final save through the existing queue, then submit. If submit fails, re-enable autosave. While submitting, the record is treated as read-only.
- **Branch.** Work only on `checkpoint-salary-approval`, test against staging and commit locally. No push and no production deployment.
- **Regression tests:** quota failure, stale-draft replacement, per-user isolation and clearing on logout, a slimmed cache never reaching a save payload, and no autosave request after submit starts.
