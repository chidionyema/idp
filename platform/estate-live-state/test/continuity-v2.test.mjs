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

function healthyState(){
 return {intent:{u_prev:3,n_accepted:2,s_settled:1,c_cancelled:1,u_actual:3},
 knowledge:{freshness_ratio:1,blind_fraction:0,contradiction_count:0},
 workforce:{fit_lanes:3},resources:{disk_free_mb:5000,disk_delta_mb_per_min:0,swap_used_mb:200,swap_delta_mb_per_min:0,load_1m:2,active_heavy_sessions:1},
 cloud_provider_count:2,delivery:{prev_defect_potential:10,curr_defect_potential:7,min_lyapunov_drop:1,arrival_rate_per_hr:4,certifier_service_rate_per_hr:8},
 economics:{budget_remaining_minor:5000,billing_class_collisions:0},attention:{pending_founder_interrupts:0,max_founder_interrupts:3},
 continuity:fixture(),survival:bounds,continuity_at_ms:now};
}
test("seven-domain supervisor cannot be SAFE with absent or stale survival evidence",()=>{
 const x=healthyState();
 assert.equal(superviseEstate(x).overall_status,"SAFE");
 assert.equal(superviseEstate({...x,survival:null}).overall_status,"BLIND");
 assert.equal(superviseEstate({...x,continuity:null}).overall_status,"BLIND");
 assert.equal(superviseEstate({...x,continuity_at_ms:now+300001}).overall_status,"BLIND");
});
test("modelled continuity and survival shortfall are surfaced without authorising actuation",()=>{
 const x=healthyState();x.continuity.pools[0].ready=false;x.continuity.pools[1].ready=false;
 const r=superviseEstate(x);
 assert.equal(r.overall_status,"INTERVENE");
 assert.equal(r.directives.length,7);
 assert.equal(r.directives.find(d=>d.domain==="Infrastructure").continuity_model.operational_certified,false);
 assert.equal(superviseEstate({...healthyState(),survival:{...bounds,recover_upper_ms:1800000}}).overall_status,"INTERVENE");
});
test("favourable continuity cannot override deterministic host breach",()=>{
 const x=healthyState();x.resources.disk_free_mb=100;
 assert.equal(superviseEstate(x).overall_status,"BREACH");
});
const riskBase={schema:"meridian.continuity.joint-risk.v1",observed_at_ms:now,horizon_ms:3600000};
function jointRiskFixture(){
 const x=fixture();x.compound_faults=[{id:"double-loss",pools:["a","b"],domains:[]}];x.pools[2].reserved=v(1,1);
 x.risk={...riskBase,masses:[{kind:"nominal",id:"nominal",mass_ppb:999000000},{kind:"compound",id:"double-loss",mass_ppb:1000}]};return x;
}
test("rare joint fault risk retains unmodelled probability as worst-case uncertainty",()=>{
 const r=evaluateContinuityV2(jointRiskFixture(),now).risk;
 assert.equal(r.state,"CONDITIONAL_RISK_BOUNDS");assert.equal(r.essential_failure_lower,0.000001);
 assert.equal(r.essential_failure_upper,0.001);assert.equal(r.unmodelled_mass,0.000999);
 assert.equal(r.operational_certified,false);
});
test("invalid, stale, duplicate or unmodelled probability inputs cannot create a risk estimate",()=>{
 const x=jointRiskFixture();
 for(const masses of [[...x.risk.masses,x.risk.masses[0]],[{kind:"pool",id:"absent",mass_ppb:1}],[{kind:"nominal",id:"nominal",mass_ppb:1000000001}]]){
  assert.equal(evaluateContinuityV2({...x,risk:{...x.risk,masses}},now).risk.state,"UNKNOWN");
 }
 assert.equal(evaluateContinuityV2({...x,risk:{...x.risk,observed_at_ms:now-300001}},now).risk.state,"UNKNOWN");
 assert.equal(evaluateContinuityV2(fixture(),now).risk.essential_failure_upper,null);
});

function twinFixture(){
 const x=fixture();
 x.risk={...riskBase,masses:[{kind:"nominal",id:"nominal",mass_ppb:999999000},{kind:"pool",id:"a",mass_ppb:1000}]};
 const rows=Array.from({length:8},(_,i)=>({evidence_id:"e"+i,failure_ms:100,detect_ms:10,decide_ms:10,fence_ms:10,
  substitute_ms:i<4?60:20,verify_ms:10,recovered:true}));
 x.recovery_timing={schema:"meridian.continuity.recovery-timing.v1",observed_at_ms:now,seed:42,draws_per_stratum:256,strata:[{kind:"pool",id:"a",rows}]};
 return x;
}
test("rare one-per-million fault is sampled and exact benchmark retained",()=>{
 const x=twinFixture(),r=evaluateContinuityV2(x,now).twin;
 assert.equal(r.state,"CONDITIONAL_RECOVERY_TWIN");assert.equal(r.draws,256);
 assert.equal(r.empirical_lower,0.0000005);assert.equal(r.empirical_upper,0.0000005);
 assert.ok(r.simulated_lower<=r.empirical_lower&&r.simulated_upper>=r.empirical_upper);
 assert.equal(r.operational_certified,false);
 assert.equal(JSON.stringify(r),JSON.stringify(evaluateContinuityV2(x,now).twin));
});
test("paired timing correlation and deadline equality remain adverse",()=>{
 const x=twinFixture(),rows=x.recovery_timing.strata[0].rows;
 rows.forEach((r,i)=>{r.substitute_ms=i<4?60:0;r.detect_ms=i<4?10:70;});
 assert.equal(evaluateContinuityV2(x,now).twin.empirical_lower,0.000001);
 rows.forEach(r=>{r.detect_ms=0;r.substitute_ms=0;r.recovered=false;});
 assert.equal(evaluateContinuityV2(x,now).twin.empirical_lower,0.000001);
});
test("missing evidence and residual mass are unresolved not safe",()=>{
 const x=twinFixture();x.recovery_timing.strata[0].rows.pop();x.risk.masses[0].mass_ppb=999998000;
 const r=evaluateContinuityV2(x,now).twin;
 assert.equal(r.empirical_lower,0);assert.equal(r.empirical_upper,0.000002);assert.equal(r.draws,0);
});
test("capacity failure counts independently of recovery history",()=>{
 const x=twinFixture();x.pools[1].ready=false;x.pools[2].ready=false;
 const r=evaluateContinuityV2(x,now).twin;
 assert.equal(r.empirical_lower,0.000001);assert.equal(r.draws,0);
 x.pools[0].ready=false;
 assert.equal(evaluateContinuityV2(x,now).twin.empirical_lower,1);
});
test("invalid seed, stale input, duplicate rows, unknown strata and invalid timing abstain",()=>{
 for(const mutate of [t=>t.seed=0,t=>t.observed_at_ms=now-300001,t=>t.draws_per_stratum=1025,
  t=>t.strata[0].rows.push(t.strata[0].rows[0]),t=>t.strata[0].id="foreign",t=>t.strata[0].rows[0].verify_ms=-1]){
  const x=twinFixture();mutate(x.recovery_timing);assert.equal(evaluateContinuityV2(x,now).twin.state,"UNKNOWN");
 }
});
test("wire ordering does not affect Monte Carlo reproducibility",()=>{
 const x=twinFixture(),r=evaluateContinuityV2(x,now).twin;
 x.risk.masses.reverse();x.recovery_timing.strata[0].rows.reverse();
 assert.equal(JSON.stringify(evaluateContinuityV2(x,now).twin),JSON.stringify(r));
});
