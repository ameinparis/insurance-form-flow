/**
 * Bulk Money Market monthly interest upload for ONE selected Money Market fund.
 * Reuses computeMoneyMarketBatch (same rules/calculation as individual processing) and the same persist
 * (batch + per-row audit + ledger head in one transaction per client). Never writes anything else.
 * Limits and permissions are enforced here on every request, independent of the browser.
 */
const crypto = require("node:crypto");
const { createFundingGuard } = require("./fundingAccess.cjs");
const { isMoneyMarket } = require("./moneyMarket.cjs");
const { computeMoneyMarketBatch, validateMonthlyInterest } = require("./moneyMarketMonthly.cjs");
const { validateDate } = require("./fundValuations.cjs");

const MAX_ROWS = 2000, MAX_CHUNK = 50;
const REF = /^[0-9a-f-]{36}$/;
const str = (v) => (v == null ? "" : String(v));
const norm = (v) => str(v).toLowerCase().replace(/\s+/g, " ").trim();
const npol = (v) => str(v).trim().toUpperCase();
const read = (q, session) => (session ? q.session(session) : q).lean();
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Pure whole-file checks: shape, field lengths, interest format, duplicate policy numbers. */
function validateBulkRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw fail(400, "EMPTY_UPLOAD", "The spreadsheet has no data rows");
  if (rows.length > MAX_ROWS) throw fail(413, "TOO_MANY_ROWS", `Uploads are limited to ${MAX_ROWS} rows`);
  const counts = new Map();
  for (const r of rows) { const p = npol(r?.policyNumber); if (p) counts.set(p, (counts.get(p) || 0) + 1); }
  return rows.map((r, i) => {
    const row = { rowNumber: Number.isInteger(r?.rowNumber) ? r.rowNumber : i + 2, policyNumber: str(r?.policyNumber).trim().slice(0, 60),
      clientName: str(r?.clientName).trim().slice(0, 200), monthlyInterest: str(r?.monthlyInterest).replace(/,/g, "").trim().slice(0, 40) };
    const reasons = [];
    if (!row.policyNumber) reasons.push("Policy number is missing");
    else if (str(r.policyNumber).trim().length > 40) reasons.push("Policy number is too long");
    if (!row.clientName) reasons.push("Client name is missing");
    if (!row.monthlyInterest) reasons.push("Monthly interest is missing");
    else { try { row.monthlyInterest = validateMonthlyInterest(row.monthlyInterest); } catch { reasons.push("Monthly interest must be zero or more with up to two decimal places"); } }
    if (row.policyNumber && counts.get(npol(row.policyNumber)) > 1) reasons.push("Policy number appears more than once in the spreadsheet");
    return { ...row, status: reasons.length ? "INVALID" : "PENDING", reasons };
  });
}

function checkChunk(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw fail(400, "EMPTY_CHUNK", "No rows to process");
  if (rows.length > MAX_CHUNK) throw fail(413, "CHUNK_TOO_LARGE", `Send at most ${MAX_CHUNK} rows per request`);
  const checked = validateBulkRows(rows);
  // Chunks are pre-validated whole files; a chunk containing a duplicate is still rejected per row.
  return checked;
}

function createMoneyMarketBulkHandlers({ User, Organisation, getPolicy, AssetManagerFund, AuditLog, persist, ...deps }) {
  const { requireFundingManager } = createFundingGuard({ User, Organisation });
  const send = (res, e) => { if (!e.status) console.error("Money Market bulk error:", e);
    res.status(e.status || 503).json({ code: e.code || "BULK_UNAVAILABLE", message: e.status ? e.message : "Bulk processing is unavailable; nothing further was saved." }); };

  const loadFund = async (fundId) => {
    if (deps.isValidId && !deps.isValidId(fundId)) throw fail(400, "INVALID_FUND", "Invalid fund ID");
    const fund = await read(AssetManagerFund.findById(fundId));
    if (!fund) throw fail(404, "FUND_NOT_FOUND", "Fund not found");
    if (!isMoneyMarket(fund)) throw fail(400, "NOT_MONEY_MARKET", "Monthly interest uploads are only available for Money Market funds");
    return fund;
  };
  const checkDate = (d) => { try { validateDate(d); } catch { throw fail(400, "INVALID_DATE", "Select a valid valuation date"); } };

  /** Resolve a pending row to its policy, or a reason. */
  const matchRow = (row, policy, fundId) => {
    if (!policy) return "Policy number not found";
    let selected; try { selected = JSON.parse(policy.form?.selectedFunds || "[]"); } catch { selected = []; }
    if (!Array.isArray(selected) || !selected.some((f) => String(f?.id) === fundId)) return "Policy is not invested in this fund";
    if (norm(policy.form?.fullName) !== norm(row.clientName)) return `Client name does not match the policy (${policy.form?.fullName || "no name saved"})`;
    return null;
  };
  const policiesFor = async (rows, session) => {
    const ids = [...new Set(rows.filter((r) => r.status === "PENDING").map((r) => npol(r.policyNumber)))];
    const list = ids.length ? await read(getPolicy().find({ "form.policyNumber": { $in: ids } }), session) : [];
    return new Map(list.map((p) => [npol(p.form?.policyNumber), p]));
  };

  const validate = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    try {
      const fund = await loadFund(req.params.fundId); checkDate(req.body?.valuationDate);
      const rows = validateBulkRows(req.body?.rows);
      res.json({ uploadRef: crypto.randomUUID(), fundId: String(fund._id), fundName: fund.name, valuationDate: req.body.valuationDate,
        total: rows.length, rows });
    } catch (e) { send(res, e); }
  };

  const preview = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    try {
      const fundId = req.params.fundId; await loadFund(fundId); checkDate(req.body?.valuationDate);
      const rows = checkChunk(req.body?.rows);
      const map = await policiesFor(rows);
      const out = [];
      for (const row of rows) {
        if (row.status !== "PENDING") { out.push(row); continue; }
        const policy = map.get(npol(row.policyNumber));
        const reason = matchRow(row, policy, fundId);
        if (reason) { out.push({ ...row, status: "INVALID", reasons: [reason] }); continue; }
        try {
          const p = await computeMoneyMarketBatch({ ...deps, AssetManagerFund, policy, fundId }, req.body.valuationDate, row.monthlyInterest);
          out.push({ ...row, status: "VALID", reasons: [], policyId: policy.id, previousClosingBalance: p.previousClosingBalance,
            monthlyInterestMovement: p.rows[0].movement, funeralPremium: p.rows[1].movement, administrationFee: p.rows[2].movement,
            closingBalance: p.rows[2].closingBalance, inputHash: p.inputHash });
        } catch (e) {
          if (!e.status) console.error("Money Market bulk preview row error:", e);
          out.push({ ...row, status: "INVALID", reasons: [e.status ? e.message : "This record could not be checked; try again"] });
        }
      }
      res.json({ rows: out });
    } catch (e) { send(res, e); }
  };

  const confirm = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    try {
      const fundId = req.params.fundId; await loadFund(fundId); checkDate(req.body?.valuationDate);
      if (req.body?.confirmed !== true) throw fail(400, "NOT_CONFIRMED", "Tick the confirmation before processing");
      if (!REF.test(str(req.body?.uploadRef))) throw fail(400, "INVALID_REF", "Upload reference is missing; upload the file again");
      const input = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const rows = checkChunk(input).map((r, i) => ({ ...r, inputHash: str(input[i]?.inputHash) }));
      const results = [];
      for (const row of rows) {
        if (row.status !== "PENDING") { results.push({ ...row, status: "SKIPPED" }); continue; }
        if (!/^[0-9a-f]{64}$/.test(row.inputHash)) { results.push({ ...row, status: "SKIPPED", reasons: ["Record was not valid at preview"] }); continue; }
        try {
          const saved = await persist(async (session) => {
            const policy = (await policiesFor([row], session)).get(npol(row.policyNumber));
            const reason = matchRow(row, policy, fundId); if (reason) throw fail(409, "NO_LONGER_MATCHES", reason);
            const p = await computeMoneyMarketBatch({ ...deps, AssetManagerFund, policy, fundId, session }, req.body.valuationDate, row.monthlyInterest);
            if (p.inputHash !== row.inputHash) throw fail(409, "PREVIEW_STALE", "Balances, fees or premiums changed since the preview; preview again");
            return { ...p, authorisedBy: { id: actor.id, name: actor.name }, confirmedAt: new Date(), uploadRef: req.body.uploadRef };
          }, req);
          results.push({ ...row, status: "PROCESSED", reasons: [], policyId: saved.policyId, closingBalance: saved.rows[2].closingBalance, batchId: str(saved._id) });
        } catch (e) {
          const dup = e.code === "DUPLICATE_BATCH" || e.code === 11000 && /valuationDate/.test(str(e.message));
          if (!e.status && !dup) console.error("Money Market bulk confirm row error:", e);
          results.push({ ...row, status: dup ? "SKIPPED" : "FAILED",
            reasons: [dup ? `Already processed for ${req.body.valuationDate}` : e.code === 11000 ? "Another transaction was recorded first; preview again" : e.status ? e.message : "Could not be saved safely; nothing was saved for this client"] });
        }
      }
      res.json({ rows: results });
    } catch (e) { send(res, e); }
  };

  /** Summary audit: processed counts read back from committed per-row audits; never from browser totals. Idempotent. */
  const summary = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    try {
      const fund = await loadFund(req.params.fundId); checkDate(req.body?.valuationDate);
      const ref = str(req.body?.uploadRef); if (!REF.test(ref)) throw fail(400, "INVALID_REF", "Upload reference is missing");
      const existing = await read(AuditLog.findOne({ action: "MONEY_MARKET_BULK_UPLOAD_PROCESSED", "metadata.uploadRef": ref }));
      if (existing) return res.json({ recorded: true, ...existing.metadata });
      const committed = await read(AuditLog.find({ action: "MONEY_MARKET_MONTHLY_RECORDED", "metadata.uploadRef": ref }).select("metadata.policyId"));
      const n = (v) => Math.max(0, Math.min(MAX_ROWS, Number.parseInt(v, 10) || 0));
      const metadata = { uploadRef: ref, fundId: String(fund._id), fundName: fund.name, valuationDate: req.body.valuationDate,
        processed: committed.length, processedPolicies: committed.map((a) => a.metadata?.policyId),
        reportedTotal: n(req.body?.total), reportedSkipped: n(req.body?.skipped), reportedFailed: n(req.body?.failed) };
      await AuditLog.create([{ userId: actor.id, userName: actor.name, action: "MONEY_MARKET_BULK_UPLOAD_PROCESSED",
        details: `Money Market bulk monthly interest for ${fund.name} on ${metadata.valuationDate}: ${metadata.processed} processed (from saved records)`,
        metadata, ipAddress: req.headers?.["x-forwarded-for"] || req.connection?.remoteAddress || "unknown", userAgent: req.headers?.["user-agent"] || "unknown" }]);
      res.status(201).json({ recorded: true, ...metadata });
    } catch (e) { send(res, e); }
  };
  return { validate, preview, confirm, summary };
}

function registerMoneyMarketBulk({ app, authenticateToken, ...deps }) {
  const h = createMoneyMarketBulkHandlers(deps);
  const base = "/api/funds/:fundId/money-market-monthly/bulk";
  app.post(`${base}/validate`, authenticateToken, h.validate);
  app.post(`${base}/preview`, authenticateToken, h.preview);
  app.post(`${base}/confirm`, authenticateToken, h.confirm);
  app.post(`${base}/summary`, authenticateToken, h.summary);
}

module.exports = { MAX_ROWS, MAX_CHUNK, validateBulkRows, createMoneyMarketBulkHandlers, registerMoneyMarketBulk };
