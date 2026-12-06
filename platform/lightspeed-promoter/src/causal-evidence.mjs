// Signed evidence admission, not a release or strike authority.
import {causalIsolation} from "./causal-isolation.mjs";
import {verifyDualAuthority} from "./signed-policy.mjs";
const SHA=/^[a-f0-9]{40}$/;
const DIGEST=/^[a-f0-9]{64}$/;
const ID=/^[A-Za-z0-9._:-]{1,128}$/;
export function causalEvidencePayload(p){
 return JSON.stringify(["LIGHTSPEED-CAUSAL-EVIDENCE-V1",p.target,p.batch_id,p.epoch,p.previous_sha,p.instruction_id,p.issued_at_ms,p.expires_at_ms,p.conscience_id,p.genesis_id,p.graph,p.observations]);
}
export function evidenceMatches(p,target,batch,now){
 return !!p&&p.schema==="LIGHTSPEED-CAUSAL-EVIDENCE-V1"&&p.target===target&&p.batch_id===batch?.id&&
  Number.isSafeInteger(p.epoch)&&p.epoch>=1&&(p.previous_sha===null||DIGEST.test(p.previous_sha??""))&&
  ID.test(p.instruction_id??"")&&ID.test(p.conscience_id??"")&&ID.test(p.genesis_id??"")&&p.conscience_id!==p.genesis_id&&
  Number.isSafeInteger(now)&&Number.isSafeInteger(p.issued_at_ms)&&Number.isSafeInteger(p.expires_at_ms)&&
  p.issued_at_ms<=now&&now<p.expires_at_ms&&p.expires_at_ms-p.issued_at_ms<=86400000&&
  SHA.test(batch.base??"")&&SHA.test(batch.tip??"")&&p.graph?.base===batch.base&&p.graph?.tip===batch.tip&&
  Array.isArray(batch.members)&&Array.isArray(p.graph.nodes)&&p.graph.nodes.length===batch.members.length&&
  p.graph.nodes.every((n,j)=>n?.id===batch.members[j][0]&&n.head===batch.members[j][1])&&
  Array.isArray(p.observations)&&p.observations.length<=1024;
}
export function appendOnlyEvidence(prior,p){
 if(!prior)return p.epoch===1&&p.previous_sha===null;
 if(p.epoch!==prior.epoch+1||p.previous_sha!==prior.sha)return false;
 const old=prior.evidence;
 return JSON.stringify(old.graph)===JSON.stringify(p.graph)&&old.observations.length<p.observations.length&&
  old.observations.every((o,j)=>JSON.stringify(o)===JSON.stringify(p.observations[j]));
}
export async function admitCausalEvidence(p,target,batch,now,trust,own,trees){
 if(!evidenceMatches(p,target,batch,now)||!SHA.test(trees?.base??"")||!SHA.test(trees?.tip??""))return null;
 const full=(1<<batch.members.length)-1;
 if(p.observations.some(o=>!o||(o.mask===0&&o.tree!==trees.base)||(o.mask===full&&o.tree!==trees.tip)))return null;
 const result=causalIsolation({base:batch.base,tip:batch.tip,graph:p.graph,observations:p.observations,availableSlots:0,reservedSlots:1});
 // Structural invalidity never becomes accepted evidence. No execution slots are
 // inferred from a signed receipt; reserve capacity independently at dispatch.
 if(result.state==="UNKNOWN"&&result.reason!=="EMERGENCY_CAPACITY_RESERVED"&&result.reason!=="INCOMPLETE_CAUSAL_EVIDENCE")return null;
 const canonical=causalEvidencePayload(p);
 if(canonical.length>500000||!await verifyDualAuthority(p,canonical,trust,own))return null;
 return {canonical,result};
}
