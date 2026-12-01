/**
 * Bulk Prudential Investment Return upload for ONE selected Prudential fund.
 * Reuses the shared spreadsheet matcher (displayed policy number + client name + fund membership) and the
 * single-record computeInvestmentReturn + persist (record + ledger head + per-row audit, one transaction per client).
 * Limits and permissions are enforced server-side on every request.
 */
const crypto = require("node:crypto");
const { createFundingGuard } = require("./fundingAccess.cjs");
const { validateDate } = require("./fundValuations.cjs");
const { MAX_ROWS, MAX_CHUNK, str, npol, read, fail, parseBulkRows, checkChunkSize, matchPolicyRow, findPoliciesByNumber } = require("./bulkShared.cjs");
const { computeInvestmentReturn, validateInvestmentReturn, isPrudential } = require("./prudentialReturn.cjs");

const REF = /^[0-9a-f-]{36}$/;
const ROW_ACTION = "PRUDENTIAL_INVESTMENT_RETURN_RECORDED", SUMMARY_ACTION = "PRUDENTIAL_INVESTMENT_RETURN_BULK_SUMMARY";

function validateReturnRows(rows) {
  return parseBulkRows(rows, { amountKey: "investmentReturn", missingMessage: "Investment return is missing",
    invalidMessage: "Investment return must be more than zero with up to two decimal places", validateAmount: validateInvestmentReturn });
}
const checkChunk = (rows) => { checkChunkSize(rows); return validateReturnRows(rows); };

function createPrudentialReturnBulkHandlers({ User, Organisation, getPolicy, AssetManagerFund, AuditLog, persist, ...deps }) {
  const { requireFundingManager } = createFundingGuard({ User, Organisation });
  const send = (res, e) => { if (!e.status) console.error("Investment return bulk error:", e);
    res.status(e.status || 503).json({ code: e.code || "BULK_UNAVAILABLE", message: e.status ? e.message : "Bulk processing is unavailable; nothing further was saved." }); };
  const loadFund = async (fundId) => {
    if (deps.isValidId && !deps.isValidId(fundId)) throw fail(400, "INVALID_FUND", "Invalid fund ID");
    const fund = await read(AssetManagerFund.findById(fundId));
    if (!fund) throw fail(404, "FUND_NOT_FOUND", "Fund not found");
    if (!isPrudential(fund)) throw fail(400, "NOT_PRUDENTIAL", "Investment return uploads are only available for Prudential funds");
    return fund;
  };
  const checkDate = (d) => { try { validateDate(d); } catch { throw fail(400, "INVALID_DATE", "Select a valid valuation date"); } };
  const policiesFor = (rows, session) => findPoliciesByNumber(getPolicy, rows, session);
  const compute = (policy, fundId, date, amount, session) => computeInvestmentReturn({ ...deps, AssetManagerFund, policy, fundId, session }, date, amount);

  const validate = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    try {
      const fund = await loadFund(req.params.fundId); checkDate(req.body?.valuationDate);
      const rows = validateReturnRows(req.body?.rows);
      res.json({ uploadRef: crypto.randomUUID(), fundId: String(fund._id), fundName: fund.name, valuationDate: req.body.valuationDate, total: rows.length, rows });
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
        const reason = matchPolicyRow(row, policy, fundId);
        if (reason) { out.push({ ...row, status: "INVALID", reasons: [reason] }); continue; }
        try {
          const p = await compute(policy, fundId, req.body.valuationDate, row.investmentReturn);
          out.push({ ...row, status: "VALID", reasons: [], policyId: policy.id, previousClosingBalance: p.previousClosingBalance,
            unitPrice: p.unitPrice, unitsAcquired: p.unitsAcquired, closingBalance: p.closingBalance, unitsHeldAfter: p.unitsHeldAfter, inputHash: p.inputHash });
        } catch (e) {
          if (!e.status) console.error("Investment return preview row error:", e);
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
            const reason = matchPolicyRow(row, policy, fundId); if (reason) throw fail(409, "NO_LONGER_MATCHES", reason);
            const p = await compute(policy, fundId, req.body.valuationDate, row.investmentReturn, session);
            if (p.inputHash !== row.inputHash) throw fail(409, "PREVIEW_STALE", "Balances, units or the unit price changed since the preview; preview again");
            return { ...p, authorisedBy: { id: actor.id, name: actor.name }, confirmedAt: new Date(), uploadRef: req.body.uploadRef };
          }, req);
          results.push({ ...row, status: "PROCESSED", reasons: [], policyId: saved.policyId, previousClosingBalance: saved.previousClosingBalance,
            unitPrice: saved.unitPrice, unitsAcquired: saved.unitsAcquired, closingBalance: saved.closingBalance, returnId: str(saved._id) });
        } catch (e) {
          const dup = e.code === "DUPLICATE_RETURN" || e.code === 11000 && /valuationDate/.test(str(e.message));
          if (!e.status && !dup) console.error("Investment return confirm row error:", e);
          results.push({ ...row, status: dup ? "SKIPPED" : "FAILED",
            reasons: [dup ? `Already processed for ${req.body.valuationDate}` : e.code === 11000 ? "Another transaction was recorded first; preview again" : e.status ? e.message : "Could not be saved safely; nothing was saved for this client"] });
        }
      }
      res.json({ rows: results });
    } catch (e) { send(res, e); }
  };

  /** Summary audit counted from committed per-row audits only; idempotent; its failure never affects saved rows. */
  const summary = async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    try {
      const fund = await loadFund(req.params.fundId); checkDate(req.body?.valuationDate);
      const ref = str(req.body?.uploadRef); if (!REF.test(ref)) throw fail(400, "INVALID_REF", "Upload reference is missing");
      const existing = await read(AuditLog.findOne({ action: SUMMARY_ACTION, "metadata.uploadRef": ref }));
      if (existing) return res.json({ recorded: true, ...existing.metadata });
      const committed = await read(AuditLog.find({ action: ROW_ACTION, "metadata.uploadRef": ref }).select("metadata.policyId"));
      const n = (v) => Math.max(0, Math.min(MAX_ROWS, Number.parseInt(v, 10) || 0));
      const metadata = { uploadRef: ref, fundId: String(fund._id), fundName: fund.name, valuationDate: req.body.valuationDate,
        processed: committed.length, processedPolicies: committed.map((a) => a.metadata?.policyId),
        reportedTotal: n(req.body?.total), reportedSkipped: n(req.body?.skipped), reportedFailed: n(req.body?.failed) };
      await AuditLog.create([{ userId: actor.id, userName: actor.name, action: SUMMARY_ACTION,
        details: `Prudential investment returns for ${fund.name} on ${metadata.valuationDate}: ${metadata.processed} processed (from saved records)`,
        metadata, ipAddress: req.headers?.["x-forwarded-for"] || req.connection?.remoteAddress || "unknown", userAgent: req.headers?.["user-agent"] || "unknown" }]);
      res.status(201).json({ recorded: true, ...metadata });
    } catch (e) { send(res, e); }
  };
  return { validate, preview, confirm, summary };
}

function registerPrudentialReturnBulk({ app, authenticateToken, ...deps }) {
  const h = createPrudentialReturnBulkHandlers(deps);
  const base = "/api/funds/:fundId/investment-returns/bulk";
  app.post(`${base}/validate`, authenticateToken, h.validate);
  app.post(`${base}/preview`, authenticateToken, h.preview);
  app.post(`${base}/confirm`, authenticateToken, h.confirm);
  app.post(`${base}/summary`, authenticateToken, h.summary);
}

module.exports = { MAX_ROWS, MAX_CHUNK, validateReturnRows, createPrudentialReturnBulkHandlers, registerPrudentialReturnBulk };
