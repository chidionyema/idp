// Ring 1 observation and algebraic bounds only. No model fitting.
export const LEARNING_VERSION = "ferrari-batch-v1";
export function observation(batch, ended, outcome, reason="") {
  const label = outcome==="landed" ? "landed" :
    outcome==="red" && /^[^=\r\n]+\=failure$/.test(reason) ? "check_failure" : "censored";
  return {version:LEARNING_VERSION,base:batch.base,tip:batch.tip,
    heads:batch.members.map(m=>m[1]),size:batch.members.length,started:batch.started,ended,label};
}

export function appendPressure(history,sample){
  const rows=Array.isArray(history)?history.slice(-59):[];
  if(!sample||!Number.isFinite(sample.at)||!Array.isArray(sample.counts)||sample.counts.length!==3||
    sample.counts.some(x=>!Number.isSafeInteger(x)||x<0)|| (rows.length&&sample.at<=rows.at(-1).at))return rows;
  return [...rows,{at:sample.at,counts:[...sample.counts]}];
}

export function deterministicBatch(waiting,ceiling){
 if(!Number.isSafeInteger(waiting)||waiting<=0)return 0;
 const k=Number.isSafeInteger(ceiling)&&ceiling>=1&&ceiling<=8?ceiling:1;
 return Math.min(waiting,k);
}
