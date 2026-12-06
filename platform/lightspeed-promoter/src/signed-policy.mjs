// Ring 1: signed immutable scalar policy; no training, randomness or external RPC.
const DIGEST=/^[a-f0-9]{64}$/;
const ID=/^[A-Za-z0-9._:-]{1,128}$/;
export const MAX_POLICY_TTL_MS=86400000;
export function policyPayload(p){
 return JSON.stringify(["LIGHTSPEED-POLICY-V1",p.target,p.epoch,p.previous_sha,p.instruction_id,p.issued_at_ms,p.not_before_ms,p.expires_at_ms,p.batch_ceiling,p.emergency_reserved_slots,p.evidence_sha,p.shadow_receipt_sha,p.conscience_id,p.genesis_id]);
}
export function validPolicy(p,target,now){
 return !!p&&p.schema==="LIGHTSPEED-POLICY-V1"&&p.target===target&&typeof target==="string"&&
  Number.isSafeInteger(p.epoch)&&p.epoch>=1&&(p.previous_sha===null||DIGEST.test(p.previous_sha??""))&&
  ID.test(p.instruction_id??"")&&ID.test(p.conscience_id??"")&&ID.test(p.genesis_id??"")&&p.conscience_id!==p.genesis_id&&
  Number.isSafeInteger(now)&&Number.isSafeInteger(p.issued_at_ms)&&Number.isSafeInteger(p.not_before_ms)&&Number.isSafeInteger(p.expires_at_ms)&&
  p.issued_at_ms<=p.not_before_ms&&p.not_before_ms<=now&&now<p.expires_at_ms&&p.expires_at_ms-p.issued_at_ms<=MAX_POLICY_TTL_MS&&
  Number.isInteger(p.batch_ceiling)&&p.batch_ceiling>=1&&p.batch_ceiling<=8&&p.emergency_reserved_slots===1&&
  DIGEST.test(p.evidence_sha??"")&&DIGEST.test(p.shadow_receipt_sha??"");
}
function publicKey(k){return k&&k.kty==="EC"&&k.crv==="P-256"&&typeof k.x==="string"&&typeof k.y==="string"&&k.d===undefined;}
function same(a,b){return a?.x===b?.x&&a?.y===b?.y;}
export async function verifyPolicy(p,target,now,trust,own){
 if(!validPolicy(p,target,now))return false;
 return verifyDualAuthority(p,policyPayload(p),trust,own);
}
export async function verifyDualAuthority(p,payload,trust,own){
 if(!p||typeof payload!=="string"||!own?.x||!own?.y)return false;
 const c=trust?.conscience,g=trust?.genesis;
 if(c?.id!==p.conscience_id||g?.id!==p.genesis_id||!publicKey(c?.publicJwk)||!publicKey(g?.publicJwk)||
  same(c.publicJwk,g.publicJwk)||same(c.publicJwk,own)||same(g.publicJwk,own))return false;
 try{
  const data=new TextEncoder().encode(payload);
  const verify=async(k,s)=>{
   if(typeof s!=="string"||!(/^[A-Za-z0-9+/]{86}==$/.test(s)))return false;
   const sig=Uint8Array.from(atob(s),x=>x.charCodeAt(0));
   const key=await crypto.subtle.importKey("jwk",k,{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
   return crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key,sig,data);
  };
  return await verify(c.publicJwk,p.conscience_signature)&&await verify(g.publicJwk,p.genesis_signature);
 }catch{return false;}
}
export function nextPolicyEpoch(prior,epoch,previous){
 return prior?epoch===prior.epoch+1&&previous===prior.policy_sha:epoch===1&&previous===null;
}
