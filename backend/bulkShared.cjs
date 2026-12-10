/**
 * Shared spreadsheet-upload helpers for fund bulk uploads (Money Market monthly interest, Prudential investment returns).
 * Rows are matched on the DISPLAYED policy number (form.policyNumber), never the internal policy ID.
 */
const MAX_ROWS = 2000, MAX_CHUNK = 50;
const str = (v) => (v == null ? "" : String(v));
const norm = (v) => str(v).toLowerCase().replace(/\s+/g, " ").trim();
const npol = (v) => str(v).trim().toUpperCase();
const read = (q, session) => (session ? q.session(session) : q).lean();
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Pure whole-file checks: shape, field lengths, amount format, duplicate policy numbers. */
function parseBulkRows(rows, { amountKey, missingMessage, invalidMessage, validateAmount }) {
  if (!Array.isArray(rows) || rows.length === 0) throw fail(400, "EMPTY_UPLOAD", "The spreadsheet has no data rows");
  if (rows.length > MAX_ROWS) throw fail(413, "TOO_MANY_ROWS", `Uploads are limited to ${MAX_ROWS} rows`);
  const counts = new Map();
  for (const r of rows) { const p = npol(r?.policyNumber); if (p) counts.set(p, (counts.get(p) || 0) + 1); }
  return rows.map((r, i) => {
    const row = { rowNumber: Number.isInteger(r?.rowNumber) ? r.rowNumber : i + 2, policyNumber: str(r?.policyNumber).trim().slice(0, 60),
      clientName: str(r?.clientName).trim().slice(0, 200), [amountKey]: str(r?.[amountKey]).replace(/,/g, "").trim().slice(0, 40) };
    const reasons = [];
    if (!row.policyNumber) reasons.push("Policy number is missing");
    else if (str(r.policyNumber).trim().length > 40) reasons.push("Policy number is too long");
    if (!row.clientName) reasons.push("Client name is missing");
    if (!row[amountKey]) reasons.push(missingMessage);
    else { try { row[amountKey] = validateAmount(row[amountKey]); } catch { reasons.push(invalidMessage); } }
    if (row.policyNumber && counts.get(npol(row.policyNumber)) > 1) reasons.push("Policy number appears more than once in the spreadsheet");
    return { ...row, status: reasons.length ? "INVALID" : "PENDING", reasons };
  });
}

function checkChunkSize(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw fail(400, "EMPTY_CHUNK", "No rows to process");
  if (rows.length > MAX_CHUNK) throw fail(413, "CHUNK_TOO_LARGE", `Send at most ${MAX_CHUNK} rows per request`);
}

/** The conversion wizard stores the client name in form.fullName. */
function policyClientName(policy) {
  return str(policy?.form?.fullName).trim() || [policy?.form?.firstName, policy?.form?.surname].filter(Boolean).join(" ").trim();
}

/** Resolve a pending row to its policy, or a reason. */
function matchPolicyRow(row, policy, fundId) {
  if (!policy) return "Policy number not found";
  let selected; try { selected = JSON.parse(policy.form?.selectedFunds || "[]"); } catch { selected = []; }
  if (!Array.isArray(selected) || !selected.some((f) => String(f?.id) === fundId)) return "Policy is not invested in this fund";
  const clientName = policyClientName(policy);
  if (norm(clientName) !== norm(row.clientName)) return `Client name does not match the policy (${clientName || "no name saved"})`;
  return null;
}

async function findPoliciesByNumber(getPolicy, rows, session) {
  const ids = [...new Set(rows.filter((r) => r.status === "PENDING").map((r) => npol(r.policyNumber)))];
  const list = ids.length ? await read(getPolicy().find({ "form.policyNumber": { $in: ids } }), session) : [];
  return new Map(list.map((p) => [npol(p.form?.policyNumber), p]));
}

module.exports = { MAX_ROWS, MAX_CHUNK, str, norm, npol, read, fail, policyClientName, parseBulkRows, checkChunkSize, matchPolicyRow, findPoliciesByNumber };
