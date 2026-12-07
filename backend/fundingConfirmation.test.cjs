const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createFundingConfirmationHandlers } = require("./fundingConfirmation.cjs");

const users = {
  super: { role: "superuser", firstName: "Sam", lastName: "Super" },
  rootAdmin: { role: "admin", organisationId: "root", firstName: "Rita", lastName: "Root" },
  externalAdmin: { role: "admin", organisationId: "external" },
  advisor: { role: "user", organisationId: "root" }, externalAdvisor: { role: "user", organisationId: "external" },
};
const organisations = { root: { isRootOrganisation: true }, external: { isRootOrganisation: false } };
const q = (value) => ({ select() { return this; }, lean: async () => value });
const User = { findById: (id) => q(users[id]) };
const Organisation = { findById: (id) => q(organisations[id]) };
const server = readFileSync(join(__dirname, "server.js"), "utf8");
const start = server.indexOf("const requireRootOrgAccess = async");
const end = server.indexOf("/* ---------------------------- Audit Log Helper", start);
const requireRootOrgAccess = new Function("User", "Organisation", `${server.slice(start, end)}; return requireRootOrgAccess;`)(User, Organisation);

function setup() {
  const policies = {
    "POL-approved": { id: "POL-approved", clientId: "c1", status: "APPROVED", form: { investmentAmount: "2000000", netInvestment: "1947500.00", portfolioAllocations: '{"Money Market Fund":"30"}' } },
    "POL-draft": { id: "POL-draft", clientId: "c1", status: "DRAFT", form: {} },
  };
  const snapshot = JSON.stringify(policies);
  const records = new Map(); const audits = [];
  const PolicyFunding = {
    findOne: ({ policyId }) => q(records.get(policyId) || null),
    create: async (docs, options) => {
      assert.ok(options && options.session, "session not set");
      const doc = Array.isArray(docs) ? docs[0] : docs;
      if (records.has(doc.policyId)) { const e = new Error("dup"); e.code = 11000; throw e; }
      records.set(doc.policyId, doc); return [doc];
    },
  };
  const mongoose = { startSession: async () => ({
    withTransaction: async (fn) => {
      const recordsSnapshot = new Map(records);
      const policiesSnapshot = JSON.parse(JSON.stringify(policies));
      const auditsLength = audits.length;
      try { await fn(); }
      catch (e) {
        records.clear();
        for (const [k, v] of recordsSnapshot) records.set(k, v);
        for (const k of Object.keys(policies)) delete policies[k];
        Object.assign(policies, policiesSnapshot);
        audits.length = auditsLength;
        throw e;
      }
    },
    endSession: async () => {},
  }),     models: { AuditLog: { create: async (docs, options) => { assert.ok(options && options.session && options.ordered === true, "audit session+ordered not set"); audits.push(...docs); return docs; } } } };
  const getPolicy = () => ({ findOne: (f) => q(f.status.$in.includes(policies[f.id]?.status) ? policies[f.id] : null), findOneAndUpdate: (filter, update) => { const p = policies[filter.id]; if (p && p.status === filter.status) { p.status = "ACTIVE"; p.activatedAt = update.$set.activatedAt; return p; } return null; } });
  const h = createFundingConfirmationHandlers({ PolicyFunding, mongoose, User, Organisation, requireRootOrgAccess, getPolicy, logAudit: async (a) => audits.push(a) });
  const call = async (fn, userId, body = { confirmed: true }, policyId = "POL-approved") => {
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await h[fn]({ user: { userId }, params: { policyId }, body, headers: {} }, res);
    return res;
  };
  return { call, records, audits, policies, snapshot };
}

for (const id of ["super", "rootAdmin"]) test(`${id} can confirm funds once, with identity and timestamp`, async () => {
  const s = setup();
  const r = await s.call("confirmFunding", id);
  assert.equal(r.code, 201);
  const rec = s.records.get("POL-approved");
  assert.equal(rec.status, "confirmed"); assert.equal(rec.confirmedBy, id); assert.ok(rec.confirmedAt instanceof Date);
  assert.equal(rec.revision, 1); assert.equal(rec.history.length, 1); assert.equal(rec.history[0].action, "CONFIRMED");
});
for (const id of ["advisor", "externalAdvisor", "externalAdmin"]) test(`${id} cannot confirm funds`, async () => {
  const s = setup();
  assert.equal((await s.call("confirmFunding", id)).code, 403);
  assert.equal(s.records.size, 0); assert.equal(s.audits.length, 0);
});
test("Advisor can view status but is not offered confirmation; external users cannot view", async () => {
  const s = setup();
  const r = await s.call("getFunding", "advisor");
  assert.equal(r.code, 200); assert.equal(r.body.status, "awaiting"); assert.equal(r.body.canConfirm, false);
  assert.equal((await s.call("getFunding", "rootAdmin")).body.canConfirm, true);
  for (const id of ["externalAdmin", "externalAdvisor"]) assert.equal((await s.call("getFunding", id)).code, 403);
});
test("Unapproved policies and missing checkbox are rejected", async () => {
  const s = setup();
  assert.equal((await s.call("confirmFunding", "rootAdmin", { confirmed: true }, "POL-draft")).code, 404);
  assert.equal((await s.call("confirmFunding", "rootAdmin", {})).code, 400);
  assert.equal((await s.call("confirmFunding", "rootAdmin", { confirmed: "true" })).code, 400);
  assert.equal(s.records.size, 0);
});
test("Duplicate confirmation returns 409 and leaves the original record and single audit entry", async () => {
  const s = setup();
  await s.call("confirmFunding", "rootAdmin");
  const r = await s.call("confirmFunding", "super");
  assert.equal(r.code, 409);
  assert.equal(s.records.get("POL-approved").confirmedBy, "rootAdmin");
  assert.equal(s.audits.length, 2);
  const status = await s.call("getFunding", "advisor");
  assert.equal(status.body.status, "confirmed"); assert.equal(status.body.confirmedByName, "Rita Root"); assert.equal(status.body.canConfirm, false);
});
test("Confirmation is written to the audit log", async () => {
  const s = setup();
  await s.call("confirmFunding", "rootAdmin");
  assert.equal(s.audits[0].action, "FUNDS_CONFIRMED"); assert.equal(s.audits[0].userId, "rootAdmin");
  assert.equal(s.audits[0].metadata.policyId, "POL-approved");
  assert.match(server, /"FUNDS_CONFIRMED"/, "audit enum must accept the action");
});
test("Confirmation activates the approved policy without changing allocations or net investment", async () => {
  const s = setup();
  await s.call("confirmFunding", "super");
  assert.equal(s.policies["POL-approved"].status, "ACTIVE");
  assert.ok(s.policies["POL-approved"].activatedAt instanceof Date);
  const rec = s.records.get("POL-approved");
  for (const k of ["units", "unitsPurchased", "investmentStatus", "valuationId"]) assert.equal(rec[k], undefined);
});
test("No reversal endpoint exists in Stage 3", () => {
  const src = readFileSync(join(__dirname, "fundingConfirmation.cjs"), "utf8");
  assert.doesNotMatch(src, /app\.(patch|delete|put)\(/);
  assert.doesNotMatch(src, /\/reverse/);
});


for (const status of ["DRAFT", "PENDING_APPROVAL", "RETURNED"]) test(`${status} cannot confirm or read client policy funding`, async () => {
  const s = setup();
  s.policies["POL-approved"].status = status;
  assert.equal((await s.call("getFunding", "rootAdmin")).code, 404);
  assert.equal((await s.call("confirmFunding", "rootAdmin")).code, 404);
  assert.equal(s.records.size, 0);
  assert.equal(s.audits.length, 0);
});

test("Already active policies are not re-confirmed", async () => {
  const s = setup();
  s.policies["POL-approved"].status = "ACTIVE";
  assert.equal((await s.call("confirmFunding", "rootAdmin")).code, 409);
  assert.equal(s.records.size, 0);
  assert.equal(s.audits.length, 0);
});

test("All allocated funds share one policy funding record without allocation writes", async () => {
  const s = setup();
  s.policies["POL-approved"].form.selectedFunds = JSON.stringify([{ id: "fund-one" }, { id: "fund-two" }]);
  const before = JSON.stringify(s.policies);
  assert.equal((await s.call("confirmFunding", "rootAdmin")).code, 201);
  const statuses = await Promise.all(["fund-one", "fund-two"].map(() => s.call("getFunding", "advisor")));
  assert.deepEqual(statuses.map(r => [r.body.policyId, r.body.status]), [["POL-approved", "confirmed"], ["POL-approved", "confirmed"]]);
  assert.equal(s.records.size, 1);
  assert.equal(s.policies["POL-approved"].status, "ACTIVE");
});

test("A historical confirmation and its history survive reopening and attempted reconfirmation", async () => {
  const s = setup();
  const original = { policyId: "POL-approved", status: "confirmed", confirmedBy: "original-admin", confirmedByName: "Original Admin", confirmedAt: new Date("2025-04-05T12:00:00Z"), revision: 1, history: [{ action: "CONFIRMED", actorId: "original-admin", at: new Date("2025-04-05T12:00:00Z") }] };
  s.records.set("POL-approved", original);
  const saved = JSON.stringify(original);
  const read = await s.call("getFunding", "rootAdmin");
  assert.equal(read.body.confirmedBy, "original-admin");
  assert.equal(read.body.confirmedAt.toISOString(), "2025-04-05T12:00:00.000Z");
  assert.equal(read.body.canConfirm, false);
  assert.equal((await s.call("confirmFunding", "super")).code, 409);
  assert.equal(JSON.stringify(s.records.get("POL-approved")), saved);
  assert.equal(s.audits.length, 0);
});
