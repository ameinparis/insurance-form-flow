const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { validateAmount, computeInterestDeposit, createInterestDepositHandlers, registerInterestDeposits } = require("./interestDeposit.cjs");
const { assertMoneyMarketPrice } = require("./moneyMarket.cjs");
const { computeMonthlyBatch } = require("./monthlyProcessing.cjs");
const q = value => ({ select() { return this; }, session() { return this; }, lean: async () => value });
const users = { root: { role: "admin", organisationId: "root", firstName: "Sample" }, super: { role: "superuser" }, advisor: { role: "user", organisationId: "root" }, external: { role: "admin", organisationId: "external" } };
const orgs = { root: { isRootOrganisation: true }, external: { isRootOrganisation: false } };
const User = { findById: id => q(users[id]) }, Organisation = { findById: id => q(orgs[id]) };
const server = readFileSync(join(__dirname, "server.js"), "utf8");
const start = server.indexOf("const requireRootOrgAccess = async");
const end = server.indexOf("/* ---------------------------- Audit Log Helper", start);
const requireRootOrgAccess = new Function("User", "Organisation", `${server.slice(start,end)}; return requireRootOrgAccess;`)(User,Organisation);
function setup() {
  const policy = { id: "p1", clientId: "c1", status: "ACTIVE", form: { selectedFunds: JSON.stringify([{ id: "f1", assetManagerId: "m1" }]) } };
  const fund = { _id: "f1", name: "Sample Cash Fund", type: "Money Market", assetManagerId: "m1" };
  const purchase = { _id: "pu1", purchaseDate: "2026-01-01", unitPrice: "1.00", units: "1000.12345678901234567890123456789", closingBalance: "1000.00" };
  const funding = { status: "confirmed", revision: 1 };
  const deposits = [], batches = [], legacy = [], audits = [];
  const deps = { AssetManagerFund: { findById: () => q(fund) }, PolicyFunding: { findOne: () => q(funding) },
    PolicyUnitPurchase: { findOne: () => q(purchase) }, PolicyMonthlyBatch: { find: () => q(batches) },
    PolicyMarketAdjustment: { find: () => q(legacy) }, PolicyInterestDeposit: { find: () => q(deposits) } };
  const compute = (date = "2026-02-01", amount = "12.34") => computeInterestDeposit({ ...deps, policy, fundId: "f1" },date,amount);
  const persist = async fn => {
    const r = await fn(); await new Promise(resolve => setImmediate(resolve));
    if (deposits.some(d => d.sequence === r.sequence || d.transactionDate === r.transactionDate)) throw Object.assign(new Error("duplicate"),{ code:11000 });
    const saved = { ...r, _id:`i${deposits.length+1}` }; deposits.push(saved); audits.push(saved); return saved;
  };
  const h = createInterestDepositHandlers({ ...deps, User, Organisation, requireRootOrgAccess,
    getPolicy: () => ({ findOne: f => q(!f.status || f.status.$in.includes(policy.status) ? policy : null) }), persist });
  const call = async (name,user="root",body={},fundId="f1") => {
    const res = { code:200, body:null, status(v) {this.code=v;return this;},json(v){this.body=v;return this;} };
    await h[name]({user:{userId:user},params:{policyId:"p1",fundId},body,headers:{}},res);return res;
  };
  return { ...deps, policy,fund,purchase,funding,deposits,batches,legacy,audits,compute,call };
}
test("Fixed Money Market price is exactly 1.00, other types retain any valid price", () => {
  assert.doesNotThrow(() => assertMoneyMarketPrice({type:"Money Market"},"1.000000"));
  assert.throws(() => assertMoneyMarketPrice({type:"Money Market"},"3.0798"),/1.00/);
  assert.doesNotThrow(() => assertMoneyMarketPrice({type:"Prudential"},"3.0798"));
});
test("Positive interest accepts cents and rejects invalid, zero and negative amounts", () => {
  assert.equal(validateAmount("12.34"),"12.34");
  for (const v of ["0","-1","1.001","NaN","1e2",12]) assert.throws(()=>validateAmount(v));
});
test("Units = interest / 1.00, preserving full holdings precision and separate closing balance",async()=>{
  const s=setup(); const p=await s.compute();
  assert.equal(p.unitPrice,"1.00"); assert.equal(p.addedUnits,"12.34");
  assert.equal(p.unitsHeldAfter,"1012.46345678901234567890123456789"); assert.equal(p.closingBalance,"1012.34");
  assert.equal(s.deposits.length,0); assert.equal(s.audits.length,0);
});
test("ACTIVE only; confirmed policy funding and initial purchase required",async()=>{
  const s=setup(); s.policy.status="APPROVED"; await assert.rejects(s.compute(),/Active/);
  s.policy.status="ACTIVE"; s.funding.status="awaiting"; await assert.rejects(s.compute(),/funding/);
  s.funding.status="confirmed"; s.PolicyUnitPurchase.findOne=()=>q(null); await assert.rejects(s.compute(),/purchased/);
});
test("Active client or saved form status cannot activate an APPROVED policy for interest",async()=>{
  const s=setup(); s.policy.status="APPROVED";
  s.policy.clientStatus="ACTIVE"; s.policy.form.status="ACTIVE"; s.policy.form.policyStatus="ACTIVE";
  const before=JSON.stringify(s.policy);
  const listed=await s.call("list");
  assert.equal(listed.code,200); assert.equal(listed.body.policyStatus,"APPROVED");
  assert.equal(listed.body.eligible,false); assert.equal(listed.body.canAddInterest,false);
  const preview=await s.call("preview","root",{transactionDate:"2026-02-01",interestAmount:"12.34"});
  assert.equal(preview.code,409); assert.equal(preview.body.code,"NOT_ELIGIBLE");
  assert.equal(JSON.stringify(s.policy),before); assert.equal(s.deposits.length,0);
});
test("Stored ACTIVE policy remains eligible despite contradictory client or form status",async()=>{
  const s=setup(); s.policy.clientStatus="INACTIVE"; s.policy.form.status="APPROVED";
  const before=JSON.stringify(s.policy);
  const listed=await s.call("list");
  assert.equal(listed.body.policyStatus,"ACTIVE"); assert.equal(listed.body.eligible,true);
  assert.equal(listed.body.canAddInterest,true);
  const preview=await s.call("preview","super",{transactionDate:"2026-02-01",interestAmount:"12.34"});
  assert.equal(preview.code,200); assert.equal(preview.body.addedUnits,"12.34");
  assert.equal(JSON.stringify(s.policy),before); assert.equal(s.deposits.length,0);
});
test("Confirmation rechecks stored policy status after an Active preview",async()=>{
  const s=setup(); const preview=await s.compute(); s.policy.status="APPROVED";
  const confirmed=await s.call("confirm","root",{...preview,confirmed:true});
  assert.equal(confirmed.code,409); assert.equal(confirmed.body.code,"NOT_ELIGIBLE");
  assert.equal(s.deposits.length,0); assert.equal(s.audits.length,0);
});
test("Fund ownership and authoritative type checked, not names",async()=>{
  const s=setup(); s.fund.type="Prudential"; await assert.rejects(s.compute(),/Money Market/);
  s.fund.type="Money Market"; s.fund.assetManagerId="other";await assert.rejects(s.compute(),/ownership/);
  s.policy.form.selectedFunds="[]";await assert.rejects(s.compute(),/not part/);
});
for(const role of ["root","super"]) test(`${role} previews and confirms; original history is unchanged`,async()=>{
  const s=setup(); const before=JSON.stringify([s.policy,s.purchase,s.funding]);
  const p=await s.call("preview",role,{transactionDate:"2026-02-01",interestAmount:"12.34"}); assert.equal(p.code,200);
  const r=await s.call("confirm",role,{...p.body,confirmed:true}); assert.equal(r.code,201);
  assert.equal(s.deposits.length,1);assert.equal(s.audits.length,1);assert.equal(r.body.authorisedBy.id,role);
  assert.equal(JSON.stringify([s.policy,s.purchase,s.funding]),before);
});
for(const role of ["advisor","external"])test(`${role} cannot preview or confirm interest`,async()=>{
  const s=setup(); assert.equal((await s.call("preview",role)).code,403);assert.equal((await s.call("confirm",role,{confirmed:true})).code,403);
  assert.equal(s.deposits.length,0);
});
test("Advisor can read stored interest but cannot add it",async()=>{
  const s=setup();const p=await s.compute();await s.call("confirm","root",{...p,confirmed:true});
  const r=await s.call("list","advisor");assert.equal(r.code,200);assert.equal(r.body.canAddInterest,false);assert.equal(r.body.records.length,1);
});
test("Checkbox, bad date, stale preview and legacy non-1.00 price block writes",async()=>{
  const s=setup();const p=await s.compute();assert.equal((await s.call("confirm","root",p)).code,400);
  assert.equal((await s.call("preview","root",{transactionDate:"bad",interestAmount:"1"})).code,400);
  assert.equal((await s.call("confirm","root",{...p,inputHash:"stale",confirmed:true})).code,409);
  s.purchase.unitPrice="2";await assert.rejects(s.compute(),/1.00/);assert.equal(s.deposits.length,0);
});
test("Concurrent confirmations and same-date duplicates yield one transaction",async()=>{
  const s=setup();const p=await s.compute();
  const r=await Promise.all([s.call("confirm","root",{...p,confirmed:true}),s.call("confirm","super",{...p,confirmed:true})]);
  assert.deepEqual(r.map(x=>x.code).sort(),[201,409]); assert.equal(s.deposits.length,1); assert.equal(s.audits.length,1);
  await assert.rejects(s.compute(),/already/);await assert.rejects(s.compute("2026-01-01"),/after/);
});
test("Different-date concurrent interest cannot both use the same opening balance",async()=>{
  const s=setup(); const a=await s.compute("2026-02-01","1.11"), b=await s.compute("2026-03-01","2.22");
  const r=await Promise.all([s.call("confirm","root",{...a,confirmed:true}),s.call("confirm","super",{...b,confirmed:true})]);
  assert.deepEqual(r.map(x=>x.code).sort(),[201,409]);assert.equal(s.deposits.length,1);
});
test("Sequential interest adds unit movements once, including old funeral deductions",async()=>{
  const s=setup();s.batches.push({_id:"b1",valuationDate:"2026-01-15",sequence:1,newUnitPrice:"1.00",funeralUnits:"-2.5",unitsHeldAfter:"997.62345678901234567890123456789",rows:[{}, {}, {closingBalance:"990.00"}]});
  const p=await s.compute(); await s.call("confirm","root",{...p,confirmed:true});
  const second=await s.compute("2026-03-01","5.01");
  assert.equal(second.sequence,3); assert.equal(second.previousClosingBalance,"1002.34");assert.equal(second.closingBalance,"1007.35");
  assert.equal(second.unitsHeldAfter,"1014.97345678901234567890123456789");
});
test("Money Market cannot use monthly processing",async()=>{
  const s=setup();const r=await computeMonthlyBatch({...s,policy:s.policy,fundId:"f1",date:"2026-02-01"});
  assert.equal(r.error.code,"MONEY_MARKET_INTEREST_ONLY");
});

// Exercise the actual registration/persistence path with a transactional rollback stub.
test("Interest and audit are in the same transaction; audit failure rolls back interest",async()=>{
  const s=setup(); let staged=[], committed=[], audits=[];const routes={};
  const session={withTransaction:async fn=>{staged=[];try{await fn();committed.push(...staged);}catch(e){staged=[];throw e;}},endSession:async()=>{}};
  const Model={find:()=>q(committed),createIndexes:async()=>{},create:async docs=>{staged.push(...docs);return docs.map(d=>({toObject:()=>d}));}};
  const Head={createIndexes:async()=>{},findOneAndUpdate:async()=>{}};
  const mongoose={models:{PolicyInterestDeposit:Model,PolicyFundLedgerHead:Head},Types:{Decimal128:{fromString:v=>v},ObjectId:{isValid:()=>true}},startSession:async()=>session};
  registerInterestDeposits({...s,app:{get:(p,...f)=>routes[`GET ${p}`]=f.at(-1),post:(p,...f)=>routes[`POST ${p}`]=f.at(-1)},mongoose,authenticateToken:()=>{},User,Organisation,requireRootOrgAccess,
    getPolicy:()=>({findOne:()=>q(s.policy)}),AuditLog:{init:async()=>{},create:async()=>{throw new Error("audit unavailable");}}});
  const p=await s.compute();const res={code:200,status(v){this.code=v;return this;},json(v){this.body=v;}};
  await routes["POST /api/policies/:policyId/funds/:fundId/interest-deposits"]({user:{userId:"root"},params:{policyId:"p1",fundId:"f1"},body:{...p,confirmed:true},headers:{}},res);
  assert.equal(res.code,503);assert.equal(committed.length,0);assert.equal(audits.length,0);
});

test("Real persistence path stores Decimal128 interest and audit together after indexes",async()=>{
  const { Decimal128 } = require("bson");
  const s=setup(); const routes={}; let indexes=false, records=[], audit=[]; const session={};
  session.withTransaction=async fn=>{await fn();}; session.endSession=async()=>{};
  const Model={ find:()=>q(records),createIndexes:async()=>{indexes=true;}, create:async (docs,options)=>{
    assert.ok(indexes);assert.equal(options.session,session);
    records.push(...docs); return docs.map(d=>({toObject:()=>d}));
  }};
  const heads=[];const Head={createIndexes:async()=>{},findOneAndUpdate:async(f,u,o)=>{assert.equal(o.session,session);heads.push(u.$set);}};
  const mongoose={ models:{PolicyInterestDeposit:Model,PolicyFundLedgerHead:Head}, Types:{Decimal128,ObjectId:{isValid:()=>true}},startSession:async()=>session };
  registerInterestDeposits({...s,app:{get:(p,...f)=>routes[`GET ${p}`]=f.at(-1),post:(p,...f)=>routes[`POST ${p}`]=f.at(-1)},mongoose,authenticateToken:()=>{},User,Organisation,requireRootOrgAccess,
    getPolicy:()=>({findOne:()=>q(s.policy)}),AuditLog:{init:async()=>{},create:async(docs,options)=>{assert.equal(options.session,session);audit.push(...docs);}}});
  const p=await s.compute();const res={code:200,status(v){this.code=v;return this;},json(v){this.body=v;}};
  await routes["POST /api/policies/:policyId/funds/:fundId/interest-deposits"]({user:{userId:"root"},params:{policyId:"p1",fundId:"f1"},body:{...p,confirmed:true},headers:{}},res);
  assert.equal(res.code,201); assert.equal(records.length,1);assert.equal(audit.length,1);
  assert.equal(records[0].unitPrice.toString(),"1.00");assert.equal(records[0].interestAmount.toString(),"12.34");
  assert.equal(records[0].unitsHeldAfter.toString(),"1012.46345678901234567890123456789");
  assert.equal(heads.length,1);assert.equal(heads[0].sequence,1);assert.equal(audit[0].action,"INTEREST_ON_DEPOSIT_RECORDED");assert.equal(audit[0].metadata.previousTransaction,"purchase:pu1");
});