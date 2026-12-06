// Single guarded-path vocabulary for sovereign submission and legacy queue custody.
export const D1_GUARDED_PREFIXES = [
  ".github/",
  "platform/lightspeed-promoter/",
  "platform/lifeboat/",
  "platform/estate/governance/",
  "cage/i8096/",
  "bin/pre-push-wall.py",
  "bin/pre-push-wall.mjs",
  "bin/idp-pr-landable",
  "bin/pr-parity-checks",
  "bin/verify_three_proofs.py",
  "GENESIS_SPORE.dna",
];
const SHA=/^[a-f0-9]{40}$/;
function canonicalPath(p){
 return typeof p==="string"&&p.length>0&&p.length<=4096&&!/[\x00-\x1f\x7f\\]/.test(p)&&!p.split("/").some(x=>!x||x==="."||x==="..");
}
export function detectD1GuardedPaths(changed){
 const hits=new Set();
 for(const entry of changed){
  for(const raw of [entry.previous_filename,entry.filename]){
   if(!raw)continue;
   const normalized=raw.replace(/^\/+/,"").replace(/\/\.\//g,"/");
   if(normalized.includes("..")||normalized.includes("\\")){hits.add("TRAVERSAL_GUARD:"+raw);continue;}
   if(D1_GUARDED_PREFIXES.some(p=>normalized===p.replace(/\/$/,"")||normalized.startsWith(p)))hits.add(normalized);
  }
 }
 return [...hits].sort();
}
// The comparison is accepted only for the requested immutable ancestor pair and a complete,
// bounded response. A truncated response or ambiguous rename never grants permission.
export function exactPathManifest(v,base,tip){
 if(!SHA.test(base)||!SHA.test(tip)||base===tip)return null;
 if(v?.status!=="ahead"||v.base_commit?.sha!==base||v.merge_base_commit?.sha!==base||v.behind_by!==0||
  !Number.isSafeInteger(v.ahead_by)||v.ahead_by<1||v.ahead_by>100||v.total_commits!==v.ahead_by||
  !Array.isArray(v.commits)||v.commits.length!==v.ahead_by||v.commits.at(-1)?.sha!==tip||
  v.commits.some(c=>!SHA.test(c?.sha??""))||new Set(v.commits.map(c=>c.sha)).size!==v.commits.length||
  !Array.isArray(v.files)||v.files.length>=300)return null;
 const paths=new Set();
 for(const f of v.files){
  if(!canonicalPath(f?.filename)||!["added","removed","modified","renamed","copied","changed","unchanged"].includes(f.status))return null;
  if((f.status==="renamed"||f.status==="copied")&&!canonicalPath(f.previous_filename))return null;
  if(f.previous_filename!==undefined&&!canonicalPath(f.previous_filename))return null;
  paths.add(f.filename);if(f.previous_filename!==undefined)paths.add(f.previous_filename);
 }
 return [...paths].sort();
}
export function assessPathFence(paths){
 if(!Array.isArray(paths)||paths.some(p=>!canonicalPath(p)))return {ok:false,reason:"PATH_MANIFEST_UNVERIFIED",paths:[]};
 const guarded=detectD1GuardedPaths(paths.map(filename=>({filename})));
 return guarded.length?{ok:false,reason:"D1_SEAL_REQUIRED",paths:guarded}:{ok:true,reason:"",paths};
}
// Conservative dependency closure for the future verified-baseline lease fence.
// Graph evidence must be admitted independently; this function does not authenticate it.
export function dependencyQuarantine(paths,graph,baseline,trunk){
 const unknown=reason=>({state:"UNKNOWN",reason,paths:null,components:null});
 if(!SHA.test(baseline)||!SHA.test(trunk)||!Array.isArray(paths)||paths.some(p=>!canonicalPath(p)))return unknown("PATH_IDENTITY_INVALID");
 if(baseline===trunk)return paths.length?unknown("BASELINE_DELTA_CONTRADICTION"):{state:"CLEAR",paths:[],components:[]};
 if(!graph||graph.schema!=="meridian.workspace.dependencies.v1"||graph.baseline!==baseline||graph.trunk!==trunk||
  !Array.isArray(graph.components)||graph.components.length>4096)return unknown("DEPENDENCY_GRAPH_UNAVAILABLE");
 const byId=new Map();
 for(const c of graph.components){
  if(!c||typeof c.id!=="string"||!c.id||byId.has(c.id)||!Array.isArray(c.roots)||!c.roots.length||
   c.roots.some(r=>!canonicalPath(r))||!Array.isArray(c.depends_on)||c.depends_on.some(d=>typeof d!=="string"))return unknown("DEPENDENCY_GRAPH_INVALID");
  byId.set(c.id,c);
 }
 const reverse=new Map();
 for(const c of byId.values())for(const d of c.depends_on){
  if(!byId.has(d))return unknown("DEPENDENCY_GRAPH_INCOMPLETE");
  if(!reverse.has(d))reverse.set(d,[]);reverse.get(d).push(c.id);
 }
 const affected=new Set();
 for(const path of paths){
  const owners=[...byId.values()].filter(c=>c.roots.some(r=>path===r||path.startsWith(r+"/")));
  if(!owners.length)return unknown("UNMAPPED_CHANGED_PATH");
  for(const c of owners)affected.add(c.id);
 }
 const todo=[...affected];
 for(let i=0;i<todo.length;i++)for(const d of reverse.get(todo[i])??[])if(!affected.has(d)){affected.add(d);todo.push(d);}
 const roots=new Set(paths);
 for(const id of affected)for(const r of byId.get(id).roots)roots.add(r);
 return {state:"QUARANTINE",paths:[...roots].sort(),components:[...affected].sort()};
}
export function leaseDisjoint(paths,q){
 if(!Array.isArray(paths)||!paths.length||paths.some(p=>!canonicalPath(p))||!["CLEAR","QUARANTINE"].includes(q?.state)||!Array.isArray(q.paths)||q.paths.some(p=>!canonicalPath(p)))return false;
 return paths.every(p=>q.paths.every(r=>p!==r&&!p.startsWith(r+"/")&&!r.startsWith(p+"/")));
}

// Scope requests must be exact canonical paths before bytes are hydrated; never
// silently normalise a path supplied by an untrusted agent.
export function exactLeasePaths(paths,max=3){
 if(!Array.isArray(paths)||!Number.isSafeInteger(max)||paths.length<1||paths.length>max||paths.some(p=>!canonicalPath(p)||p.includes("*"))||new Set(paths).size!==paths.length)return null;
 return [...paths].sort();
}
// Custody imports may originate on a stale branch. Both sides of every rename,
// immutable source head, complete manifest and the signed lease base are required.
export function importManifest(v,leasedBase,sourceHead){
 if(!SHA.test(leasedBase)||!SHA.test(sourceHead)||v?.base_commit?.sha!==leasedBase||v.merge_base_commit?.sha!==leasedBase)return null;
 return exactPathManifest(v,leasedBase,sourceHead);
}
