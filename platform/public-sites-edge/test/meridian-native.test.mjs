import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {handleRequest} from "../src/index.mjs";
const env={ESTATE_ZONE:"example.test",MERIDIAN_NATIVE_REQUIRED:"true"};
test("native binding receives apex and www, and preserves POST exactly once",async()=>{
  for(const host of ["example.test","www.example.test"]){
    let calls=0;
    const request=new Request("https://"+host+"/api/contact?tag=one",{method:"POST",body:"{}",headers:{"content-type":"application/json"}});
    const response=await handleRequest(request,{...env,MERIDIAN_WEB:{fetch:async r=>{calls++;assert.equal(r.url,request.url);assert.equal(await r.text(),"{}");return new Response("native")}}},()=>{throw Error("external fetch forbidden")});
    assert.equal(calls,1);assert.equal(await response.text(),"native");
  }
});
test("native absence or failure refuses without external fallback",async()=>{
  for(const bindings of [{},{MERIDIAN_WEB:{fetch:async()=>{throw Error("unavailable")}}}]){
    let external=0;
    const result=await handleRequest(new Request("https://example.test/"),{...env,...bindings},()=>{external++;return new Response("legacy")});
    assert.equal(result.status,503);assert.equal(external,0);
  }
});


test("native release resolves only the existing authorised commercial vault destination",()=>{
 const active=readFileSync(new URL("../../../.github/workflows/public-sites-edge.yml",import.meta.url),"utf8");
 const prior=readFileSync(new URL("../../../platform/meridian/deployment.yaml",import.meta.url),"utf8");
 const caller=readFileSync(new URL("../../../.github/workflows/merdian-public-release.yml",import.meta.url),"utf8");
 assert.match(prior,/key: otto-staging-telegram, property: token/);
 assert.match(prior,/key: notify-apprise-founder-telegram, property: chat/);
 assert.ok(active.includes('read("otto-staging-telegram","token")'));
 assert.ok(active.includes('read("notify-apprise-founder-telegram","chat")'));
 assert.ok(active.includes("steps.contact_authority.outputs.vault == 'yes'"));
 assert.match(caller,/id-token: write[^\n]*\n    uses: \.\/\.github\/workflows\/public-sites-edge\.yml/);
 assert.ok(active.includes('if(!keys) throw Error("Commercial destination is not provisioned; refusing public cutover.")'));
});
