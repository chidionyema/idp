// Exact serving and candidate source, shared isolated storage. Scope: append/fold only.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
export function migrationPlan(oldConfig,newConfig){
 const parse=s=>s.split(/^\s*\[\[migrations\]\]\s*$/m).slice(1).map(c=>c.split(/^\s*\[/m)[0].split(/\r?\n/).map(x=>x.replace(/\s*#.*$/,"").trim()).filter(Boolean).join("\n"));
 const old=parse(oldConfig),next=parse(newConfig),tags=new Set();
 if(next.length<old.length||old.some((v,i)=>v!==next[i]))throw Error("MIGRATION_HISTORY_REWRITE");
 for(const v of next){const tag=v.match(/^tag\s*=\s*"([^"]+)"$/m)?.[1];if(!tag||tags.has(tag))throw Error("INVALID_MIGRATION_TAG");tags.add(tag)}
 for(const v of next.slice(old.length)){
  const lines=v.split("\n");
  if(lines.length!==2||!lines.some(l=>/^tag\s*=\s*"[^"]+"$/.test(l))||!lines.some(l=>/^new_(?:sqlite_)?classes\s*=\s*\[\s*"[A-Za-z_$][\w$]*"(?:\s*,\s*"[A-Za-z_$][\w$]*")*\s*\]$/.test(l)))throw Error("CONTRACTION_REQUIRES_SEPARATE_AUTHORITY");
 }
 return {prior:old.length,next:next.length,mode:"APPEND_ONLY"};
}
function memory(){
 const m=new Map(),storage={async get(k){return structuredClone(m.get(k))},async put(k,v){m.set(k,structuredClone(v))},async list({prefix}){return new Map([...m].filter(([k])=>k.startsWith(prefix)).map(([k,v])=>[k,structuredClone(v)]))},async transaction(fn){const pre=new Map(m);try{return await fn(storage)}catch(e){m.clear();for(const [k,v] of pre)m.set(k,v);throw e}},async getAlarm(){return null},async setAlarm(){}};
 return {storage,getWebSockets:()=>[]};
}
export async function roundTrip(Old,Next){
 const state=memory(),old=new Old(state,{}),next=new Next(state,{}),at=Date.now();
 const event=(subject,value,extra={})=>({source:"compatibility-gate",kind:"optimus",subject,status:"DIRECT",value,ts:at,interval_s:900,...extra});
 const append=async(obj,body)=>{const r=await obj.fetch(new Request("https://isolated/append",{method:"POST",body:JSON.stringify(body)}));assert.equal(r.status,200);const ack=await r.json();assert.equal(ack.accepted,Array.isArray(body)?body.length:1);return ack.seq};
 const snap=obj=>obj.snapshot(at);
 const expect=(s,k,v)=>{assert.equal(s.subjects["optimus:"+k].status,"DIRECT");assert.deepEqual(s.subjects["optimus:"+k].value,v)};
 const a={amount_minor:0,enabled:false,labels:["original"],nested:{version:1}},b={amount_minor:17,enabled:true,labels:["expanded"],nested:{version:1,additive:"preserve"},extra:{unknown_to_old:true}};
 assert.equal(await append(old,[event("shared",a),event("zero",0),event("false",false)]),3);
 const before=await snap(next);expect(before,"shared",a);expect(before,"zero",0);expect(before,"false",false);
 assert.equal(await append(next,[event("shared",b),event("next-only",{schema:"v2",nullable:null}),event("unavailable",null,{status:"BLIND",reason:"fixture"})]),6);
 const rollback=await snap(old);expect(rollback,"shared",b);expect(rollback,"next-only",{schema:"v2",nullable:null});assert.equal(rollback.subjects["optimus:unavailable"].status,"BLIND");
 const edited={...rollback.subjects["optimus:shared"].value,amount_minor:18};
 assert.equal(await append(old,event("shared",edited)),7);
 const resumed=await snap(next);expect(resumed,"shared",edited);expect(resumed,"next-only",{schema:"v2",nullable:null});expect(resumed,"zero",0);expect(resumed,"false",false);
 assert.equal((await snap(old)).hash,resumed.hash);
 return {scope:"estate-live-state.append-fold",checks:7,snapshot_sha:resumed.hash};
}
async function main(){
 const [baseline,candidate,oldRoot]=process.argv.slice(2);
 if(!/^[a-f0-9]{40}$/.test(baseline??"")||!/^[a-f0-9]{40}$/.test(candidate??"")||!oldRoot)throw Error("EXACT_REVISION_REQUIRED");
 const old=resolve(oldRoot),cur=resolve(import.meta.dirname,"../../..");
 const actual=root=>execFileSync("git",["-C",root,"rev-parse","HEAD"],{encoding:"utf8"}).trim();
 assert.equal(actual(old),baseline);assert.equal(actual(cur),candidate);
 const mod="platform/estate-live-state/src/live-state-do.mjs",cfg="platform/estate-live-state/wrangler.toml";
 const [a,b]=await Promise.all([import(pathToFileURL(resolve(old,mod))),import(pathToFileURL(resolve(cur,mod)))]);
 const migration=migrationPlan(await readFile(resolve(old,cfg),"utf8"),await readFile(resolve(cur,cfg),"utf8"));
 const receipt={schema:"meridian.release.compatibility.v1",baseline,candidate,migration,...await roundTrip(a.EstateLiveStateDO,b.EstateLiveStateDO),full_estate_compatibility:false,operational_certified:false};
 console.log(JSON.stringify({...receipt,receipt_sha256:createHash("sha256").update(JSON.stringify(receipt)).digest("hex")}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
