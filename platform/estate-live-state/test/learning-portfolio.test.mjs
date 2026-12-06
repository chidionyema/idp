import test from "node:test";
import assert from "node:assert/strict";
import {projectLearningPortfolio} from "../src/founder-ui.mjs";
import {historicalLearningReport} from "../../lightspeed-promoter/src/queue-learning.mjs";
const now=1700000000000;
test("all thirteen disciplines and every declared surface remain visible even with no telemetry",()=>{
 const p=projectLearningPortfolio(null,false,false,now);
 assert.equal(p.disciplineCount,13);assert.equal(new Set(p.disciplines.map(x=>x.id)).size,13);
 assert.ok(p.targetCount>=60);assert.equal(p.observedTargets,0);assert.equal(p.certifiedTargets,0);
 assert.ok(p.disciplines.every(d=>d.targets.every(t=>t.status==="UNOBSERVED")));
});
test("fresh matching learning observations do not self-certify",()=>{
 const key="learning:supervised:lightspeed";
 const r={status:"DIRECT",ts:now-1000,value:{schema:"meridian.learning.observation.v1",discipline:"supervised",surface:"lightspeed",observations:42,model_sha:"a".repeat(40),operational:true,certified:true}};
 const snap={subjects:{[key]:r}};
 const p=projectLearningPortfolio(snap,true,true,now);
 assert.equal(p.observedTargets,1);assert.equal(p.certifiedTargets,0);
 assert.equal(projectLearningPortfolio(snap,false,true,now).observedTargets,0);
 assert.equal(projectLearningPortfolio(snap,true,false,now).observedTargets,0);
 for(const delta of [{status:"BLIND"},{ts:now+100},{ts:now-10000000},{value:{...r.value,discipline:"graph"}}]){
  assert.equal(projectLearningPortfolio({subjects:{[key]:{...r,...delta}}},true,true,now).observedTargets,0);
 }
});
const sha=n=>n.toString(16).padStart(40,"0");
function data(){
 return Array.from({length:160},(_,i)=>{
  const path=i%2===0?".github/workflows/a.yml":".github/workflows/b.yml";
  const t=now-200000000+i*1000000;
  return {id:i+1,path,head_branch:"main",event:"push",run_attempt:1,status:"completed",head_sha:sha(i+1),
   conclusion:i%2===0?"success":"failure",created_at:new Date(t).toISOString(),run_started_at:new Date(t+1000).toISOString(),
   updated_at:new Date(t+1000+(i%2===0?2:8)*60000).toISOString()};
 });
}
test("historical model evaluates classification and duration against holdout baselines",()=>{
 const r=historicalLearningReport(data(),now);
 assert.equal(r.state,"evaluated_research");assert.equal(r.models.length,2);
 assert.ok(r.models.every(m=>m.classifier.beatsBaseline&&m.regression.beatsBaseline));
 assert.equal(r.authority,"research_only");assert.equal(r.observed,160);
});
test("cancelled, stale, non-main and same-head rows cannot fabricate learning evidence",()=>{
 const rows=data();
 const cancelled=historicalLearningReport(rows.map(r=>({...r,conclusion:"cancelled"})),now);
 assert.equal(cancelled.state,"unknown");assert.equal(cancelled.outcomes.cancelled,160);assert.equal(cancelled.eligibleRows,0);
 assert.equal(historicalLearningReport(rows.map(r=>({...r,head_sha:sha(1)})),now).state,"unknown");
 assert.equal(historicalLearningReport(rows,now-300000000).state,"unknown");
 assert.equal(historicalLearningReport(rows.map(r=>({...r,head_branch:"other"})),now).state,"unknown");
});
test("conflicting duplicated run identity is excluded, not treated as another example",()=>{
 const rows=data();const r=historicalLearningReport([...rows,{...rows[0],conclusion:"failure"}],now);
 assert.equal(r.conflictingIds,1);assert.equal(r.observed,159);assert.equal(r.duplicates,1);
});
