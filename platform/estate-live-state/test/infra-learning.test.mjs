import test from "node:test";
import assert from "node:assert/strict";
import {learnInfrastructure} from "../src/heartbeat-engine.mjs";
const start=1700000000000;
function fixture(){
 return Array.from({length:32},(_,i)=>{const failed=i%8>=4;return {tempo_kind:failed?"anomaly":"heartbeat",
 time:{ts:start+i*60000,interval_s:60,low_time_confidence:false},identity:{entity_id:"edge:fixture",source:"monitor"},
 capability:{contract:"tempo.http-probe.v1",http_status:failed?503:200,verdict:failed?"ANOMALY":"OK"},
 state:{commit_sha:"a".repeat(40),metrics:{resource_id:"volume:test",disk_free_mb:2000-i*20,disk_floor_mb:1300}}};});
}
const now=start+31*60000;
test("resource trend predicts a floor crossing on held-out observations",()=>{
 const x=learnInfrastructure(fixture(),now,true).resources.disk_free_mb;
 assert.equal(x.state,"validated_trend");assert.equal(x.ratePerMinute,-20);assert.equal(x.minutesToThreshold,4);assert.equal(x.holdoutMae,0);
});
test("missing measurements, unverified history and incompatible resource identity abstain",()=>{
 const h=fixture();
 assert.equal(learnInfrastructure(h,now,false).state,"unknown");
 assert.equal(learnInfrastructure(h,now+121000,true).state,"unknown");
 assert.equal(learnInfrastructure(h,now,true).resources.memory_available_mb.state,"unknown");
 const changed=h.map((x,i)=>i===31?{...x,state:{...x.state,metrics:{...x.state.metrics,resource_id:"other"}}}:x);
 assert.equal(learnInfrastructure(changed,now,true).resources.disk_free_mb.state,"unknown");
});
test("reversed trend fails holdout and cannot produce an extrapolated breach",()=>{
 const h=fixture().map((x,i)=>i<28?x:{...x,state:{...x.state,metrics:{...x.state.metrics,disk_free_mb:1440+(i-27)*20}}});
 const r=learnInfrastructure(h,now,true).resources.disk_free_mb;
 assert.equal(r.state,"baseline_retained");assert.equal(r.minutesToThreshold,null);
});
test("HTTP failure transitions learn without counting access refusals as healthy",()=>{
 const r=learnInfrastructure(fixture(),now,true).transport;
 assert.equal(r.state,"validated_transition_model");
 assert.ok(r.brier<r.baselineBrier);
 const h=fixture().map(x=>({...x,capability:{...x.capability,http_status:401}}));
 assert.equal(learnInfrastructure(h,now,true).transport.state,"unknown");
});
test("deterministic threshold breach remains visible even when history is insufficient",()=>{
 const h=fixture().slice(-1);h[0].state.metrics.disk_free_mb=100;
 const r=learnInfrastructure(h,now,true).resources.disk_free_mb;
 assert.equal(r.state,"unknown");assert.equal(r.actualThresholdBreach,true);
});
