import test from "node:test";
import assert from "node:assert/strict";
import {exactPathManifest,assessPathFence,dependencyQuarantine,leaseDisjoint} from "../src/path-fence.mjs";
const a="a".repeat(40),b="b".repeat(40);
const compare={status:"ahead",base_commit:{sha:a},merge_base_commit:{sha:a},behind_by:0,ahead_by:1,total_commits:1,commits:[{sha:b}],files:[{filename:"docs/new",previous_filename:".github/workflows/x",status:"renamed"}]};
test("exact manifests include both rename paths and reject ambiguity",()=>{
 assert.deepEqual(exactPathManifest(compare,a,b),[".github/workflows/x","docs/new"]);
 assert.equal(assessPathFence(exactPathManifest(compare,a,b)).reason,"D1_SEAL_REQUIRED");
 assert.equal(exactPathManifest({...compare,files:Array(300).fill(compare.files[0])},a,b),null);
 assert.equal(exactPathManifest({...compare,commits:[{sha:a}]},a,b),null);
 assert.equal(exactPathManifest({...compare,files:[{filename:"docs/x",status:"renamed"}]},a,b),null);
 assert.equal(exactPathManifest({...compare,files:[{filename:"docs/../x",status:"modified"}]},a,b),null);
 assert.equal(assessPathFence(null).ok,false);
});
test("dependency quarantine transitively fences dependents, unknown ownership refuses",()=>{
 const g={schema:"meridian.workspace.dependencies.v1",baseline:a,trunk:b,components:[{id:"lib",roots:["lib"],depends_on:[]},{id:"app",roots:["app"],depends_on:["lib"]},{id:"ui",roots:["ui"],depends_on:["app"]},{id:"other",roots:["other"],depends_on:[]}]};
 const q=dependencyQuarantine(["lib/x"],g,a,b);
 assert.deepEqual(q.components,["app","lib","ui"]);
 assert.equal(leaseDisjoint(["other/x"],q),true);
 assert.equal(leaseDisjoint(["ui/x"],q),false);
 assert.equal(leaseDisjoint(["other/x"],dependencyQuarantine(["unmapped"],g,a,b)),false);
 assert.equal(leaseDisjoint(["other/x"],dependencyQuarantine(["lib/x"],{...g,trunk:a},a,b)),false);
});
