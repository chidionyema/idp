import test from "node:test";
import assert from "node:assert/strict";
import { scopeAllows, reserveBeforeEffect, settleEffect } from "../src/pre-effect-fence.mjs";
class SerialKv {
  constructor() { this.data = new Map(); this.tail = Promise.resolve(); }
  transaction(fn) {
    const next = this.tail.then(async () => {
      const draft = new Map([...this.data].map(([k,v]) => [k, JSON.parse(JSON.stringify(v))]));
      const out = await fn({ get: async k => draft.get(k), put: async(k,v) => draft.set(k,v) });
      this.data = draft; return out;
    });
    this.tail = next.catch(() => {}); return next;
  }
}
const now = 1000, hash = "a".repeat(64);
const authority = { principalId: "otto", grantId: "g1", tenantId: "meridian", namespace: "spine:ring1", status: "ACTIVE", scopes: ["/v1/act"], revision: 1, expiresAtMs: 2000 };
const request = { leaseId: "l1", instructionId: "i1", operation: "/v1/act", requestDigest: hash, idempotencyKey: "idem1" };
function fixture() {
  const store = new SerialKv();
  store.data.set("budget:meridian", { ceiling: 10, spent: 0, reserved: 0 });
  for (const leaseId of ["l1","l2"]) store.data.set("lease:"+leaseId, { ...authority, instructionId: request.instructionId, operation: request.operation, requestDigest: hash, maxCost: 10, status: "ACTIVE" });
  return store;
}
test("scope matches exact canonical endpoint, never prefix or wildcard", () => {
  assert.equal(scopeAllows(["/v1/act"],"/v1/act"),true);
  for (const t of ["/v1/act-admin","/v1/act/batch","/v1//act","/v1/act/","/v1/act?x","/v1/%61ct"]) assert.equal(scopeAllows(["/v1/act"],t),false);
  assert.equal(scopeAllows(["/v1/**"],"/v1/act"),false);
});
test("concurrent tenant reservations cannot overspend", async () => {
  const s=fixture();
  const results=await Promise.allSettled([reserveBeforeEffect(s,authority,request,6,now),reserveBeforeEffect(s,authority,{...request,leaseId:"l2"},6,now)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(results.filter(r=>r.status==="rejected").length,1);
  assert.equal(s.data.get("budget:meridian").reserved,6);
});
test("eight concurrent duplicates admit one effect", async () => {
  const s=fixture();
  const results=await Promise.allSettled(Array.from({length:8},()=>reserveBeforeEffect(s,authority,request,2,now)));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(s.data.get("budget:meridian").reserved,2);
});
test("authority, intent, revision, expiry and invalid costs fail closed", async () => {
  const s=fixture();
  for(const a of [{...authority,principalId:"other"},{...authority,grantId:"g2"},{...authority,namespace:"venture:ring1"},{...authority,status:"REVOKED"},{...authority,revision:2},{...authority,expiresAtMs:now},{...authority,scopes:["/v1/act-admin"]}]) await assert.rejects(()=>reserveBeforeEffect(s,a,request,2,now));
  for(const req of [{...request,instructionId:"other"},{...request,requestDigest:"b".repeat(64)},{...request,operation:"/v1/search"},{...request,idempotencyKey:""},{...request,leaseId:"missing"}]) await assert.rejects(()=>reserveBeforeEffect(s,authority,req,2,now));
  for(const value of [-1,NaN,Infinity,1.5,11,Number.MAX_SAFE_INTEGER+1]) await assert.rejects(()=>reserveBeforeEffect(s,authority,request,value,now));
  assert.deepEqual(s.data.get("budget:meridian"),{ceiling:10,spent:0,reserved:0});
});
test("settlement charges once and replay requires current authority",async()=>{
  const s=fixture(),r=await reserveBeforeEffect(s,authority,request,5,now);
  const outcome={kind:"PROVEN_COMPLETE",actualCost:3,receiptDigest:hash};
  await assert.rejects(()=>settleEffect(s,"meridian","l1",r.attempt+1,outcome),/SETTLEMENT_FENCE_MISMATCH/);
  assert.equal((await settleEffect(s,"meridian","l1",r.attempt,outcome)).status,"COMPLETED");
  assert.deepEqual(s.data.get("budget:meridian"),{ceiling:10,spent:3,reserved:0});
  assert.equal((await reserveBeforeEffect(s,authority,request,5,now)).replay,true);
  await assert.rejects(()=>reserveBeforeEffect(s,authority,{...request,idempotencyKey:"other"},5,now));
  await assert.rejects(()=>reserveBeforeEffect(s,{...authority,status:"REVOKED"},request,5,now));
  await assert.rejects(()=>settleEffect(s,"meridian","l1",r.attempt,outcome));
});
test("uncertain effect, overrun and invalid receipt keep the reservation",async()=>{
  for(const outcome of [{kind:"TIMEOUT"},{kind:"PROVEN_COMPLETE",actualCost:6,receiptDigest:hash},{kind:"PROVEN_COMPLETE",actualCost:1,receiptDigest:"fake"}]){
    const s=fixture(),r=await reserveBeforeEffect(s,authority,request,5,now);
    assert.equal((await settleEffect(s,"meridian","l1",r.attempt,outcome)).status,"RECOVERY_REQUIRED");
    assert.equal(s.data.get("budget:meridian").reserved,5);
    await assert.rejects(()=>reserveBeforeEffect(s,authority,request,5,now),/LEASE_ALREADY_FENCED/);
  }
});
