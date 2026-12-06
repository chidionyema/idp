import test from "node:test";
import assert from "node:assert/strict";
import {recoverCancelledRelease,releaseDelta,preExecutionCancellation} from "../src/release-recovery.mjs";
const base="a".repeat(40),main="b".repeat(40);
const run={id:123,event:"push",status:"completed",conclusion:"cancelled",head_sha:main};
const comparison={status:"ahead",base_commit:{sha:base},merge_base_commit:{sha:base},behind_by:0,files:[{filename:"platform/estate-live-state/src/index.mjs",status:"modified"}]};
function rig({busy=false,conclusion="cancelled",ack=true,permission="write",partial=false}={}){
 const map=new Map(),storage={get:async k=>map.get(k),put:async(k,v)=>map.set(k,v),transaction:async fn=>fn(storage)};
 let dispatched=0;
 const gh={repo:"chidionyema/idp",rest:async(_method,path)=>{
  let data;
  if(path.includes("/git/ref/"))data={object:{sha:main}};
  else if(path.includes("/compare/"))data=comparison;
  else if(path.includes("/jobs?"))data={total_count:1,jobs:[{name:"release",status:"completed",conclusion:"cancelled",steps:partial?[{status:"completed",conclusion:"success"}]:[]}]};
  else if(path.includes("&status="))data={total_count:busy?1:0,workflow_runs:busy?[{id:2}]:[]};
  else data={workflow_runs:[{...run,conclusion}]};
  return {ok:true,data};
 },tokenPermissions:async()=>({ok:true,data:{actions:permission}}),dispatchWorkflow:async()=>{dispatched++;return {ok:ack}}};
 return {go:()=>recoverCancelledRelease({gh,storage,deployed:base,now:1800000000000}),count:()=>dispatched,map};
}
test("recover only cancelled unstarted release, intent survives uncertain acknowledgement",async()=>{
 const a=rig({ack:false});assert.equal((await a.go()).state,"DISPATCH_UNCONFIRMED");assert.equal((await a.go()).state,"RECOVERY_ALREADY_ATTEMPTED");assert.equal(a.count(),1);
 const b=rig();assert.equal((await b.go()).state,"DISPATCH_ACCEPTED");assert.equal((await b.go()).state,"RECOVERY_ALREADY_ATTEMPTED");assert.equal(b.count(),1);
});
test("do not dispatch into existing work, red execution, partial effects or missing permission",async()=>{
 for(const [opts,want] of [[{busy:true},"EXISTING_RELEASE_ACTIVE"],[{conclusion:"failure"},"RECOVERY_REQUIRES_CAUSAL_REPAIR"],[{partial:true},"RECOVERY_REQUIRES_EFFECT_RECONCILIATION"],[{permission:"read"},"REFUSED"]]){
  const r=rig(opts);assert.equal((await r.go()).state,want);assert.equal(r.count(),0);
 }
});
test("incomplete comparisons and renamed release files are handled conservatively",()=>{
 assert.equal(releaseDelta(comparison,base,main),true);
 assert.equal(releaseDelta({...comparison,files:Array(300).fill(comparison.files[0])},base,main),null);
 assert.equal(releaseDelta({...comparison,files:[{filename:"docs/new",status:"renamed",previous_filename:"platform/estate-live-state/old"}]},base,main),true);
 assert.equal(releaseDelta({...comparison,files:[{filename:"docs/new",status:"renamed"}]},base,main),null);
 assert.equal(releaseDelta({...comparison,files:[{filename:"docs/new",status:"modified"}]},base,main),false);
});
