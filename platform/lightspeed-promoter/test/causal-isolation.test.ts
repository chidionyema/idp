import test from "node:test";
import assert from "node:assert/strict";
import {causalIsolation} from "../src/causal-isolation.mjs";
const base="a".repeat(40),tip="b".repeat(40),context_sha="c".repeat(64);
const graph={schema:"meridian.patch.dependencies.v1",base,tip,nodes:[{id:"A",head:"1".repeat(40),depends_on:[],prior_weight:9},{id:"B",head:"2".repeat(40),depends_on:[],prior_weight:1},{id:"C",head:"3".repeat(40),depends_on:["A"]}]};
const obs=(mask:number,verdict:string,run:number)=>({base,tip,mask,tree:mask.toString(16).padStart(40,"0"),context_sha,receipt_sha:run.toString(16).padStart(64,"0"),run_id:"run-"+run,verdict});
const run=(observations:any[]=[],extra:any={})=>causalIsolation({base,tip,graph,observations,availableSlots:9,reservedSlots:1,maxProbes:8,...extra});
test("ancestor closure, bounded capacity, no invalid subset",()=>{
 const v=run([obs(0,"PASS",1),obs(7,"FAIL",2),obs(7,"FAIL",3)]);
 assert.equal(v.closedSubsetCount,6);assert.ok(v.next.every((x:any)=>!(x.mask&4)||x.mask&1));
 assert.equal(run([],{availableSlots:1}).next.length,0);
 assert.equal(run([],{graph:{...graph,nodes:[{...graph.nodes[0],depends_on:["B"]},...graph.nodes.slice(1)]}}).state,"UNKNOWN");
});
test("same tree inconsistent gate evidence is P0 and assigns no strikes",()=>{
 const v=run([obs(7,"PASS",1),obs(7,"FAIL",2)]);
 assert.equal(v.state,"P0_GATE_NONDETERMINISM");assert.deepEqual(v.strikes,[]);assert.deepEqual(v.next,[]);
});
test("minimal interaction is only reported with every proper closed subset passing",()=>{
 const x=[obs(0,"PASS",1),obs(7,"FAIL",2),obs(7,"FAIL",3),obs(1,"PASS",4),obs(2,"PASS",5),obs(3,"FAIL",6),obs(3,"FAIL",7),obs(5,"PASS",8)];
 const v=run(x);assert.equal(v.state,"MINIMAL_FAILURE_CLOSURES_OBSERVED");assert.deepEqual(v.minimal,[{mask:3,members:["A","B"],kind:"INTERACTION_OR_DEPENDENCY_CLOSURE"}]);assert.deepEqual(v.strikes,[]);
 assert.equal(run(x.filter(z=>z.mask!==2)).minimal.length,0);
});
test("changed contexts and tree identities cannot establish causality",()=>{
 assert.equal(run([obs(7,"FAIL",1),{...obs(7,"FAIL",2),tree:"d".repeat(40)}]).state,"UNKNOWN");
 assert.equal(run([obs(7,"FAIL",1),{...obs(7,"FAIL",2),context_sha:"d".repeat(64)}]).state,"UNKNOWN");
 assert.equal(run([obs(4,"PASS",1)]).state,"UNKNOWN");
});
