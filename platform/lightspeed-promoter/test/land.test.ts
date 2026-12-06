// idp#9210: the driver certifies only an exact head that is green on every required check and
// already contains live main; everything else waits or is skipped with its reason.
import assert from "node:assert/strict";
import test from "node:test";

import { judge, requiredContexts, refreshEligibility, guardedRefresh, deliveryExitCode, refreshBudget } from "../scripts/land.mjs";

const REQ = new Set(["ci-success", "bdd"]);
const ok = (name: string) => ({ name, status: "completed", conclusion: "success", started_at: "2026-12-04T06:00:00Z" });
const PR = { draft: false, labels: [], base: { ref: "main" } };
const CURRENT = { status: "ahead", behind_by: 0 };

test("L01 the required set is the ruleset's own", () => {
  const req = requiredContexts();
  for (const n of ["fast-gate / fast-gate", "bdd", "ci-success", "portal-app"]) assert.ok(req.has(n), n);
});

test("L02 green and current is READY", () => {
  assert.equal(judge(PR, [ok("ci-success"), ok("bdd")], CURRENT, REQ)[0], "READY");
});

test("L03 only green behind-main heads may refresh; a running or red head never does", () => {
  const behind = { status: "diverged", behind_by: 3 };
  const [v, why] = judge(PR, [ok("ci-success"), ok("bdd")], behind, REQ);
  assert.equal(v, "REFRESH");
  assert.match(why, /behind main by 3/);
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), conclusion: "failure" }], behind, REQ)[0], "SKIP", "red is not proof of a stale-base cause");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), status: "in_progress", conclusion: null }], behind, REQ)[0], "WAIT");
});

test("L04 a missing, running or red required check never certifies", () => {
  assert.equal(judge(PR, [ok("ci-success")], CURRENT, REQ)[0], "WAIT");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), status: "in_progress", conclusion: null }], CURRENT, REQ)[0], "WAIT");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), conclusion: "failure" }], CURRENT, REQ)[0], "SKIP");
});

test("L05 the newest run of a check decides, not an older green one", () => {
  const old = { ...ok("bdd"), started_at: "2026-12-04T05:00:00Z" };
  const newer = { ...ok("bdd"), conclusion: "failure", started_at: "2026-12-04T06:30:00Z" };
  assert.equal(judge(PR, [ok("ci-success"), old, newer], CURRENT, REQ)[0], "SKIP");
});

test("L06 drafts, held labels and other bases are skipped", () => {
  assert.equal(judge({ ...PR, draft: true }, [], CURRENT, REQ)[0], "SKIP");
  assert.equal(judge({ ...PR, labels: [{ name: "hold" }] }, [], CURRENT, REQ)[0], "SKIP");
  assert.equal(judge({ ...PR, base: { ref: "release/x" } }, [], CURRENT, REQ)[0], "SKIP");
});

const EXACT = { ...PR, head: {sha:"head"}, base: {ref:"main",sha:"base"}, mergeable:true, mergeable_state:"clean" };
test("L07 deterministic conflict never spends a refresh request", async () => {
  for (const detail of [{...EXACT,mergeable:false}, {...EXACT,mergeable_state:"dirty"}]) {
    let writes=0;
    const r=await guardedRefresh({head:"head",main:"base",read:async()=>detail,update:async()=>{writes++;return {status:202};}});
    assert.equal(r.verdict,"CONFLICT");
    assert.equal(writes,0);
    assert.equal(r.accepted,false);
  }
});
test("L08 only exact, eligible head/base may refresh or certify", () => {
  for (const [detail,expected] of [
    [{...EXACT,head:{sha:"other"}},"STALE"],
    [{...EXACT,base:{ref:"main",sha:"other"}},"STALE"],
    [{...EXACT,mergeable:null},"WAIT"],
    [{...EXACT,draft:true},"SKIP"],
    [{...EXACT,labels:[{name:"hold"}]},"SKIP"],
    [EXACT,"ELIGIBLE"],
  ]) assert.equal(refreshEligibility(detail,"head","base")[0],expected);
});
test("L09 only HTTP 202 spends accepted refresh capacity; 422 is reconciled with exact readback",async()=>{
  for (const [status,after,expected] of [
    [202,EXACT,"REFRESH"],
    [422,{...EXACT,mergeable:false},"CONFLICT"],
    [422,{...EXACT,head:{sha:"new"}},"STALE"],
    [422,EXACT,"REFUSED"],
    [403,EXACT,"REFUSED"],
    [500,EXACT,"REFUSED"],
    [200,EXACT,"REFUSED"],
  ]) {
    let reads=0,writes=0;
    const out=await guardedRefresh({head:"head",main:"base",read:async()=>++reads===1?EXACT:after,update:async(h)=>{assert.equal(h,"head");writes++;return {status};}});
    assert.equal(out.verdict,expected);
    assert.equal(out.accepted,status===202);
    assert.equal(writes,1);
    assert.equal(reads,status===422?2:1);
  }
});
test("L10 a conflict or blind read cannot be reported as successful delivery",()=>{
  assert.equal(deliveryExitCode(0,0),0);
  assert.equal(deliveryExitCode(1,0),1);
  assert.equal(deliveryExitCode(0,1),2);
  assert.equal(deliveryExitCode(2,1),2);
});

test("L11 saturation and blind capacity readings do not create refresh work", () => {
  assert.equal(refreshBudget(111, 21, 13), 0);
  assert.equal(refreshBudget(23, 0, 1), 0);
  assert.equal(refreshBudget(0, 0, 23), 1);
  assert.equal(refreshBudget(0, 0, 0), 1);
  for (const n of [undefined, NaN, -1, 0.5, Infinity]) assert.equal(refreshBudget(n, 0, 0), 0);
});
test("L12 incomplete stale head cannot manufacture a new CI run", () => {
  const behind = { status: "diverged", behind_by: 3 };
  assert.equal(judge(PR, [], behind, REQ)[0], "WAIT");
  assert.equal(judge(PR, [ok("ci-success")], behind, REQ)[0], "WAIT");
  assert.equal(judge(PR, [ok("ci-success"), { ...ok("bdd"), conclusion: "skipped" }], behind, REQ)[0], "SKIP");
});
