import test from "node:test";
import assert from "node:assert/strict";
import {evaluateContinuity,superviseEstate,deriveEstateStateFromSnapshot} from "../src/control-theory.mjs";
const now=1700000000000;
const group=(id,cap,domains=[])=>({id,capacity_lower:cap,reserved:0,domains,observed_at_ms:now});
const pool=(id,g,cap,domains)=>({id,group_id:g,capacity_lower:cap,reserved:0,domains,ready:true,observed_at_ms:now});
const service=(id,minimum,desired,eligible_pools)=>({id,minimum,desired,eligible_pools});
function fixture(){
 return {schema:"meridian.continuity.capacity.v1",capacity_unit:"normalised-slots",
 groups:[group("g1",10),group("g2",10)],
 pools:[pool("a","g1",10,["region-a"]),pool("b","g2",10,["region-b"])],
 services:[service("control",6,6,["a","b"]),service("delivery",4,8,["a","b"])]};
}
test("nominal full demand and essential N-1 are separately evaluated",()=>{
 const r=evaluateContinuity(fixture(),now);
 assert.equal(r.state,"MODEL_ESSENTIAL_ONLY_FEASIBLE");
 assert.equal(r.scenarios[0].full.served,14);
 assert.equal(r.essential_n_minus_one_feasible,true);
 assert.equal(r.full_n_minus_one_feasible,false);
 assert.equal(r.operational_certified,false);
 assert.equal(r.scenario_count,5);
});
test("two healthy providers sharing a common dependency do not establish continuity",()=>{
 const x=fixture();x.groups[0].domains=["identity"];x.groups[1].domains=["identity"];
 const r=evaluateContinuity(x,now);
 assert.equal(r.state,"N_MINUS_ONE_SHORTFALL");
 const fault=r.scenarios.find(x=>x.failure.id==="identity");
 assert.equal(fault.essential.served,0);
 assert.equal(fault.essential_shortfall,10);
});
test("shared quota and reserved capacity cannot be counted twice",()=>{
 const x=fixture();x.pools[1].group_id="g1";x.groups[0].capacity_lower=11;x.groups[0].reserved=2;
 const r=evaluateContinuity(x,now);
 assert.equal(r.state,"NOMINAL_SHORTFALL");
 assert.equal(r.scenarios[0].essential.served,9);
});
test("residual flow finds reassignment instead of greedy starvation",()=>{
 const x=fixture();
 x.pools[0].capacity_lower=6;x.pools[1].capacity_lower=6;
 x.services=[service("a-flexible",6,6,["a","b"]),service("z-constrained",6,6,["a"])];
 const r=evaluateContinuity(x,now);
 assert.equal(r.scenarios[0].essential.served,12);
 assert.deepEqual(r.scenarios[0].essential.assignments.find(x=>x.service==="z-constrained").pools,[{pool:"a",units:6}]);
});
test("unknown inventory, stale observations, duplicates and foreign eligibility abstain",()=>{
 assert.equal(evaluateContinuity(null,now).state,"UNKNOWN");
 const x=fixture();x.pools[0].observed_at_ms=now-300001;
 assert.equal(evaluateContinuity(x,now).state,"UNKNOWN");
 const d=fixture();d.pools.push(d.pools[0]);
 assert.equal(evaluateContinuity(d,now).state,"UNKNOWN");
 const e=fixture();e.services[0].eligible_pools=["foreign"];
 assert.equal(evaluateContinuity(e,now).state,"UNKNOWN");
 const f=fixture();f.pools[0].observed_at_ms=now+1;
 assert.equal(evaluateContinuity(f,now).state,"UNKNOWN");
});
test("unready replacement never contributes capacity; full demand success is conditional",()=>{
 const x=fixture();x.pools[0].ready=false;
 assert.equal(evaluateContinuity(x,now).essential_n_minus_one_feasible,false);
 const y=fixture();for(const p of y.pools)p.capacity_lower=20;for(const g of y.groups)g.capacity_lower=20;
 const r=evaluateContinuity(y,now);
 assert.equal(r.state,"MODEL_FULL_DEMAND_FEASIBLE");
 assert.equal(r.authority,"simulation_only");
 assert.equal(r.operational_certified,false);
});
test("existing supervisor exposes continuity but does not manufacture operational authority",()=>{
 const snap={as_of:new Date(now).toISOString(),subjects:{"control:continuity":{status:"DIRECT",value:fixture()}}};
 const decision=superviseEstate(deriveEstateStateFromSnapshot(snap));
 assert.equal(decision.continuity.state,"MODEL_ESSENTIAL_ONLY_FEASIBLE");
 assert.equal(decision.continuity.operational_certified,false);
 assert.equal(decision.overall_status,"BLIND");
 snap.subjects["control:continuity"].status="BLIND";
 assert.equal(superviseEstate(deriveEstateStateFromSnapshot(snap)).continuity.state,"UNKNOWN");
});
