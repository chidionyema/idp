import { test } from "node:test";
import assert from "node:assert/strict";
import {chooseBatch,observation,LEARNING_VERSION} from "../src/queue-learning.mjs";
const sha=n=>n.toString(16).padStart(40,"0");
function fixture(){
  return Array.from({length:64},(_,i)=>{
    const size=i%2===0?2:8;
    const started=i*100;
    return {observation:{version:LEARNING_VERSION,base:sha(i+1),tip:sha(i+1000),
      heads:Array.from({length:size},(_,j)=>sha(10000+i*10+j)),size,started,
      ended:started+(size===2?3:40),label:size===2||i%8===1?"landed":"check_failure"}};
  });
}
test("cold start and legacy rows preserve fixed batch",()=>{
  assert.equal(chooseBatch([],99,8).size,8);
  assert.equal(chooseBatch([{outcome:"landed",size:2}],3,8).size,3);
  assert.equal(chooseBatch([],0,8).size,1);
});
test("classification distinguishes check failure from censoring",()=>{
  const b={base:sha(1),tip:sha(2),started:0,members:[["a",sha(3),sha(2)]]};
  assert.equal(observation(b,5,"red","ci-success=failure").label,"check_failure");
  for(const [outcome,reason] of [["red","ci-success=cancelled"],["timeout","ci-success=failure"],["land-refused",""],["main-moved",""],["member-changed",""]])
    assert.equal(observation(b,5,outcome,reason).label,"censored");
  assert.equal(observation(b,5,"landed").label,"landed");
});
test("learns supported batch size and regresses occupancy on a disjoint temporal holdout",()=>{
  const decision=chooseBatch(fixture(),40,8);
  assert.equal(decision.mode,"adaptive");
  assert.equal(decision.size,2);
  assert.ok(decision.validation.model.brier<decision.validation.baseline.brier);
  assert.ok(decision.validation.model.mae<decision.validation.baseline.mae);
  assert.ok(decision.candidates.every(x=>x.count>=4&&x.validationSupport>=2));
});
test("duplicates, censoring, overlapping groups and unsupported sizes refuse adaptation",()=>{
  const data=fixture();
  assert.equal(chooseBatch(Array(64).fill(data[0]),40,8).mode,"fixed");
  assert.equal(chooseBatch(data.map(x=>({observation:{...x.observation,label:"censored"}})),40,8).mode,"fixed");
  assert.equal(chooseBatch(data.map(x=>({observation:{...x.observation,base:sha(1)}})),40,8).mode,"fixed");
  assert.equal(chooseBatch(data.map(x=>({observation:{...x.observation,heads:Array(x.observation.size).fill(sha(1))}})),40,8).mode,"fixed");
  assert.equal(chooseBatch(data,40,7).size,7);
});
test("temporal reversal rejects the model",()=>{
  const data=fixture().map((x,i)=>i<48?x:{observation:{...x.observation,
    label:x.observation.size===8?"landed":"check_failure",
    ended:x.observation.started+(x.observation.size===8?3:40)}});
  assert.equal(chooseBatch(data,40,8).reason,"holdout failed");
});
test("deterministic, serialisable, bounded; never mutates input",()=>{
  const data=fixture(),before=JSON.stringify(data);
  assert.deepEqual(chooseBatch(data,40,8),chooseBatch(JSON.parse(before),40,8));
  for(let cap=1;cap<=8;cap++)assert.ok(chooseBatch(data,3,cap).size<=Math.min(3,cap));
  assert.equal(JSON.stringify(data),before);
});
