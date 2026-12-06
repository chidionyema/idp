// SYN-15: deterministic bounded causal search over ancestor-closed patch sets.
// No model calls, retries, ref mutations, or attribution authority. The caller must
// authenticate dependency and test evidence before invoking this evaluator.
const SHA=/^[a-f0-9]{40}$/;
const DIGEST=/^[a-f0-9]{64}$/;
const count=m=>{let n=0;for(;m;m&=m-1)n++;return n;};
const unknown=reason=>({state:"UNKNOWN",reason,strikes:[],next:[]});
export function causalIsolation({base,tip,graph,observations=[],availableSlots=0,reservedSlots=1,maxProbes=8}={}){
 if(!SHA.test(base??"")||!SHA.test(tip??"")||base===tip||
  graph?.schema!=="meridian.patch.dependencies.v1"||graph.base!==base||graph.tip!==tip||
  !Array.isArray(graph.nodes)||graph.nodes.length<2||graph.nodes.length>8)return unknown("DEPENDENCY_EVIDENCE_REQUIRED");
 const nodes=graph.nodes,ids=new Map();
 for(let i=0;i<nodes.length;i++){
  const n=nodes[i];
  if(!n||typeof n.id!=="string"||!n.id||n.id.length>128||ids.has(n.id)||!SHA.test(n.head??"")||
   !Array.isArray(n.depends_on)||new Set(n.depends_on).size!==n.depends_on.length||
   n.depends_on.some(d=>!ids.has(d)))return unknown("INVALID_TOPOLOGICAL_DAG");
  if(n.prior_weight!==undefined&&(!Number.isSafeInteger(n.prior_weight)||n.prior_weight<1||n.prior_weight>1000000))return unknown("INVALID_PRIOR");
  ids.set(n.id,i);
 }
 const full=(1<<nodes.length)-1;
 const ancestors=nodes.map((n,i)=>n.depends_on.reduce((m,d)=>m|(1<<ids.get(d)),0));
 const close=m=>{for(let i=nodes.length-1;i>=0;i--)if(m&(1<<i))m|=ancestors[i];return m;};
 const closed=[];for(let m=0;m<=full;m++)if(close(m)===m)closed.push(m);
 const closedSet=new Set(closed),byMask=new Map(),byTree=new Map(),runs=new Set(),receipts=new Set();
 if(!Array.isArray(observations)||observations.length>1024)return unknown("OBSERVATION_BUDGET_INVALID");
 let context=null;
 for(const o of observations){
  if(!o||o.base!==base||o.tip!==tip||!closedSet.has(o.mask)||!SHA.test(o.tree??"")||!DIGEST.test(o.context_sha??"")||
   !DIGEST.test(o.receipt_sha??"")||typeof o.run_id!=="string"||!o.run_id||o.run_id.length>128||
   !["PASS","FAIL","UNRESOLVED"].includes(o.verdict)||runs.has(o.run_id)||receipts.has(o.receipt_sha))return unknown("OBSERVATION_IDENTITY_INVALID");
  if(context!==null&&context!==o.context_sha)return unknown("GATE_CONTEXT_CHANGED");
  context=o.context_sha;runs.add(o.run_id);receipts.add(o.receipt_sha);
  const treeEvidence=byTree.get(o.tree)??[];treeEvidence.push(o);byTree.set(o.tree,treeEvidence);
  const a=byMask.get(o.mask)??[];
  if(a.some(x=>x.tree!==o.tree))return unknown("SUBSET_TREE_MISMATCH");
  if(a.some(x=>x.receipt_sha===o.receipt_sha))return unknown("DUPLICATE_RECEIPT");
  a.push(o);byMask.set(o.mask,a);
 }
 for(const [tree,a] of byTree){
  if(a.some(x=>x.verdict==="PASS")&&a.some(x=>x.verdict==="FAIL"))
   return {state:"P0_GATE_NONDETERMINISM",mask:a[0].mask,tree,receipts:a.map(x=>x.receipt_sha),strikes:[],next:[]};
 }
 const verdict=m=>{
  const a=byMask.get(m)??[];
  if(a.some(x=>x.verdict==="UNRESOLVED"))return "UNRESOLVED";
  if(a.filter(x=>x.verdict==="FAIL").length>=2)return "FAIL";
  if(a.some(x=>x.verdict==="PASS"))return "PASS";
  return "UNKNOWN";
 };
 if(verdict(0)==="FAIL")return {state:"BASELINE_FAILURE",strikes:[],next:[]};
 if(verdict(full)==="PASS")return {state:"FULL_BATCH_NOT_REPRODUCED",strikes:[],next:[]};
 const minimal=[];
 if(verdict(0)==="PASS"&&verdict(full)==="FAIL"){
  for(const m of closed)if(m&&verdict(m)==="FAIL"&&closed.every(x=>x===m||(x&m)!==x||verdict(x)==="PASS"))
   minimal.push({mask:m,members:nodes.filter((_,i)=>m&(1<<i)).map(n=>n.id),kind:count(m)===1?"SINGLETON_FAILURE_WITNESS":"INTERACTION_OR_DEPENDENCY_CLOSURE"});
 }
 const complete=closed.every(m=>["PASS","FAIL"].includes(verdict(m)));
 if(complete&&minimal.length)return {state:"MINIMAL_FAILURE_CLOSURES_OBSERVED",minimal,complete:true,strikes:[],next:[]};
 if(!Number.isSafeInteger(availableSlots)||!Number.isSafeInteger(reservedSlots)||reservedSlots<1||
  !Number.isSafeInteger(maxProbes)||maxProbes<0)return unknown("CAPACITY_UNVERIFIED");
 const budget=Math.max(0,Math.min(8,maxProbes,availableSlots-reservedSlots));
 const total=nodes.reduce((sum,n)=>sum+(n.prior_weight??1),0);
 const mass=m=>nodes.reduce((sum,n,i)=>sum+((m&(1<<i))?(n.prior_weight??1):0),0);
 // Reproduce exact original failure and prove baseline before exploring. Never
 // silently rerun a gate that gave inconsistent outcomes or an unresolved probe.
 const candidates=[];
 if(verdict(0)==="UNKNOWN")candidates.push(0);
 if(verdict(full)==="UNKNOWN")candidates.push(full);
 if(verdict(0)==="PASS"&&verdict(full)==="FAIL"){
  const rest=closed.filter(m=>m!==0&&m!==full&&verdict(m)==="UNKNOWN");
  // Weighted alphabetic-like split is only a prioritisation; exhaustive closed
  // subset coverage, not a probabilistic shortcut, determines completeness.
  rest.sort((a,b)=>Math.abs(2*mass(a)-total)-Math.abs(2*mass(b)-total)||count(a)-count(b)||a-b);
  candidates.push(...rest);
 }
 return {state:budget&&candidates.length?"PROBES_REQUIRED":"UNKNOWN",reason:budget?"INCOMPLETE_CAUSAL_EVIDENCE":"EMERGENCY_CAPACITY_RESERVED",
  complete:false,minimal,closedSubsetCount:closed.length,strikes:[],next:candidates.slice(0,budget).map(mask=>({mask,members:nodes.filter((_,i)=>mask&(1<<i)).map(n=>n.id),requiresExactTree:true,authority:"NONE"}))};
}
