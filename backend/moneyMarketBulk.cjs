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
const { isFutureMonthlyDate, FUTURE_MONTHLY_MESSAGE } = require("./transactionDates.cjs");

const { MAX_ROWS, MAX_CHUNK, str, npol, read, fail, parseBulkRows, checkChunkSize, matchPolicyRow, findPoliciesByNumber } = require("./bulkShared.cjs");
const REF = /^[0-9a-f-]{36}$/;

/** Pure whole-file checks: shape, field lengths, interest format, duplicate policy numbers. */
function validateBulkRows(rows) {
  return parseBulkRows(rows, { amountKey: "monthlyInterest", missingMessage: "Monthly interest is missing",
    invalidMessage: "Monthly interest must be zero or more with up to two decimal places", validateAmount: validateMonthlyInterest });
}

function checkChunk(rows) {
  checkChunkSize(rows);
  // Chunks are pre-validated whole files; a chunk containing a duplicate is still rejected per row.
  return validateBulkRows(rows);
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

  const matchRow = matchPolicyRow;
  const policiesFor = (rows, session) => findPoliciesByNumber(getPolicy, rows, session);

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
      if (isFutureMonthlyDate(req.body?.valuationDate)) throw fail(409, "FUTURE_DATE", FUTURE_MONTHLY_MESSAGE);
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
