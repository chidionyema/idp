import test from "node:test";
import assert from "node:assert/strict";
import {proveIssueIntelligence} from "../scripts/prove-issue-intelligence.mjs";
const expectedClasses=[{class:"a",status:"open"},{class:"b"}];
const good={status:"DIRECT",ts:1000,value:{authority:"observation_only_no_settlement",classes_total:2,class_dispositions:[{id:"a",status:"open"},{id:"b",status:"unspecified"}]}};
const run=(atom=good,anonymous=401,sha="abc")=>proveIssueIntelligence({base:"https://test",readToken:"r",ingestToken:"i",expectedClasses,expectedSha:"abc",now:()=>1000,fetchImpl:async(url,init)=>{
const p=new URL(url).pathname;
const resp=(body,status=200)=>({ok:status===200,status,json:async()=>body,text:async()=>String(body)});
if(p==="/health")return resp({schema:"estate-live-state.v1",commit_sha:sha});
if(p==="/issue-audit")return resp('id="classRows" id="archiveRows"');
if(p==="/api/issue-audit/tick"){assert.equal(init.method,"POST");assert.equal(init.headers.authorization,"Bearer i");return resp({status:"scanned-step"});}
if(p==="/api/issue-audit")return init.headers.authorization?resp({class_ledger:{records:[{id:"a",declared_status:"open"},{id:"b",declared_status:"unspecified"}]},historical_readback:{archive:Array(15).fill({}),canonical:{incident_count:24}},coverage:"INCOMPLETE",total_rows:1}):resp({},anonymous);
return resp({subjects:{"issue-intelligence:estate":atom},seq:10});
}});
test("exact identity, partial issue coverage and historical receipt are independently read back",async()=>{const r=await run();assert.equal(r.ok,true,r.error);assert.equal(r.coverage,"INCOMPLETE");});
test("wrong SHA, public report, absent or stale atom and wrong classes cannot pass",async()=>{for(const r of await Promise.all([run(good,401,"wrong"),run(good,200),run({}),run({...good,ts:-200000}),run({...good,value:{...good.value,class_dispositions:[]}})]))assert.equal(r.ok,false);});
