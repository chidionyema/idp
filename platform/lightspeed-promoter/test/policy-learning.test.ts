import {test} from "node:test";
import assert from "node:assert/strict";
import {policyTournament,LEARNING_VERSION} from "../src/queue-learning.mjs";
const sha=n=>n.toString(16).padStart(40,"0");
function data(){
 return Array.from({length:96},(_,i)=>{
  const size=i%2===0?1:4,started=i*100;
  return {observation:{version:LEARNING_VERSION,base:sha(i+1),tip:sha(1000+i),
   heads:Array.from({length:size},(_,j)=>sha(10000+i*10+j)),size,started,ended:started+(size===1?1:25),
   label:size===1||i%8===1?"landed":"check_failure"}};
 });
}
test("bounded RL and evolutionary policies run on a learned transition simulator",()=>{
 const r=policyTournament(data(),10000,16);
 assert.equal(r.state,"simulated_tournament");
 assert.deepEqual(r.supported,[1,4]);
 assert.equal(r.results.length,3);
 assert.equal(r.authority,"simulation_only");
 assert.equal(r.productionPolicyChanged,false);
 assert.ok(r.results.every(x=>r.supported.includes(x.firstAction)&&x.holdout.landed<=16&&x.holdout.minutes>=0));
 assert.ok(r.results.find(x=>x.id==="evolutionary_simulated").train.utility>=r.results[0].train.utility);
});
test("policy tournament deterministic and nonmutating",()=>{
 const h=data(),before=JSON.stringify(h);
 assert.deepEqual(policyTournament(h,10000,20),policyTournament(h,10000,20));
 assert.equal(JSON.stringify(h),before);
});
test("no fabricated action support or cross-group learning",()=>{
 const h=data();
 assert.equal(policyTournament(h,10000,1).state,"unknown");
 assert.equal(policyTournament(h,10000,16,1).state,"unknown");
 assert.equal(policyTournament(h,10000,16,9).state,"unknown");
 assert.equal(policyTournament(h,0,16).state,"unknown");
 assert.equal(policyTournament(h.map(x=>({observation:{...x.observation,base:sha(1)}})),10000,16).state,"unknown");
 assert.equal(policyTournament(Array(96).fill(h[0]),10000,16).state,"unknown");
 assert.equal(policyTournament(h.map(x=>({observation:{...x.observation,label:"censored"}})),10000,16).state,"unknown");
});
test("holdout reversal does not change train policy selection",()=>{
 const h=data(),original=policyTournament(h,10000,16);
 const changed=h.map((x,i)=>i<72?x:{observation:{...x.observation,label:x.observation.size===4?"landed":"check_failure"}});
 const r=policyTournament(changed,10000,16);
 assert.equal(r.trainSelected,original.trainSelected);
 assert.deepEqual(r.results.map(x=>x.train),original.results.map(x=>x.train));
 assert.ok(JSON.stringify(r.results.map(x=>x.holdout))!==JSON.stringify(original.results.map(x=>x.holdout)));
});
