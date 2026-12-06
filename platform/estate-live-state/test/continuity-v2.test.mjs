import test from "node:test";
import assert from "node:assert/strict";
import {evaluateContinuityV2,survivalClock,continuityDecision,superviseEstate,deriveEstateStateFromSnapshot} from "../src/control-theory.mjs";
const now=1700000000000;
const v=(cpu,mem)=>({cpu,mem});
function fixture(){
 return {schema:"meridian.continuity.capacity.v2",dimensions:["cpu","mem"],
  groups:[{id:"quota",capacity:v(12,12),reserved:v(0,0),domains:[],observed_at_ms:now}],
  pools:["a","b","c"].map(id=>({id,groups:["quota"],capacity:v(6,6),reserved:v(0,0),domains:[id],ready:true,observed_at_ms:now})),
  services:[{id:"control",minimum:2,desired:2,per_unit:v(2,1),eligible_pools:["a","b","c"]},
   {id:"data",minimum:2,desired:2,per_unit:v(1,2),eligible_pools:["a","b","c"]}]};
}
test("multi-resource placement preserves simultaneous demand under individual faults",()=>{
 const r=evaluateContinuityV2(fixture(),now);
 assert.equal(r.state,"MODEL_FULL_DEMAND_FEASIBLE");assert.equal(r.essential_feasible,true);
 assert.equal(r.operational_certified,false);
 for(const s of r.scenarios){assert.equal(s.essential.placement.length,4);assert.ok(s.essential.placement.every(p=>s.survivors.includes(p.pool)));}
});
test("independent resource totals can look sufficient while no colocated placement exists",()=>{
 const x=fixture();x.pools[0].capacity=v(10,0);x.pools[1].capacity=v(0,10);x.pools[2].ready=false;
 assert.equal(evaluateContinuityV2(x,now).state,"NOMINAL_SHORTFALL");
});
test("overlapping quotas and common-cause dependencies are enforced",()=>{
 const x=fixture();x.groups.push({id:"shared-identity",capacity:v(5,12),reserved:v(0,0),domains:["identity"],observed_at_ms:now});
 x.pools.forEach(p=>p.groups.push("shared-identity"));
 assert.equal(evaluateContinuityV2(x,now).state,"NOMINAL_SHORTFALL");
 x.groups[1].capacity=v(12,12);
 const r=evaluateContinuityV2(x,now);
 assert.equal(r.state,"FAULT_SHORTFALL");
 assert.ok(r.failed_essential_scenarios.some(s=>s.id==="identity"));
});
test("compound failures and reservations reduce available capacity",()=>{
 const x=fixture();x.compound_faults=[{id:"double-loss",pools:["a","b"],domains:[]}];
 x.pools[2].reserved=v(1,1);
 const r=evaluateContinuityV2(x,now);
 assert.equal(r.state,"FAULT_SHORTFALL");
 assert.ok(r.failed_essential_scenarios.some(s=>s.id==="double-loss"));
});
test("invalid or stale inventory cannot supply a capacity claim",()=>{
 const x=fixture();x.pools[0].observed_at_ms=now-300001;
 assert.equal(evaluateContinuityV2(x,now).state,"UNKNOWN");
 const y=fixture();y.services[0].eligible_pools=["nonexistent"];
 assert.equal(evaluateContinuityV2(y,now).state,"UNKNOWN");
 const z=fixture();z.groups[0].reserved.cpu=99;
 assert.equal(evaluateContinuityV2(z,now).state,"UNKNOWN");
});
const bounds={observed_at_ms:now,failure_lower_ms:1800000,detect_upper_ms:60000,decide_upper_ms:60000,recover_upper_ms:720000};
test("survival clock subtracts evidence age and upper latency bounds",()=>{
 assert.equal(survivalClock(bounds,now).margin_ms,960000);
 assert.equal(survivalClock(bounds,now+60000).margin_ms,900000);
 assert.equal(survivalClock({...bounds,recover_upper_ms:1800000},now).state,"INTERVENTION_WINDOW_INSUFFICIENT");
 assert.equal(survivalClock({...bounds,failure_lower_ms:null},now).state,"UNKNOWN");
 assert.equal(survivalClock(bounds,now+300001).state,"UNKNOWN");
});
test("mandatory containment overrides capacity; ordinary withdrawal requires recovery evidence",()=>{
 const placement=evaluateContinuityV2(fixture(),now),clock=survivalClock(bounds,now);
 const x={unsafe:false,withdrawal:true,placement,clock,unsettled_effects:0};
 assert.equal(continuityDecision(x).state,"REVIEW_TRANSFER");
 assert.equal(continuityDecision({...x,unsafe:true,placement:null}).state,"CONTAIN_AND_RECONCILE");
 assert.equal(continuityDecision({...x,placement:null}).state,"PRESERVE");
 assert.equal(continuityDecision({...x,unsettled_effects:1}).state,"RECONCILE");
 assert.equal(continuityDecision({...x,independent_proofs:3}).authorises_effect,false);
});
test("existing state projection exposes capacity and survival without overriding safety",()=>{
 const snap={as_of:new Date(now).toISOString(),subjects:{"control:continuity":{status:"DIRECT",value:fixture()},"control:survival":{status:"DIRECT",value:bounds}}};
 const r=superviseEstate(deriveEstateStateFromSnapshot(snap));
 assert.equal(r.continuity.state,"MODEL_FULL_DEMAND_FEASIBLE");assert.equal(r.survival.margin_ms,960000);
 assert.equal(r.overall_status,"BLIND");assert.equal(r.continuity.operational_certified,false);
});
