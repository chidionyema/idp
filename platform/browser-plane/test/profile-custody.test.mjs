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
  for(const origin of ["https://github.com:444","https://user@github.com","https://github.com/extra","https://localhost","https://tinyfish.ai","https://agent.tinyfish.ai","https://127.0.0.1"]) await assert.rejects(()=>encryptProfile(k,a,"fixture",{cookies:[],origins:[]},[origin]),/PROFILE_ORIGIN_POLICY_INVALID/);
});

import {profileRepository} from "../src/profile-custody.mjs";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const migration=readFileSync(new URL("../migrations/0003_browser_profiles.sql",import.meta.url),"utf8");
function d1(db){return {prepare(sql){return {bind(...args){return {async run(){return {meta:{changes:db.prepare(sql).run(...args).changes}}},async first(){return db.prepare(sql).get(...args)??null}}}}}}}
test("real SQLite restart, CAS race, rollback ciphertext and revocation",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"meridian-profile-"));
  let db;
  try {
    const file=join(dir,"profiles.sqlite"), k=key();
    db=new DatabaseSync(file);db.exec(migration);
    let repo=profileRepository(d1(db),k);
    assert.equal((await repo.save(a,"fixture",0,state,origins)).revision,1);
    const old=db.prepare("SELECT envelope_json FROM browser_profiles_v1").get().envelope_json;
    db.close(); db=new DatabaseSync(file); repo=profileRepository(d1(db),k);
    assert.deepEqual((await repo.load(a,"fixture",origins)).state,state);
    const races=await Promise.allSettled([repo.save(a,"fixture",1,state,origins),repo.save(a,"fixture",1,state,origins)]);
    assert.equal(races.filter(r=>r.status==="fulfilled").length,1);
    assert.equal(races.filter(r=>r.status==="rejected").length,1);
    const current=db.prepare("SELECT envelope_json FROM browser_profiles_v1").get().envelope_json;
    db.prepare("UPDATE browser_profiles_v1 SET envelope_json=?").run(old);
    await assert.rejects(()=>repo.load(a,"fixture",origins),/PROFILE_AUTHENTICATION_FAILED/);
    db.prepare("UPDATE browser_profiles_v1 SET envelope_json=?").run(current);
    await assert.rejects(()=>repo.load({...a,principalId:"other"},"fixture",origins),/PROFILE_UNAVAILABLE/);
    assert.equal((await repo.revoke(a,"fixture",2)).revision,3);
    assert.equal(db.prepare("SELECT envelope_json FROM browser_profiles_v1").get().envelope_json,null);
    await assert.rejects(()=>repo.load(a,"fixture",origins),/PROFILE_UNAVAILABLE/);
    await assert.rejects(()=>repo.save(a,"fixture",0,state,origins),/PROFILE_CAS_OR_REVOKED/);
    await assert.rejects(()=>repo.save(a,"fixture",3,state,origins),/PROFILE_CAS_OR_REVOKED/);
  }finally{db?.close();rmSync(dir,{recursive:true,force:true});}
});
