// Offline research: previously authorised observations only, no credentials or RPC.
import {readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {chooseBatch,queueForecast,pressureForecast,checkIntelligence,policyTournament,releaseForecast} from "../src/queue-learning.mjs";
export function analyseQueue(input,waiting=8){
 if(input?.schema!=="meridian.lightspeed.queue-observations.v1"||!Number.isFinite(input.clock_minutes)||!Array.isArray(input.history)||input.history.length>200||!Array.isArray(input.pressure)||input.pressure.length>60)throw Error("invalid bounded observation export");
 const now=input.clock_minutes,h=input.history;
 return {schema:"meridian.lightspeed.policy-research.v1",authority:"RESEARCH_ONLY",target:input.target,observation_sha256:createHash("sha256").update(JSON.stringify(input)).digest("hex"),as_of_minutes:now,batchRecommendation:chooseBatch(h,waiting,8),forecast:queueForecast(h,now,input.active??null),pressure:pressureForecast(input.pressure,now),checks:checkIntelligence(h,now),policyResearch:policyTournament(h,now,waiting,8),active_policy_sha:null,operational_certified:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const input=JSON.parse(await readFile(process.argv[2],"utf8"));
 console.log(JSON.stringify(input.schema==="meridian.lightspeed.queue-observations.v1"?analyseQueue(input,Number(process.argv[3]??8)):{schema:"meridian.lightspeed.release-research.v1",authority:"RESEARCH_ONLY",forecast:releaseForecast(input.runs,input.options),operational_certified:false}));
}
