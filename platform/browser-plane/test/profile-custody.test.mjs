import test from "node:test";
import assert from "node:assert/strict";
import {encryptProfile,decryptProfile} from "../src/profile-custody.mjs";
const a={tenantId:"meridian",namespace:"spine:ring1",principalId:"otto"};
const origins=["https://github.com"];
const state={cookies:[{name:"session",value:"synthetic-only",domain:"github.com",path:"/",secure:true,httpOnly:true}],origins:[{origin:"https://github.com",localStorage:[{name:"fixture",value:"synthetic-state"}]}]};
const key=()=>crypto.getRandomValues(new Uint8Array(32));
test("authenticated profile survives serialization and fresh key import",async()=>{
  const k=key(),blob=await encryptProfile(k,a,"fixture",state,origins);
  const copied=JSON.parse(JSON.stringify(blob));
  assert.deepEqual(await decryptProfile(new Uint8Array(k),a,"fixture",copied,origins),state);
  assert.ok(!JSON.stringify(blob).includes("synthetic"));
  const second=await encryptProfile(k,a,"fixture",state,origins);
  assert.notEqual(blob.iv,second.iv);
  assert.notEqual(blob.ciphertext,second.ciphertext);
});
test("tenant, principal, namespace, profile and key substitution fail",async()=>{
  const k=key(),blob=await encryptProfile(k,a,"fixture",state,origins);
  for(const other of [{...a,tenantId:"other"},{...a,principalId:"concierge"},{...a,namespace:"venture:ring1"}]) await assert.rejects(()=>decryptProfile(k,other,"fixture",blob,origins),/PROFILE_AUTHENTICATION_FAILED/);
  await assert.rejects(()=>decryptProfile(k,a,"other",blob,origins));
  await assert.rejects(()=>decryptProfile(key(),a,"fixture",blob,origins));
  await assert.rejects(()=>decryptProfile(k,a,"fixture",{...blob,ciphertext:(blob.ciphertext[0]==="0"?"1":"0")+blob.ciphertext.slice(1)},origins));
});
test("cookie and storage scope cannot expand during restore",async()=>{
  const k=key(),blob=await encryptProfile(k,a,"fixture",state,origins);
  for(const domain of [".github.com","evil.com","github.com.evil.com"]) await assert.rejects(()=>encryptProfile(k,a,"fixture",{...state,cookies:[{...state.cookies[0],domain}]},origins));
  await assert.rejects(()=>encryptProfile(k,a,"fixture",{...state,cookies:[{...state.cookies[0],secure:false}]},origins));
  await assert.rejects(()=>encryptProfile(k,a,"fixture",{...state,origins:[{origin:"https://evil.com",localStorage:[]}]},origins));
  await assert.rejects(()=>decryptProfile(k,a,"fixture",blob,[]));
  await assert.rejects(()=>encryptProfile(new Uint8Array(16),a,"fixture",state,origins));
  await assert.rejects(()=>encryptProfile(k,a,"fixture",{...state,origins:[{origin:origins[0],localStorage:[{name:"large",value:"x".repeat(300000)}]}]},origins));
});
