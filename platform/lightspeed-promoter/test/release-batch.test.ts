import assert from "node:assert/strict";
import test from "node:test";
import { selectRelease } from "../scripts/release-batch.mjs";

const a="a".repeat(40), b="b".repeat(40), c="c".repeat(40);
const fixture = {trigger:a, main:b, deployed:a, compare:async()=> "ahead", workflowUnchanged:async()=>true};
test("queued compatible releases select one current main snapshot", async()=>{
  assert.equal(await selectRelease(fixture),b);
  assert.equal(await selectRelease({...fixture,trigger:b}),b);
});
test("blind live identity can recover only from current main", async()=>{
  assert.equal(await selectRelease({...fixture,deployed:undefined}),b);
});
test("unrelated queued trigger refuses", async()=>{
  await assert.rejects(selectRelease({...fixture,compare:async()=> "diverged"}),/ancestor/);
});
test("changed workflow refuses stale runner plan", async()=>{
  await assert.rejects(selectRelease({...fixture,workflowUnchanged:async()=>false}),/definition changed/);
});
test("newer live deployment cannot be rolled back", async()=>{
  await assert.rejects(selectRelease({...fixture,deployed:c,compare:async(x)=>x===c?"behind":"ahead"}),/overwrite/);
});
test("invalid commit identity refuses", async()=>{
  await assert.rejects(selectRelease({...fixture,main:"main"}),/identity/);
});
