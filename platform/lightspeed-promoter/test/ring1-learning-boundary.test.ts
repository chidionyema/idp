import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {deterministicBatch} from "../src/queue-observation.mjs";
import {analyseQueue} from "../scripts/learn-offline.mjs";
test("invalid bounds fall back to serial",()=>{
 assert.equal(deterministicBatch(0,8),0);assert.equal(deterministicBatch(20,8),8);
 for(const cap of [0,9,NaN,null,-1,1.5])assert.equal(deterministicBatch(20,cap),1);
 assert.equal(deterministicBatch(2,8),2);
});
test("authority paths do not import or call research",()=>{
 for(const p of ["../src/queue-engine.ts","../src/sovereign.ts","../scripts/release-batch.mjs"]){
  const src=readFileSync(new URL(p,import.meta.url),"utf8");
  assert.doesNotMatch(src,/from ["'][^"']*queue-learning[.]mjs["']/);
  assert.doesNotMatch(src,/\b(?:chooseBatch|policyTournament|queueForecast|pressureForecast|checkIntelligence|releaseForecast)\s*\(/);
 }
});
test("offline research cannot activate a policy",()=>{
 const input={schema:"meridian.lightspeed.queue-observations.v1",clock_minutes:5,target:"test",history:[],pressure:[]};
 const result=analyseQueue(input);assert.equal(result.authority,"RESEARCH_ONLY");assert.equal(result.active_policy_sha,null);assert.equal(result.operational_certified,false);assert.match(result.observation_sha256,/^[a-f0-9]{64}$/);
 assert.throws(()=>analyseQueue({...input,history:Array(201).fill({})}),/invalid bounded/);
});
