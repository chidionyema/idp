import test from "node:test";
import assert from "node:assert/strict";
import {learnHeartbeat,normalizeHeartbeatInput,chainHeartbeatAtom,evaluateHeartbeats,GENESIS_HASH} from "../src/heartbeat-engine.mjs";
const base=1700000000000;
function stream(gaps=Array(24).fill(2), patch={}){
 let ts=base;
 return [0,...gaps].map((gap,i)=>{
  ts+=gap*60000;
  return {tempo_kind:"heartbeat",time:{ts,interval_s:60,low_time_confidence:false},identity:{entity_id:"fixture",source:"monitor"},
    capability:{contract:"tempo.heartbeat.v1"},state:{commit_sha:"a".repeat(40),declared_silence:null},cost:{latency_ms:100+i},...patch};
 });
}
test("baseline and uncertainty remain descriptive, even with regular arrivals",()=>{
 const rows=stream(Array(24).fill(1)),now=rows.at(-1).time.ts;
 const r=learnHeartbeat(rows,now,true);
 assert.equal(r.state,"declared_cadence_baseline");
 assert.equal(r.observations,24);
 assert.equal(r.historical_gap_p90_ms,60000);
 assert.equal(r.scope,"receipt_cadence_not_service_availability");
 assert.equal(r.authority,"advisory_only");
 assert.ok(r.reported_latency_p90_ms>100);
});
test("nonconstant alternating lag learns AR dynamics against two baselines",()=>{
 const rows=stream(Array.from({length:28},(_,i)=>i%2?3:1));
 const now=rows.at(-1).time.ts;
 const r=learnHeartbeat(rows,now,true);
 assert.equal(r.state,"validated_cadence_model");
 assert.equal(r.model,"ar1");
 assert.equal(r.predicted_next_receipt_ms,now+60000);
 assert.equal(r.holdout_mae_ratio,0);
 assert.ok(r.holdout_mae_ratio<r.persistence_mae_ratio);
});
test("out-of-regime holdout cannot promote the model",()=>{
 const gaps=Array.from({length:28},(_,i)=>i<24?(i%2?3:1):1);
 const rows=stream(gaps);
 assert.equal(learnHeartbeat(rows,rows.at(-1).time.ts,true).state,"declared_cadence_baseline");
});
test("chain failure, missing data, stale stream and mixed source abstain",()=>{
 const rows=stream(),now=rows.at(-1).time.ts;
 assert.equal(learnHeartbeat(rows,now,false).state,"unknown");
 assert.equal(learnHeartbeat([],now,true).state,"unknown");
 assert.equal(learnHeartbeat(rows,now+121000,true).state,"unknown");
 assert.equal(learnHeartbeat(rows.slice(0,5),now,true).state,"unknown");
 const copy=rows.map((x,i)=>i===rows.length-1?{...x,identity:{...x.identity,source:"other"}}:x);
 assert.equal(learnHeartbeat(copy,now,true).state,"unknown");
 const changed=rows.map((x,i)=>i===rows.length-1?{...x,state:{...x.state,commit_sha:"b".repeat(40)}}:x);
 assert.equal(learnHeartbeat(changed,now,true).state,"unknown");
 const silence=rows.map((x,i)=>i===rows.length-1?{...x,state:{...x.state,declared_silence:"snoozed"}}:x);
 assert.equal(learnHeartbeat(silence,now,true).state,"unknown");
});
test("receipt gap anomaly is not an authority mutation and absent latency remains unknown",()=>{
 const rows=stream(Array(24).fill(1),{cost:{latency_ms:null}});
 const now=rows.at(-1).time.ts+100000;
 const r=learnHeartbeat(rows,now,true);
 assert.equal(r.robust_gap_anomaly,true);
 assert.equal(r.reported_latency_p90_ms,null);
 assert.equal(r.authority,"advisory_only");
});
test("actual heartbeat fold exposes the learned stream while preserving liveness and authority",async()=>{
 const id="edge:learning-fixture";
 let prev=GENESIS_HASH,atoms=[],ts=base;
 for(let i=0;i<29;i++){
   ts+=i%2?60000:180000;
   const norm=normalizeHeartbeatInput({entity_id:id,source:"monitor",interval_s:60,commit_sha:"a".repeat(40),authority_granted:"U1"},ts);
   assert.equal(norm.ok,true);
   const atom=await chainHeartbeatAtom(norm.atomCore,prev,i+1);
   atoms.push(atom);prev=atom.atom_hash;
 }
 const report=await evaluateHeartbeats({[id]:atoms},ts);
 const row=report.entities.find(x=>x.entity_id===id);
 assert.equal(row.liveness,"alive");assert.equal(row.authority_effective,"U1");
 assert.equal(row.learning.state,"validated_cadence_model");
 assert.equal(report.learning_coverage.validated,1);
 atoms[0].cost.latency_ms=999;
 const broken=await evaluateHeartbeats({[id]:atoms},ts);
 assert.equal(broken.entities.find(x=>x.entity_id===id).learning.state,"unknown");
});
