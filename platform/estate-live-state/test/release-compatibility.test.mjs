import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {migrationPlan,roundTrip} from "../scripts/prove-release-compatibility.mjs";
import {remoteBytes} from "../scripts/prove-provider-bytes.mjs";
import {EstateLiveStateDO} from "../src/live-state-do.mjs";
const m='\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["EstateLiveStateDO"]\n';
test("migration history is append-only and contractions fail closed",()=>{
 assert.deepEqual(migrationPlan(m,m),{prior:1,next:1,mode:"APPEND_ONLY"});
 assert.equal(migrationPlan(m,m+'\n[[migrations]]\ntag = "v2"\nnew_sqlite_classes = ["NewDO"]\n').next,2);
 for(const next of ["",m.replace("EstateLiveStateDO","Other"),m+'\n[[migrations]]\ntag = "v2"\ndeleted_classes = ["EstateLiveStateDO"]\n',m+'\n[[migrations]]\ntag = "v1"\nnew_classes = ["Other"]\n'])assert.throws(()=>migrationPlan(m,next));
});
test("real DO implementation round-trip preserves writes and hash",async()=>assert.equal((await roundTrip(EstateLiveStateDO,EstateLiveStateDO)).checks,7));
test("provider witness verifies bytes, not declared metadata",async()=>{
 const code="export default {};\n",sha=createHash("sha256").update(code).digest("hex");
 const raw=()=>new Response(code,{headers:{"content-type":"application/javascript"}});
 assert.equal((await remoteBytes(raw(),"index.js",sha)).artifact_sha256,sha);
 await assert.rejects(remoteBytes(raw(),"index.js","a".repeat(64)),/MISMATCH/);
 const form=new FormData();form.append("metadata",JSON.stringify({main_module:"index.js"}));form.append("index.js",new Blob([code],{type:"application/javascript"}),"index.js");
 assert.equal((await remoteBytes(new Response(form),"index.js",sha)).artifact_sha256,sha);
 form.append("other.js",new Blob(["other"]),"other.js");
 await assert.rejects(remoteBytes(new Response(form),"index.js",sha),/MODULE_SET/);
 await assert.rejects(remoteBytes(new Response(JSON.stringify({artifact_sha256:sha}),{headers:{"content-type":"application/json"}}),"index.js",sha),/FORMAT/);
});
