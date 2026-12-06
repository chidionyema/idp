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
