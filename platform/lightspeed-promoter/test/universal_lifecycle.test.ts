import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UniversalDeliveryCoordinator, certificatePayload, type OptimusFitnessCertificate } from "../src/universal_lifecycle.ts";

const SHA = "a".repeat(40), BASE = "b".repeat(40), NOW = 1796397490000;
async function fixture() {
  const keys = await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"}, true, ["sign","verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk",keys.publicKey);
  let clock = NOW - 5000;
  const coord = new UniversalDeliveryCoordinator({optimus:{publicJwk,services:["websites","apis"]}},()=>clock);
  const tx = coord.discover({candidateId:"candidate",instructionId:"instruction",affectedServices:["websites"],exactTreeSha:SHA,testedBaseOid:BASE,lastKnownGoodSha:BASE});
  coord.recordRehearsal(tx,"run",true);
  coord.recordPreVerification(tx,SHA,true);
  coord.promote(tx,{kind:"PR_CERTIFIED_HEAD_MERGE",prNumber:1,certifiedHeadOid:SHA,testedBaseOid:BASE},BASE);
  coord.recordDeploymentConvergence(tx,"deployment",true);
  clock=NOW;
  const proofs = ["artifact_identity","operational_behaviour","independent_effect"].map((proofClass,i)=>({proofClass,provenanceSource:"source"+i,observerPlane:"plane"+i,observedArtifactSha:SHA,passed:true,observedAtMs:NOW-1000,evidenceDigest:String(i+1).repeat(64)})) as unknown as OptimusFitnessCertificate["proofs"];
  const cert: OptimusFitnessCertificate={certificateId:"cert",candidateId:tx.candidateId,instructionId:tx.instructionId,serviceClass:"websites",exactTreeSha:SHA,deploymentId:"deployment",verifierAuthorityId:"optimus",chronosClockId:"chronos",es256Signature:"",issuedAtMs:NOW,proofs};
  const sign = async (c:OptimusFitnessCertificate):Promise<OptimusFitnessCertificate>=>({...c,es256Signature:Buffer.from(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},keys.privateKey,new TextEncoder().encode(certificatePayload(c)))).toString("base64url")});
  return {coord,tx,cert,sign};
}

describe("LightSpeed independent certificate admission",()=>{
  it("admits three distinct signed exact deployment proofs",async()=>{
    const {coord,tx,cert,sign}=await fixture();
    await coord.proveAndCertify(tx,[await sign(cert)]);
    assert.equal(tx.stage,"08_SUSTAINING");
    assert.equal(coord.outbox.filter(e=>e.eventType==="DELIVERY_OBLIGATION_SETTLED").length,1);
  });
  for (const [name,change] of [
    ["forged signature",(c:OptimusFitnessCertificate)=>({...c,es256Signature:"A".repeat(86)})],
    ["wrong candidate",(c:OptimusFitnessCertificate)=>({...c,candidateId:"other"})],
    ["wrong instruction",(c:OptimusFitnessCertificate)=>({...c,instructionId:"other"})],
    ["wrong deployment",(c:OptimusFitnessCertificate)=>({...c,deploymentId:"other"})],
    ["untrusted signer",(c:OptimusFitnessCertificate)=>({...c,verifierAuthorityId:"unknown"})],
    ["self signer",(c:OptimusFitnessCertificate)=>({...c,verifierAuthorityId:"lightspeed-promoter"})],
    ["wrong artifact",(c:OptimusFitnessCertificate)=>({...c,exactTreeSha:BASE})],
    ["stale issue",(c:OptimusFitnessCertificate)=>({...c,issuedAtMs:NOW-900001})],
    ["future issue",(c:OptimusFitnessCertificate)=>({...c,issuedAtMs:NOW+1})],
    ["duplicate evidence",(c:OptimusFitnessCertificate)=>({...c,proofs:c.proofs.map(p=>({...p,evidenceDigest:"1".repeat(64)})) as unknown as typeof c.proofs})],
    ["pre-deployment observation",(c:OptimusFitnessCertificate)=>({...c,proofs:c.proofs.map(p=>({...p,observedAtMs:NOW-6000})) as unknown as typeof c.proofs})]
  ] as const) it("refuses "+name,async()=>{
    const {coord,tx,cert,sign}=await fixture();
    const changed=change(cert);
    await coord.proveAndCertify(tx,[name==="forged signature"?changed:await sign(changed)]);
    assert.equal(tx.stage,"ROLLING_BACK");
    assert.equal(Object.keys(tx.certificates).length,0);
    assert.equal(coord.outbox.some(e=>e.eventType==="DELIVERY_OBLIGATION_SETTLED"),false);
  });
  it("refuses post-signature tampering",async()=>{
    const {coord,tx,cert,sign}=await fixture();
    await coord.proveAndCertify(tx,[{...await sign(cert),chronosClockId:"tampered"}]);
    assert.equal(tx.stage,"ROLLING_BACK");
  });
  it("refuses duplicate service certificates",async()=>{
    const {coord,tx,cert,sign}=await fixture();
    const signed=await sign(cert);
    await coord.proveAndCertify(tx,[signed,signed]);
    assert.equal(tx.stage,"ROLLING_BACK");
  });
});
