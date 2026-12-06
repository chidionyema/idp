import {test} from "node:test";
import assert from "node:assert/strict";
import {empiricalQuantile,wilson,competingRisk,queueForecast,releaseForecast,LEARNING_VERSION} from "../src/queue-learning.mjs";
const sha=n=>n.toString(16).padStart(40,"0");
test("uncertainty and quantile estimates are bounded",()=>{
  assert.equal(empiricalQuantile([10,2,4,8],.9),10);
  assert.equal(empiricalQuantile([10,2,4,8],.5),4);
  assert.equal(empiricalQuantile([NaN],.9),null);
  assert.equal(wilson(1,0),null);
  assert.ok(wilson(0,12).upper>0);
  assert.ok(wilson(12,12).lower<1);
  assert.ok(wilson(100,200).upper-wilson(100,200).lower<wilson(5,10).upper-wilson(5,10).lower);
});
test("competing exit never becomes successful verdict and open observation is censored",()=>{
  const r=competingRisk([{minutes:2,event:"competing"},{minutes:3,event:"verdict"},
    {minutes:4,event:"open"},{minutes:5,event:"verdict"}]);
  assert.equal(r.verdictP50,5);
  assert.equal(r.verdictP90,null);
  assert.equal(r.final.competing,.25);
  assert.equal(r.final.verdict,.75);
  assert.equal(competingRisk([{minutes:1,event:"success"}]),null);
});
function batchHistory(){
  return Array.from({length:32},(_,i)=>({observation:{version:LEARNING_VERSION,base:sha(i+1),
    tip:sha(i+100),heads:[sha(i+200),sha(i+300)],size:2,started:i*100,
    ended:i*100+(i<16?5:20),label:i<16?"landed":i%4===0?"censored":"check_failure"}}));
}
test("queue tail anomaly and drift are measured without inventing censored labels",()=>{
  const data=batchHistory();
  const x=queueForecast(data,4000,{started:3900,members:[[],[]]});
  assert.equal(x.state,"descriptive");
  assert.equal(x.censored,4);
  assert.equal(x.n,28);
  assert.equal(x.anomaly.aboveP90,true);
  assert.equal(x.drift.state,"shift_signal");
  assert.ok(x.risk.final.competing>0);
  assert.equal(queueForecast(data,4000,{started:3900,members:[[]]}).state,"unknown");
});
test("duplicate, future and malformed observations cannot inflate forecast",()=>{
  const data=batchHistory();
  assert.equal(queueForecast(Array(32).fill(data[0]),4000).state,"unknown");
  assert.equal(queueForecast(data,50).state,"unknown");
  assert.equal(queueForecast(data,NaN).state,"unknown");
});
const workflow=".github/workflows/browser-plane-release.yml";
function releases(){
  return Array.from({length:32},(_,i)=>({id:i+1,path:workflow,head_branch:"main",run_attempt:1,
    status:"completed",event:"push",head_sha:sha(i+1000),conclusion:i<24?"success":"failure",
    created_at:new Date(i*3600000).toISOString(),run_started_at:new Date(i*3600000+60000).toISOString(),
    updated_at:new Date(i*3600000+60000+(i<24?5:20)*60000).toISOString()}));
}
test("release risk predicts workflow result, not production health",()=>{
  const x=releaseForecast(releases(),{workflow,now:200000000,currentRunId:32,event:"push"});
  assert.equal(x.state,"descriptive");
  assert.equal(x.scope,"workflow_outcome_not_deployment_health");
  assert.equal(x.n,31);
  assert.equal(x.excluded,1);
  assert.equal(x.queueP90Minutes,1);
  assert.equal(x.drift.state,"shift_signal");
});
test("release cohort refuses unknowns, repeated attempts and other workflows",()=>{
  const rows=releases();
  for(const delta of [{run_attempt:2},{head_branch:"other"},{path:"other"},{conclusion:"cancelled"},
    {status:"queued"},{event:"workflow_dispatch"},{head_sha:"not-a-sha"}]){
    assert.equal(releaseForecast(rows.map(r=>({...r,...delta})),{workflow,now:200000000,event:"push"}).state,"unknown");
  }
  assert.equal(releaseForecast(rows,{workflow,now:0}).state,"unknown");
  assert.equal(releaseForecast(Array(32).fill(rows[0]),{workflow,now:200000000}).state,"unknown");
});
