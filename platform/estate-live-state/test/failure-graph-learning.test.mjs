import test from "node:test";
import assert from "node:assert/strict";
import {learnFailureGraph} from "../src/trace-spine.mjs";
const now=1700001000000;
const sha=n=>n.toString(16).padStart(40,"0");
function records(n=40) {
 const events=[];
 for(let i=0;i<n;i++){
  const head=sha(i+1),group=i%2?"b":"a";
  for(const step of ["build","verify"]){
   const id="f"+i+step,at=now-1000000+i*10000+(step==="build"?0:1000);
   events.push({id,source:"github-live",kind:"workflow.failed",entity:"run:"+id,t:{occurred:at,committed:at},value:{head_sha:head,workflow:".github/workflows/"+group+"-"+step+".yml"}});
   events.push({id:"i"+id,source:"generaliser",kind:"failure.investigation",t:{occurred:at+100,committed:at+100},links:[{rel:"evaluates",to:id}],value:{class:"workflow-run-failed",investigation:{located_at:{job:"job",step},dependency:{commit:head}}}});
  }
 }
 return events;
}
test("self-supervised masked failure graph improves on popularity on disjoint commit cohorts",()=>{
 const r=learnFailureGraph(records(),now);
 assert.equal(r.state,"validated_masked_link_ranking");
 assert.equal(r.commitCohorts,40);
 assert.equal(r.validation.maskedEdges,20);
 assert.equal(r.validation.mrr,1);
 assert.ok(r.validation.mrr>r.validation.baselineMrr);
 assert.equal(r.authority,"research_only");
 assert.ok(r.suggestions.every(x=>x.related.every(y=>y.sharedTrainingCommits>=2&&y.priorInvestigations.length>0)));
});
test("future and unlocated failures abstain; wrong ownership and missing links never train",()=>{
 const e=records();
 assert.equal(learnFailureGraph(e,now-2000000).state,"unknown");
 assert.equal(learnFailureGraph(e.filter(x=>x.kind==="workflow.failed"),now).state,"unknown");
 assert.equal(learnFailureGraph(e.map(x=>({...x,source:"untrusted"})),now).state,"unknown");
 assert.equal(learnFailureGraph(e.map(x=>x.kind==="failure.investigation"?{...x,links:[]}:x),now).state,"unknown");
});
test("same commit and repeated investigation observations do not inflate evidence",()=>{
 const e=records();
 assert.equal(learnFailureGraph([...e,...e],now).observations,80);
 assert.equal(learnFailureGraph(e.slice(0,16),now).state,"unknown");
 assert.equal(learnFailureGraph(e.map(x=>x.kind==="workflow.failed"?{...x,value:{...x.value,head_sha:sha(1)}}:x),now).state,"unknown");
});
test("holdout reversal rejects a historical association model",()=>{
 const e=records().map(x=>{
  if(x.kind!=="workflow.failed"||!x.id.endsWith("verify")||Number(x.id.slice(1,-6))<30)return x;
  const workflow=x.value.workflow.replace(/\/(a|b)-verify/,(_,g)=>"/"+(g==="a"?"b":"a")+"-verify");
  return {...x,value:{...x.value,workflow}};
 });
 assert.equal(learnFailureGraph(e,now).state,"baseline_retained");
});
