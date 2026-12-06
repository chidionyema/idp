// Bounded cancellation recovery on the existing edge clock, not a second release authority.
// Only pre-execution cancellations are eligible. The existing workflow owns every gate.
export const RELEASE_FILE="estate-live-state-release.yml";
const KEY="release-recovery:estate-live-state";
const SHA=/^[a-f0-9]{40}$/;
const RUN=/^[1-9][0-9]*$/;
const active=["queued","pending","in_progress","waiting","requested"];
const result=(state,extra={})=>({state,dispatched:false,operational_certified:false,...extra});
export function releasePath(path){
 return typeof path==="string"&&(path===(".github/workflows/"+RELEASE_FILE)||path==="catalog/optimus-metrics.json"||path.startsWith("platform/estate-live-state/"));
}
export function releaseDelta(compare,base,tip){
 if(base===tip)return false;
 if(!SHA.test(base??"")||!SHA.test(tip??"")||compare?.status!=="ahead"||
 compare.base_commit?.sha!==base||compare.merge_base_commit?.sha!==base||compare.behind_by!==0||
 !Array.isArray(compare.files)||compare.files.length>=300)return null;
 for(const f of compare.files){
  if(typeof f?.filename!=="string"||!f.filename||!["added","removed","modified","renamed","copied","changed","unchanged"].includes(f.status)||
  (["renamed","copied"].includes(f.status)&&typeof f.previous_filename!=="string"))return null;
 }
 return compare.files.some(f=>releasePath(f.filename)||releasePath(f.previous_filename));
}
export function preExecutionCancellation(run,jobs){
 return !!run&&RUN.test(String(run.id))&&["push","workflow_dispatch"].includes(run.event)&&run.status==="completed"&&run.conclusion==="cancelled"&&
 jobs?.total_count===jobs?.jobs?.length&&Array.isArray(jobs.jobs)&&jobs.jobs.filter(j=>j.name==="release").length===1&&
 jobs.jobs.some(j=>j.name==="release"&&j.status==="completed"&&j.conclusion==="cancelled"&&(!j.steps||Array.isArray(j.steps)&&j.steps.every(s=>s.status==="queued"||s.conclusion==="skipped"||s.conclusion==="cancelled"&&s.started_at==null)));
}
export async function recoverCancelledRelease({gh,storage,deployed,now}){
 if(!gh||!storage||!SHA.test(deployed??"")||!Number.isSafeInteger(now))return result("UNKNOWN",{reason:"RECOVERY_AUTHORITY_OR_SOURCE_UNAVAILABLE"});
 const prefix="/repos/"+gh.repo,workflow="/actions/workflows/"+RELEASE_FILE+"/runs";
 const get=async path=>{const r=await gh.rest("GET",prefix+path);if(!r.ok)throw Error("READBACK_REFUSED:"+path.split("?")[0]);return r.data};
 const delta=async(a,b)=>a===b?false:releaseDelta(await get("/compare/"+a+"..."+b+"?per_page=1&page=1"),a,b);
 try{
  const main=(await get("/git/ref/heads/main"))?.object?.sha;
  if(!SHA.test(main??""))return result("UNKNOWN",{reason:"MAIN_UNVERIFIED"});
  const outstanding=await delta(deployed,main);
  if(outstanding!==true)return result(outstanding===false?"NO_RELEASE_DEBT":"UNKNOWN",{deployed,main,reason:outstanding===false?null:"SOURCE_DELTA_UNVERIFIED"});
  const last=await storage.get(KEY);
  if(last?.target===main)return result("RECOVERY_ALREADY_ATTEMPTED",{deployed,main,attempt:last});
  // No cancellation, retry or new dispatch while another execution may own the obligation.
  const census=await Promise.all(active.map(status=>get(workflow+"?branch=main&status="+status+"&per_page=100")));
  if(census.some(x=>!Number.isSafeInteger(x?.total_count)||!Array.isArray(x.workflow_runs)||x.total_count!==x.workflow_runs.length))return result("UNKNOWN",{reason:"ACTIVE_CENSUS_INCOMPLETE",deployed,main});
  if(census.some(x=>x.total_count>0))return result("EXISTING_RELEASE_ACTIVE",{deployed,main});
  const recent=await get(workflow+"?branch=main&per_page=100");
  if(!Array.isArray(recent?.workflow_runs))return result("UNKNOWN",{reason:"RUN_HISTORY_UNAVAILABLE",deployed,main});
  const latest=recent.workflow_runs.find(r=>["push","workflow_dispatch"].includes(r.event));
  if(!latest||!SHA.test(latest.head_sha??"")||!RUN.test(String(latest.id)))return result("UNKNOWN",{reason:"NO_EXACT_RELEASE_RUN",deployed,main});
  if(latest.status!=="completed"||latest.conclusion!=="cancelled")return result("RECOVERY_REQUIRES_CAUSAL_REPAIR",{deployed,main,runId:latest.id,conclusion:latest.conclusion??null});
  if(await delta(latest.head_sha,main)!==false)return result("UNKNOWN",{reason:"NEWER_RELEASE_INPUT_OR_UNVERIFIED_ANCESTRY",deployed,main});
  const jobs=await get("/actions/runs/"+latest.id+"/jobs?per_page=100");
  if(!preExecutionCancellation(latest,jobs))return result("RECOVERY_REQUIRES_EFFECT_RECONCILIATION",{deployed,main,runId:latest.id});
  // A previously attempted recovery cannot be reissued on an unrelated source change.
  if(last?.target&&SHA.test(last.target)&&await delta(last.target,main)!==true)return result("RECOVERY_ALREADY_ATTEMPTED",{deployed,main,attempt:last});
  const permissions=await gh.tokenPermissions();
  if(!permissions.ok||permissions.data?.actions!=="write")return result("REFUSED",{reason:"ACTIONS_WRITE_UNAVAILABLE",deployed,main});
  if((await get("/git/ref/heads/main"))?.object?.sha!==main)return result("SOURCE_ADVANCED",{deployed,main});
  const attempt={target:main,baseline:deployed,cancelled_run_id:String(latest.id),phase:"INTENT_BEFORE_RPC",at:now};
  const acquired=await storage.transaction(async tx=>{
   const prior=await tx.get(KEY);
   if(JSON.stringify(prior??null)!==JSON.stringify(last??null))return false;
   await tx.put(KEY,attempt);return true;
  });
  if(!acquired)return result("CONCURRENT_RECOVERY_HELD",{deployed,main});
  // Lost acknowledgement is not permission to retry. The durable intent survives the crash.
  let dispatch;try{dispatch=await gh.dispatchWorkflow(RELEASE_FILE)}catch{dispatch=null}
  const settled={...attempt,phase:dispatch?.ok===true?"DISPATCH_ACCEPTED":"DISPATCH_UNCONFIRMED"};
  await storage.transaction(async tx=>{const current=await tx.get(KEY);if(current?.target===main&&current.phase==="INTENT_BEFORE_RPC")await tx.put(KEY,settled)});
  return result(settled.phase,{deployed,main,attempt:settled,dispatched:dispatch?.ok===true});
 }catch(e){return result("UNKNOWN",{reason:String(e?.message??e).slice(0,180),deployed})}
}
