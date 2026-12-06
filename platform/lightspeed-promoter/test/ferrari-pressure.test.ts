import {test} from "node:test";
import assert from "node:assert/strict";
import {appendPressure,pressureForecast,checkIntelligence,LEARNING_VERSION} from "../src/queue-learning.mjs";
const sha=n=>n.toString(16).padStart(40,"0");
test("queue pressure trend outperforms persistence on rising and falling fixtures",()=>{
  const rows=Array.from({length:16},(_,i)=>({at:i,counts:[40+2*i,3,4]}));
  const p=pressureForecast(rows,15);
  assert.equal(p.state,"validated_trend");assert.equal(p.predictedRuns,97);assert.equal(p.oneStepMae,0);
  assert.equal(pressureForecast(rows.map((x,i)=>({...x,counts:[40-2*i,0,0]})),15).netRunsPerMinute,-2);
});
test("pressure rejects stale, gapped, sparse and invalid samples",()=>{
  const rows=Array.from({length:16},(_,i)=>({at:i,counts:[1,2,3]}));
  assert.equal(pressureForecast(rows,15).state,"persistence_baseline");
  assert.equal(pressureForecast(rows,30).state,"unknown");
  assert.equal(pressureForecast(rows.map(x=>({...x,at:x.at*20})),300).state,"unknown");
  assert.equal(pressureForecast(rows.slice(0,4),4).state,"unknown");
  assert.equal(appendPressure(rows,{at:16,counts:[NaN,0,0]}).length,16);
});
function history(){return Array.from({length:64},(_,i)=>({observation:{version:LEARNING_VERSION,base:sha(i+1),tip:sha(i+1000),heads:[sha(i+2000)],size:1,started:i*100,ended:i*100+5,label:"check_failure"},checks:[{name:"a",outcome:i%8?"failure":"success"},{name:"b",outcome:i%8?"success":"failure"},{name:"c",outcome:"unknown"}]}));}
test("check risk ranking validates on disjoint observations and prioritises unknown review",()=>{
  const r=checkIntelligence(history(),7000);
  assert.equal(r.state,"validated_shadow_ranking");assert.equal(r.ranking[0].name,"a");
  assert.equal(r.review[0].name,"c");assert.equal(r.review[0].known,0);
  assert.equal(r.families[0].classification,"recurring_check_symptom_not_root_cause");
  assert.equal(r.authority,"advisory_only_no_check_skipping");
});
test("ranker rejects duplicates, shared bases, future data and drift",()=>{
  const h=history();
  assert.equal(checkIntelligence(Array(64).fill(h[0]),7000).state,"unknown");
  assert.equal(checkIntelligence(h,10).state,"unknown");
  assert.equal(checkIntelligence(h.map(x=>({...x,observation:{...x.observation,base:sha(1)}})),7000).state,"unknown");
  const reversed=h.map((x,i)=>i<48?x:{...x,checks:x.checks.map(c=>({...c,outcome:c.outcome==="failure"?"success":c.outcome==="success"?"failure":"unknown"}))});
  assert.equal(checkIntelligence(reversed,7000).state,"baseline_retained");
});
