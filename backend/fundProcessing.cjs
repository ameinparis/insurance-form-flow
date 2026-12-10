/**
 * Fund-level (central) Prudential month-end processing. Orchestration only: every policy is previewed
 * and confirmed through the existing per-policy monthly handlers, so calculations, guards (access,
 * duplicates, same-month premium/fee, ordering, exact-date price) and audit are identical to individual
 * processing. Exclusions are append-only records with a reason; an excluded policy stays processable later.
 */
const { policyClientName } = require("./bulkShared.cjs");
const { isFutureMonthlyDate, FUTURE_MONTHLY_MESSAGE } = require("./transactionDates.cjs");

const MAX_POLICIES = 2000;

function getExclusionModel(mongoose) {
  if (mongoose.models.PolicyProcessingExclusion) return mongoose.models.PolicyProcessingExclusion;
  const schema = new mongoose.Schema({
    policyId: { type: String, required: true, index: true }, fundId: { type: String, required: true, index: true },
    processType: { type: String, enum: ["MONTHLY"], required: true }, valuationDate: { type: String, required: true },
    reason: { type: String, required: true }, excludedBy: { id: String, name: String }, excludedAt: Date,
  }, { timestamps: true });
  return mongoose.model("PolicyProcessingExclusion", schema, "policyProcessingExclusions");
}

/** Calls an Express-style handler in-process and captures its response. */
async function invoke(handler, req) {
  let status = 200, body;
  const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
  await handler(req, res);
  return { status, body };
}

/** Candidate policies for a fund: approved allocation includes it, or it was opened by a switch. */
async function candidatePolicies({ getPolicy, PolicyFundSwitch, fundId }) {
  const ids = new Set();
  if (PolicyFundSwitch) for (const id of await PolicyFundSwitch.distinct("policyId", { "destination.fundId": String(fundId) })) ids.add(id);
  const esc = String(fundId).replace(/[^0-9a-fA-F]/g, "");
  const policies = await getPolicy().find({ status: "ACTIVE", $or: [{ "form.selectedFunds": { $regex: esc } }, { id: { $in: [...ids] } }] })
    .select("id clientId status form.policyNumber form.fullName form.firstName form.surname form.selectedFunds").limit(MAX_POLICIES).lean();
  return policies;
}

function registerFundProcessing({ app, mongoose, authenticateToken, requireFundingManager, getPolicy, AssetManagerFund, handlers }) {
  const Exclusion = getExclusionModel(mongoose);
  const PolicyFundSwitch = mongoose.models.PolicyFundSwitch || require("./fundSwitch.cjs").getFundSwitchModel?.(mongoose);
  const base = "/api/funds/:fundId/monthly-processing";
  const loadFund = async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.fundId)) { res.status(404).json({ message: "Fund not found" }); return null; }
    const fund = await AssetManagerFund.findById(req.params.fundId).select("_id name type status").lean();
    if (!fund) { res.status(404).json({ message: "Fund not found" }); return null; }
    if (fund.type !== "Prudential") { res.status(409).json({ code: "NOT_PRUDENTIAL", message: "Central month-end processing here is for Prudential funds. Money Market uses the Monthly Interest upload." }); return null; }
    return fund;
  };
  const label = (p) => ({ policyId: p.id, clientId: p.clientId, policyNumber: p.form?.policyNumber || p.id,
    clientName: policyClientName(p) });

  app.get(`${base}/preview`, authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    const fund = await loadFund(req, res); if (!fund) return;
    const date = String(req.query?.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ code: "INVALID_DATE", message: "Select a valid valuation date" });
    try {
      const policies = await candidatePolicies({ getPolicy, PolicyFundSwitch, fundId: fund._id });
      const exclusions = await Exclusion.find({ fundId: String(fund._id), processType: "MONTHLY" }).sort({ createdAt: -1 }).lean();
      const rows = [];
      for (const p of policies) {
        const r = await invoke(handlers.preview, { user: req.user, headers: req.headers, params: { policyId: p.id, fundId: String(fund._id) }, query: { date } });
        const lastExclusion = exclusions.find((x) => x.policyId === p.id);
        rows.push({ ...label(p), eligible: r.status === 200, code: r.body?.code || null, reason: r.status === 200 ? null : r.body?.message || "Not eligible",
          preview: r.status === 200 ? r.body : null, previousExclusion: lastExclusion ? { valuationDate: lastExclusion.valuationDate, reason: lastExclusion.reason } : null });
      }
      res.json({ fund: { id: String(fund._id), name: fund.name }, valuationDate: date, rows });
    } catch (e) { console.error("Fund processing preview error:", e); res.status(503).json({ message: "Could not prepare the fund-level preview" }); }
  });

  app.post(`${base}/confirm`, authenticateToken, async (req, res) => {
    const actor = await requireFundingManager(req, res); if (!actor) return;
    const fund = await loadFund(req, res); if (!fund) return;
    const b = req.body || {};
    if (b.confirmed !== true) return res.status(400).json({ code: "NOT_CONFIRMED", message: "Tick the confirmation before processing" });
    const date = String(b.valuationDate || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ code: "INVALID_DATE", message: "Select a valid valuation date" });
    if (isFutureMonthlyDate(date)) return res.status(409).json({ code: "FUTURE_DATE", message: FUTURE_MONTHLY_MESSAGE });
    const items = Array.isArray(b.items) ? b.items.slice(0, MAX_POLICIES) : [];
    const exclusions = Array.isArray(b.exclusions) ? b.exclusions.slice(0, MAX_POLICIES) : [];
    if (exclusions.some((x) => !String(x?.reason || "").trim())) return res.status(400).json({ code: "REASON_REQUIRED", message: "Give a reason for every excluded policy" });
    const ids = new Set(items.map((i) => String(i.policyId)));
    if (exclusions.some((x) => ids.has(String(x.policyId)))) return res.status(400).json({ message: "A policy cannot be both selected and excluded" });
    try {
      if (exclusions.length) await Exclusion.insertMany(exclusions.map((x) => ({ policyId: String(x.policyId), fundId: String(fund._id), processType: "MONTHLY",
        valuationDate: date, reason: String(x.reason).trim().slice(0, 500), excludedBy: { id: actor.id, name: actor.name }, excludedAt: new Date() })));
      const results = [];
      for (const item of items) {
        const r = await invoke(handlers.confirm, { user: req.user, headers: req.headers, ip: req.ip, params: { policyId: String(item.policyId), fundId: String(fund._id) },
          body: { confirmed: true, valuationDate: date, inputHash: String(item.inputHash || "") } });
        results.push({ policyId: String(item.policyId), outcome: r.status === 201 ? "processed" : "not-processed", code: r.body?.code || null, message: r.status === 201 ? null : r.body?.message || "Not processed" });
      }
      res.status(201).json({ valuationDate: date, results, excluded: exclusions.length,
        counts: { processed: results.filter((r) => r.outcome === "processed").length, notProcessed: results.filter((r) => r.outcome !== "processed").length } });
    } catch (e) { console.error("Fund processing confirm error:", e); res.status(503).json({ message: "Processing stopped safely; see per-policy results after reloading" }); }
  });
}

module.exports = { registerFundProcessing, getExclusionModel, candidatePolicies, invoke };
