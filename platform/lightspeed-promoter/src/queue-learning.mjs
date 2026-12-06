// Ferrari (#7940) on LightSpeed's existing queue history (#9277).
// No external training data, credentials, service or merge authority.
// Outcome classifier: regularised Bernoulli estimate by observed batch size.
// Duration regression: regularised conditional mean of batch occupancy (not billed CI).
// Temporal holdout, base/head disjointness, explicit censoring, bounded policy action.
export const LEARNING_VERSION = "ferrari-batch-v1";
const SHA = /^[0-9a-f]{40}$/;
const mean = xs => xs.reduce((a,b)=>a+b,0)/xs.length;
const valid = x => x && x.version === LEARNING_VERSION &&
  SHA.test(x.base) && SHA.test(x.tip) && x.base !== x.tip &&
  Number.isInteger(x.size) && x.size >= 1 && x.size <= 8 &&
  Array.isArray(x.heads) && x.heads.length === x.size && x.heads.every(h=>typeof h==="string"&&SHA.test(h)) &&
  Number.isFinite(x.started) && Number.isFinite(x.ended) && x.ended>x.started &&
  ["landed","check_failure","censored"].includes(x.label);
const elapsed = r => r.ended-r.started;
const y = r => Number(r.label==="landed");

export function observation(batch, ended, outcome, reason="") {
  const label = outcome==="landed" ? "landed" :
    outcome==="red" && /^[^=\r\n]+\=failure$/.test(reason) ? "check_failure" : "censored";
  return {version:LEARNING_VERSION,base:batch.base,tip:batch.tip,
    heads:batch.members.map(m=>m[1]),size:batch.members.length,started:batch.started,ended,label};
}
function fit(rows) {
  const pooled = {p:(rows.reduce((s,r)=>s+y(r),0)+1)/(rows.length+2), minutes:mean(rows.map(elapsed))};
  const bySize = new Map();
  for(const r of rows) {
    if(!bySize.has(r.size))bySize.set(r.size,[]);
    bySize.get(r.size).push(r);
  }
  const predict = size => {
    const group = bySize.get(size)??[];
    const count=group.length;
    return {size,count,groups:new Set(group.map(r=>r.base)).size,
      passProbability:(group.reduce((s,r)=>s+y(r),0)+4*pooled.p)/(count+4),
      minutes:(group.reduce((s,r)=>s+elapsed(r),0)+4*pooled.minutes)/(count+4)};
  };
  return {pooled,predict};
}
function scores(rows,predict) {
  return {brier:mean(rows.map(r=>(predict(r.size).passProbability-y(r))**2)),
    mae:mean(rows.map(r=>Math.abs(predict(r.size).minutes-elapsed(r))))};
}
export function chooseBatch(history,waiting,ceiling) {
  const cap=Math.max(1,Math.min(Number.isSafeInteger(waiting)?waiting:1,
    Number.isSafeInteger(ceiling)?ceiling:1,8));
  const fallback=(reason,extra={})=>({version:LEARNING_VERSION,mode:"fixed",size:cap,reason,...extra});
  // First observation per immutable candidate; never count repeated attempts as new training samples.
  const seen=new Set();
  const rows=[];
  for(const entry of (Array.isArray(history)?history.slice(-200):[])) {
    const r=entry?.observation;
    if(!valid(r)||seen.has(r.tip))continue;
    seen.add(r.tip);rows.push(r);
  }
  rows.sort((a,b)=>a.ended-b.ended||a.tip.localeCompare(b.tip));
  const known=rows.filter(r=>r.label!=="censored");
  const stats={observed:rows.length,labelled:known.length,censored:rows.length-known.length};
  if(rows.length<32||known.length<32||stats.censored/rows.length>0.2)
    return fallback("insufficient or censored evidence",stats);
  // Cut by time, then remove any train row sharing an exact base or source head with holdout.
  const cut=known[Math.floor(known.length*0.75)].started;
  const hold=known.filter(r=>r.started>=cut);
  const holdBases=new Set(hold.map(r=>r.base));
  const holdHeads=new Set(hold.flatMap(r=>r.heads));
  const train=known.filter(r=>r.ended<cut&&!holdBases.has(r.base)&&!r.heads.some(x=>holdHeads.has(x)));
  if(train.length<24||hold.length<8||new Set(train.map(r=>r.base)).size<8||holdBases.size<3)
    return fallback("insufficient disjoint temporal evidence",{...stats,train:train.length,holdout:hold.length});
  const fitted=fit(train);
  const actual=scores(hold,fitted.predict);
  const baseline=scores(hold,()=>({passProbability:fitted.pooled.p,minutes:fitted.pooled.minutes}));
  const validation={train:train.length,holdout:hold.length,model:actual,baseline};
  if(actual.brier>baseline.brier||actual.mae>baseline.mae)
    return fallback("holdout failed",{...stats,validation});
  // Occupancy per expected landed change; failed attempts consume occupancy and yield zero.
  // This is a measured proxy, not a causal counterfactual or billed cost estimate.
  const candidates=[];
  for(let size=1;size<=cap;size++) {
    const p=fitted.predict(size);
    const validationSupport=hold.filter(r=>r.size===size).length;
    if(p.count<4||p.groups<3||validationSupport<2)continue;
    candidates.push({...p,validationSupport,occupancyPerExpectedLanding:p.minutes/(size*p.passProbability)});
  }
  const fixed=candidates.find(p=>p.size===cap);
  if(!fixed)return fallback("fixed size lacks comparison evidence",{...stats,validation,candidates});
  candidates.sort((a,b)=>a.occupancyPerExpectedLanding-b.occupancyPerExpectedLanding||b.size-a.size);
  const best=candidates[0];
  if(best.size===cap||best.occupancyPerExpectedLanding>=0.9*fixed.occupancyPerExpectedLanding)
    return fallback("no material validated advantage",{...stats,validation,candidates});
  return {version:LEARNING_VERSION,mode:"adaptive",size:best.size,reason:"validated occupancy model",
    ...stats,validation,candidates};
}

// Ferrari cross-stage intelligence: bounded descriptive forecasts, never authorisation.
export function wilson(successes,n) {
  if(!Number.isInteger(n)||n<1||!Number.isInteger(successes)||successes<0||successes>n)return null;
  const p=successes/n,z=1.959963984540054,d=1+z*z/n;
  const mid=(p+z*z/(2*n))/d,half=z*Math.sqrt(p*(1-p)/n+z*z/(4*n*n))/d;
  return {lower:Math.max(0,mid-half),upper:Math.min(1,mid+half)};
}
export function empiricalQuantile(values,p) {
  if(!Array.isArray(values)||!values.length||!Number.isFinite(p)||p<0||p>1||
     values.some(v=>!Number.isFinite(v)||v<0))return null;
  const xs=[...values].sort((a,b)=>a-b);
  return xs[Math.max(0,Math.ceil(xs.length*p)-1)];
}
// Aalen-Johansen cumulative incidence: observed verdict vs abandoned/invalidated attempt.
// Open observations are right-censored. Censoring assumptions must not be mistaken for causal proof.
export function competingRisk(rows) {
  if(!Array.isArray(rows)||!rows.length||rows.some(r=>!r||!Number.isFinite(r.minutes)||r.minutes<0||
     !["verdict","competing","open"].includes(r.event)))return null;
  const ordered=[...rows].sort((a,b)=>a.minutes-b.minutes);
  let atRisk=ordered.length,survival=1,verdict=0,competing=0;
  const curve=[];
  for(let i=0;i<ordered.length;) {
    const t=ordered[i].minutes;
    let v=0,c=0,o=0;
    while(i<ordered.length&&ordered[i].minutes===t) {
      const event=ordered[i++].event;
      if(event==="verdict")v++;else if(event==="competing")c++;else o++;
    }
    verdict+=survival*v/atRisk;
    competing+=survival*c/atRisk;
    survival*=1-(v+c)/atRisk;
    curve.push({minutes:t,verdict,competing,survival});
    atRisk-=v+c+o;
  }
  const quantile=p=>curve.find(x=>x.verdict+1e-12>=p)?.minutes??null;
  return {n:rows.length,verdictP50:quantile(.5),verdictP90:quantile(.9),
    final:curve.at(-1),curve};
}
function recentShift(rows) {
  if(rows.length<24)return {state:"unknown"};
  const n=Math.min(12,Math.floor(rows.length/2));
  const prior=rows.slice(-2*n,-n),recent=rows.slice(-n);
  const a=mean(prior.map(x=>Number(x.success))),b=mean(recent.map(x=>Number(x.success)));
  const am=empiricalQuantile(prior.map(x=>x.minutes),.5),bm=empiricalQuantile(recent.map(x=>x.minutes),.5);
  return {state:Math.abs(b-a)>=.25||(am>0&&bm/am>=2)||(bm>0&&am/bm>=2)?"shift_signal":"no_large_shift",
    window:n,priorSuccessRate:a,recentSuccessRate:b,priorMedianMinutes:am,recentMedianMinutes:bm};
}
function summary(rows,activeMinutes=null) {
  if(rows.length<12)return {state:"unknown",n:rows.length,reason:"insufficient independent observations"};
  const successes=rows.filter(r=>r.success).length;
  const p50=empiricalQuantile(rows.map(r=>r.minutes),.5);
  const p90=empiricalQuantile(rows.map(r=>r.minutes),.9);
  const mad=empiricalQuantile(rows.map(r=>Math.abs(r.minutes-p50)),.5);
  const anomaly=Number.isFinite(activeMinutes)&&activeMinutes>=0
    ? {elapsedMinutes:activeMinutes,aboveP90:activeMinutes>p90,
       robustZ:mad>0?(activeMinutes-p50)/(1.4826*mad):null} : null;
  return {state:"descriptive",n:rows.length,successProbability:(successes+1)/(rows.length+2),
    successInterval95:wilson(successes,rows.length),p50Minutes:p50,p90Minutes:p90,
    drift:recentShift(rows),anomaly};
}
export function queueForecast(history,now,active=null) {
  if(!Number.isFinite(now))return {state:"unknown",reason:"invalid observation clock"};
  const rows=[],seen=new Set();
  for(const entry of (Array.isArray(history)?history.slice(-200):[])) {
    const x=entry?.observation;
    if(!valid(x)||x.ended>now||seen.has(x.tip))continue;
    seen.add(x.tip);rows.push(x);
  }
  rows.sort((a,b)=>a.ended-b.ended||a.tip.localeCompare(b.tip));
  const comparable=active?rows.filter(x=>x.size===active.members?.length):rows;
  const known=comparable.filter(x=>x.label!=="censored");
  const age=active&&Number.isFinite(active.started)&&active.started<=now?now-active.started:null;
  const eventRows=comparable.map(x=>({minutes:elapsed(x),event:x.label==="censored"?"competing":"verdict"}));
  // An open attempt is an observation, not a successful or failed label.
  const risk=eventRows.length>=12?competingRisk(age===null?eventRows:[...eventRows,{minutes:age,event:"open"}]):null;
  const result=summary(known.map(x=>({minutes:elapsed(x),success:x.label==="landed"})),age);
  return {...result,scope:active?"active_batch_size":"queue",censored:comparable.length-known.length,
    risk:risk?{n:risk.n,verdictP50:risk.verdictP50,verdictP90:risk.verdictP90,final:risk.final}:null};
}
// GitHub workflow conclusions are not independent production-health attestations.
// Restrict to first-attempt exact main workflow history; exclude current/future/open and ambiguous rows.
export function releaseForecast(raw,{workflow,now,currentRunId=null,event=null}={}) {
  if(typeof workflow!=="string"||!/^\.github\/workflows\/[\w.-]+\.yml$/.test(workflow)||!Number.isFinite(now))
    return {state:"unknown",reason:"invalid release cohort"};
  const accepted=[],seen=new Set(),heads=new Set();
  let excluded=0;
  const input=Array.isArray(raw)?raw.slice(0,100):[];
  for(const row of [...input].sort((a,b)=>Date.parse(a?.created_at)-Date.parse(b?.created_at))) {
    const start=Date.parse(row?.run_started_at),end=Date.parse(row?.updated_at),created=Date.parse(row?.created_at);
    if(!row||!Number.isSafeInteger(row.id)||row.id===currentRunId||row.path!==workflow||
       row.head_branch!=="main"||row.run_attempt!==1||row.status!=="completed"||
       !["push","workflow_dispatch"].includes(row.event)||(event&&row.event!==event)||
       !["success","failure"].includes(row.conclusion)||typeof row.head_sha!=="string"||!SHA.test(row.head_sha)||
       !Number.isFinite(created)||!Number.isFinite(start)||!Number.isFinite(end)||created>start||end<=start||end>now||
       seen.has(row.id)||heads.has(row.head_sha)) {excluded++;continue;}
    seen.add(row.id);heads.add(row.head_sha);
    accepted.push({minutes:(end-start)/60000,queueMinutes:(start-created)/60000,success:row.conclusion==="success",end});
  }
  accepted.sort((a,b)=>a.end-b.end);
  return {...summary(accepted),scope:"workflow_outcome_not_deployment_health",excluded,
    queueP90Minutes:accepted.length>=12?empiricalQuantile(accepted.map(x=>x.queueMinutes),.9):null};
}

export function appendPressure(history,sample){
  const rows=Array.isArray(history)?history.slice(-59):[];
  if(!sample||!Number.isFinite(sample.at)||!Array.isArray(sample.counts)||sample.counts.length!==3||
    sample.counts.some(x=>!Number.isSafeInteger(x)||x<0)|| (rows.length&&sample.at<=rows.at(-1).at))return rows;
  return [...rows,{at:sample.at,counts:[...sample.counts]}];
}
const total=r=>r.counts.reduce((a,b)=>a+b,0);
function trend(rows){
  const slopes=rows.slice(1).map((r,i)=>(total(r)-total(rows[i]))/(r.at-rows[i].at)).sort((a,b)=>a-b);
  return slopes[Math.floor(slopes.length/2)];
}
export function pressureForecast(history,now){
  const unknown=reason=>({state:"unknown",reason});
  if(!Number.isFinite(now)||!Array.isArray(history))return unknown("invalid inputs");
  let rows=[];
  for(const s of history.slice(-60))rows=appendPressure(rows,s);
  if(rows.length<12||rows.at(-1).at>now||now-rows.at(-1).at>5)return unknown("insufficient or stale evidence");
  for(let i=rows.length-1;i>0;i--)if(rows[i].at-rows[i-1].at>15){rows=rows.slice(i);break;}
  if(rows.length<12)return unknown("observation gap");
  const errors=[],baseline=[];
  for(let i=rows.length-4;i<rows.length;i++){
    const p=rows[i-1],actual=total(rows[i]);
    errors.push(Math.abs(actual-Math.max(0,total(p)+trend(rows.slice(0,i))*(rows[i].at-p.at))));
    baseline.push(Math.abs(actual-total(p)));
  }
  const mae=mean(errors),baselineMae=mean(baseline),accepted=mae<baselineMae;
  const rate=accepted?trend(rows):0,current=total(rows.at(-1)),predicted=Math.max(0,current+10*rate);
  return {state:accepted?"validated_trend":"persistence_baseline",scope:"outstanding_workflow_runs_not_runner_capacity",
    n:rows.length,current,netRunsPerMinute:rate,forecastMinutes:10,predictedRuns:predicted,predictedSaturated:predicted>=24,
    oneStepMae:accepted?mae:baselineMae,baselineMae};
}
export function checkIntelligence(history,now){
  const unknown=(reason,extra={})=>({state:"unknown",reason,ranking:[],...extra});
  if(!Number.isFinite(now))return unknown("invalid clock");
  const rows=[],seen=new Set();
  for(const row of (Array.isArray(history)?history.slice(-200):[])){
    const x=row?.observation;
    if(!valid(x)||x.ended>now||seen.has(x.tip)||!Array.isArray(row.checks)||!row.checks.length||row.checks.length>64)continue;
    const names=new Set();
    if(row.checks.some(c=>!c||typeof c.name!=="string"||!c.name.length||c.name.length>160||/[\r\n]/.test(c.name)||
      names.has(c.name)||!["success","failure","unknown"].includes(c.outcome)||(names.add(c.name),false)))continue;
    seen.add(x.tip);rows.push({...x,checks:row.checks});
  }
  rows.sort((a,b)=>a.ended-b.ended||a.tip.localeCompare(b.tip));
  const names=[...new Set(rows.flatMap(r=>r.checks.map(c=>c.name)))].sort();
  const families=names.flatMap(name=>{
    const failed=rows.filter(r=>r.checks.some(c=>c.name===name&&c.outcome==="failure"));
    return failed.length>=2?[{name,failedCandidates:failed.length,distinctBases:new Set(failed.map(r=>r.base)).size,
      classification:"recurring_check_symptom_not_root_cause"}]:[];
  }).sort((a,b)=>b.failedCandidates-a.failedCandidates);
  const review=names.map(name=>{
    const all=rows.flatMap(r=>r.checks.filter(c=>c.name===name)),known=all.filter(c=>c.outcome!=="unknown");
    const ci=wilson(known.filter(c=>c.outcome==="failure").length,known.length);
    return {name,known:known.length,unknown:all.length-known.length,uncertainty:ci?ci.upper-ci.lower:1};
  }).sort((a,b)=>b.unknown-a.unknown||b.uncertainty-a.uncertainty);
  const diagnostics={families,review,authority:"advisory_only_no_check_skipping"};
  if(rows.length<32)return unknown("insufficient evidence",diagnostics);
  const cut=rows[Math.floor(rows.length*.75)].started,hold=rows.filter(r=>r.started>=cut);
  const bases=new Set(hold.map(r=>r.base)),heads=new Set(hold.flatMap(r=>r.heads));
  const train=rows.filter(r=>r.ended<cut&&!bases.has(r.base)&&!r.heads.some(h=>heads.has(h)));
  const examples=rs=>rs.flatMap(r=>r.checks.filter(c=>c.outcome!=="unknown").map(c=>({...c,base:r.base})));
  const tr=examples(train),te=examples(hold);
  if(train.length<24||hold.length<8||tr.length<24||te.length<8)return unknown("insufficient disjoint evidence",diagnostics);
  const pooled=(tr.filter(c=>c.outcome==="failure").length+1)/(tr.length+2);
  const ranking=names.flatMap(name=>{
    const a=tr.filter(c=>c.name===name),v=te.filter(c=>c.name===name);
    if(a.length<12||new Set(a.map(c=>c.base)).size<8||v.length<4)return [];
    const failures=a.filter(c=>c.outcome==="failure").length;
    return [{name,n:a.length,holdout:v.length,probability:(failures+4*pooled)/(a.length+4),interval:wilson(failures,a.length)}];
  });
  const by=new Map(ranking.map(x=>[x.name,x])),v=te.filter(c=>by.has(c.name));
  if(!v.length)return unknown("no supported checks",diagnostics);
  const brier=mean(v.map(c=>(by.get(c.name).probability-Number(c.outcome==="failure"))**2));
  const baselineBrier=mean(v.map(c=>(pooled-Number(c.outcome==="failure"))**2));
  return {state:brier<baselineBrier?"validated_shadow_ranking":"baseline_retained",train:train.length,holdout:hold.length,
    validation:{brier,baselineBrier},ranking:brier<baselineBrier?ranking.sort((a,b)=>b.probability-a.probability):[],...diagnostics};
}

// Real historical workflow learning audit, used by the authenticated Founder Surface.
// Point-in-time source groups, separate censoring; no production promotion or causal claim.
export function historicalLearningReport(raw,now){
 const unknown=(reason,extra={})=>({state:"unknown",reason,authority:"research_only",...extra});
 if(!Array.isArray(raw)||!Number.isFinite(now))return unknown("invalid source");
 const byId=new Map(),conflicts=new Set();
 for(const r of raw.slice(0,500)){
  if(!Number.isSafeInteger(r?.id)||r.id<=0)continue;
  if(byId.has(r.id)&&JSON.stringify(byId.get(r.id))!==JSON.stringify(r))conflicts.add(r.id);
  else byId.set(r.id,r);
 }
 const all=[...byId.values()].filter(r=>!conflicts.has(r.id));
 const outcomes={success:0,failure:0,cancelled:0,skipped:0,other:0};
 for(const r of all){const c=["success","failure","cancelled","skipped"].includes(r.conclusion)?r.conclusion:"other";outcomes[c]++;}
 const seen=new Set(),rows=[];
 for(const r of all.sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||a.id-b.id)){
  const start=Date.parse(r.run_started_at),end=Date.parse(r.updated_at),created=Date.parse(r.created_at);
  if(typeof r.path!=="string"||!/^\.github\/workflows\/[\w.-]+\.yml$/.test(r.path)||r.head_branch!=="main"||
    r.event!=="push"||r.run_attempt!==1||r.status!=="completed"||!["success","failure"].includes(r.conclusion)||
    typeof r.head_sha!=="string"||!SHA.test(r.head_sha)||![start,end,created].every(Number.isFinite)||
    created>start||end<=start||end>now)continue;
  const key=r.path+"|"+r.head_sha;
  if(seen.has(key))continue;seen.add(key);
  rows.push({head:r.head_sha,context:r.path,created,end,success:Number(r.conclusion==="success"),minutes:(end-start)/60000});
 }
 const counts={observed:all.length,conflictingIds:conflicts.size,duplicates:raw.slice(0,500).length-byId.size,
   outcomes,eligibleRows:rows.length,excluded:all.length-rows.length};
 const graph=new Map();
 for(const r of rows){
  if(r.success)continue;
  if(!graph.has(r.head))graph.set(r.head,new Set());
  graph.get(r.head).add(r.context);
 }
 const edges=new Map();
 for(const group of graph.values()){
  const names=[...group].sort();
  for(let i=0;i<names.length;i++)for(let j=i+1;j<names.length;j++){
   const k=JSON.stringify([names[i],names[j]]);
   edges.set(k,(edges.get(k)??0)+1);
  }
 }
 const associations=[...edges.entries()].filter(([,n])=>n>=2).map(([k,n])=>({workflows:JSON.parse(k),sharedFailedHeads:n}))
  .sort((a,b)=>b.sharedFailedHeads-a.sharedFailedHeads).slice(0,20);
 const diagnostics={...counts,associations,associationMeaning:"co-failure only, not learned causality or root cause",authority:"research_only",
  source:"workflow outcomes, not deployment health; workflow revision equivalence unverified"};
 if(rows.length<40)return unknown("insufficient eligible source",diagnostics);
 const cut=rows[Math.floor(rows.length*.75)].created;
 const hold=rows.filter(r=>r.created>=cut),holdHeads=new Set(hold.map(r=>r.head));
 const train=rows.filter(r=>r.end<cut&&!holdHeads.has(r.head));
 if(train.length<24||hold.length<8||new Set(train.map(r=>r.head)).size<8||holdHeads.size<4)
  return unknown("insufficient time-separated source-disjoint evidence",{...diagnostics,train:train.length,holdout:hold.length});
 const pooled=(train.reduce((a,r)=>a+r.success,0)+1)/(train.length+2),baseMinutes=mean(train.map(r=>r.minutes));
 const groups=new Map();
 for(const r of train){if(!groups.has(r.context))groups.set(r.context,[]);groups.get(r.context).push(r);}
 const models=[];
 for(const [name,group] of groups){
  const test=hold.filter(r=>r.context===name);
  if(group.length<8||test.length<4||new Set(group.map(r=>r.head)).size<8)continue;
  const p=(group.reduce((a,r)=>a+r.success,0)+4*pooled)/(group.length+4);
  const duration=(group.reduce((a,r)=>a+r.minutes,0)+4*baseMinutes)/(group.length+4);
  const brier=mean(test.map(r=>(p-r.success)**2)),baseBrier=mean(test.map(r=>(pooled-r.success)**2));
  const mae=mean(test.map(r=>Math.abs(duration-r.minutes))),baseMae=mean(test.map(r=>Math.abs(baseMinutes-r.minutes)));
  models.push({workflow:name,train:group.length,holdout:test.length,successProbability:p,occupancyMinutes:duration,
   classifier:{brier,baseline:baseBrier,beatsBaseline:brier<baseBrier},
   regression:{mae,baseline:baseMae,beatsBaseline:mae<baseMae}});
 }
 return {...diagnostics,state:models.length?"evaluated_research":"unknown",reason:models.length?null:"no supported held-out workflow cohorts",
  train:train.length,holdout:hold.length,unscoredHoldout:hold.length-models.reduce((a,r)=>a+r.holdout,0),models};
}

// Ferrari research tournament: finite backlog MDP trained only from supported
// historical batch actions. A stochastic simulator is NOT the live GitHub world.
// Never use these results as promotion authority or causal policy effectiveness.
export function policyTournament(history,now,waiting,ceiling=8){
  const unknown=(reason,extra={})=>({state:"unknown",reason,authority:"simulation_only",...extra});
  if(!Number.isFinite(now)||!Number.isSafeInteger(waiting)||waiting<1||
     !Number.isSafeInteger(ceiling)||ceiling<1||ceiling>8||!Array.isArray(history))
    return unknown("invalid inputs");
  const seen=new Set(),rows=[];
  for(const e of history.slice(-200)){
    const x=e?.observation;
    if(!valid(x)||x.ended>now||seen.has(x.tip))continue;
    seen.add(x.tip);rows.push(x);
  }
  rows.sort((a,b)=>a.started-b.started||a.tip.localeCompare(b.tip));
  if(rows.length<48||rows.filter(x=>x.label==="censored").length/rows.length>.15)
    return unknown("insufficient or censored observations",{observations:rows.length});
  const cut=rows[Math.floor(rows.length*.75)].started;
  const hold=rows.filter(x=>x.started>=cut&&x.label!=="censored");
  const bases=new Set(hold.map(x=>x.base)),heads=new Set(hold.flatMap(x=>x.heads));
  const train=rows.filter(x=>x.ended<cut&&x.label!=="censored"&&!bases.has(x.base)&&!x.heads.some(z=>heads.has(z)));
  const cohort={train:train.length,holdout:hold.length};
  if(train.length<32||hold.length<12)return unknown("insufficient disjoint temporal evidence",cohort);
  const cap=Math.min(ceiling,waiting),backlog=Math.min(24,waiting),horizon=12;
  const arms=[];
  for(let a=1;a<=cap;a++){
    const tr=train.filter(x=>x.size===a),te=hold.filter(x=>x.size===a);
    if(tr.length<8||te.length<4||new Set(tr.map(x=>x.base)).size<6||
       new Set(te.map(x=>x.base)).size<4)continue;
    arms.push({size:a,train:tr,hold:te});
  }
  if(arms.length<2)return unknown("insufficient supported alternative actions",cohort);
  const supported=arms.map(x=>x.size);
  const legal=n=>supported.filter(x=>x<=n);
  const fixed=n=>legal(n).at(-1)??0;
  const cost=mean(train.map(elapsed));
  if(!Number.isFinite(cost)||cost<=0)return unknown("invalid occupancy evidence",cohort);
  // Reward is dimensionless: landed members less normalised occupancy. The
  // coefficient is explicit; no claimed billing or real-world savings.
  const penalty=.25/cost,discount=.95;
  const draw=(seed)=>{
    let n=seed>>>0;
    return ()=>{n=(Math.imul(1664525,n)+1013904223)>>>0;return n/4294967296;};
  };
  const lookup=(a,which)=>arms.find(x=>x.size===a)[which];
  const reward=(r,a)=>y(r)*a-penalty*elapsed(r);
  const average=(a,which)=>{
    const rs=lookup(a,which);
    return {p:mean(rs.map(y)),reward:mean(rs.map(r=>reward(r,a))),occupancy:mean(rs.map(elapsed))};
  };
  // Exact finite-horizon evaluator on an empirical transition model. Actions
  // can fail and consume time; only a landed verdict reduces backlog.
  const assess=(policy,which)=>{
    const stats=new Map(supported.map(a=>[a,average(a,which)]));
    let prior=Array.from({length:backlog+1},(_,n)=>({utility:0,landed:0,minutes:0}));
    for(let step=1;step<=horizon;step++){
      const next=[{utility:0,landed:0,minutes:0}];
      for(let n=1;n<=backlog;n++){
        const a=policy(n),q=stats.get(a);
        if(!q||a>n){next.push({utility:0,landed:0,minutes:0});continue;}
        const good=prior[n-a],bad=prior[n];
        next.push({utility:q.reward+discount*(q.p*good.utility+(1-q.p)*bad.utility),
          landed:q.p*a+q.p*good.landed+(1-q.p)*bad.landed,
          minutes:q.occupancy+q.p*good.minutes+(1-q.p)*bad.minutes});
      }
      prior=next;
    }
    return prior[backlog];
  };
  // Q-learning on sampled TRAIN transitions; fixed seed and bounded episodes.
  // Never explore in production. Unsupported state/action pairs remain absent.
  const random=draw(7940);
  const q=Array.from({length:backlog+1},()=>new Map());
  const best=n=>legal(n).sort((a,b)=>(q[n].get(b)??0)-(q[n].get(a)??0)||b-a)[0]??0;
  for(let episode=0;episode<384;episode++){
    let n=1+Math.floor(random()*backlog);
    for(let step=0;step<horizon&&n>0;step++){
      const actions=legal(n);
      if(!actions.length)break;
      const a=random()<.2?actions[Math.floor(random()*actions.length)]:best(n);
      const rs=lookup(a,"train"),r=rs[Math.floor(random()*rs.length)];
      const next=n-y(r)*a,follow=best(next);
      const old=q[n].get(a)??0;
      q[n].set(a,old+.15*(reward(r,a)+discount*(q[next].get(follow)??0)-old));
      n=next;
    }
  }
  const qPolicy=Array.from({length:backlog+1},(_,n)=>best(n));
  // Evolutionary search on the same training transition model: retain the
  // champion, mutate one legal state, never test/select on holdout.
  let genome=Array.from({length:backlog+1},(_,n)=>fixed(n));
  let champion=assess(n=>genome[n],"train").utility;
  for(let i=0;i<96;i++){
    const n=1+Math.floor(random()*backlog),actions=legal(n);
    if(actions.length<2)continue;
    const candidate=[...genome];
    candidate[n]=actions[Math.floor(random()*actions.length)];
    const value=assess(k=>candidate[k],"train").utility;
    if(value>champion+1e-9){genome=candidate;champion=value;}
  }
  const policies=[
    {id:"fixed",fn:fixed},
    {id:"q_learning_simulated",fn:n=>qPolicy[n]},
    {id:"evolutionary_simulated",fn:n=>genome[n]},
  ];
  const results=policies.map(x=>({id:x.id,firstAction:x.fn(backlog),train:assess(x.fn,"train"),holdout:assess(x.fn,"hold")}));
  const selected=[...results].sort((a,b)=>b.train.utility-a.train.utility||a.id.localeCompare(b.id))[0];
  const baseline=results[0];
  // One held-out check of the train-selected challenger, not holdout policy search.
  const improved=selected.id!=="fixed"&&selected.holdout.utility>baseline.holdout.utility+1e-9;
  return {state:"simulated_tournament",...cohort,observations:rows.length,supported,backlog,horizon,
    results,trainSelected:selected.id,heldOutModelAdvantage:improved,
    reward:"landed_members_minus_normalised_occupancy",discount,
    limitations:"observational transition estimates; no logged propensities, causal effect or production exploration; simulated holdout only",
    authority:"simulation_only",productionPolicyChanged:false};
}
