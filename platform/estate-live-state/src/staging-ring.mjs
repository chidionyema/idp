// Isolated staging can exercise the real fold and Durable Object, never production doors.
const SHA=/^[a-f0-9]{40}$/;
const forbidden=["LIVE_STATE_READ_TOKEN","LIVE_STATE_INGEST_TOKEN","FLEET_GH_APP_ID","FLEET_GH_APP_PEM","TELEGRAM_WEBHOOK_SECRET","TELEGRAM_FOUNDER_CHAT_ID","AGENT_SESSIONS","TOOL_GATEWAY","FLEET_EXCHANGE","PRESENCE","BATCH_GRANTS"];
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json","cache-control":"no-store"}});
export function stagingIsolated(env){
 return env.DEPLOYMENT_RING==="staging"&&!!env.LIVE_STATE&&forbidden.every(k=>env[k]===undefined);
}
export async function handleStaging(request,env,authorize){
 if(!stagingIsolated(env))return json({ok:false,error:"STAGING_BINDING_ISOLATION_UNVERIFIED"},503);
 const url=new URL(request.url),sha=env.COMMIT_SHA;
 if(!SHA.test(sha??""))return json({ok:false,error:"STAGING_REVISION_UNVERIFIED"},503);
 if(url.pathname==="/health"&&request.method==="GET")return json({ok:true,ring:"staging",commit_sha:sha,...(/^[a-f0-9]{64}$/.test(env.RELEASE_ARTIFACT_SHA256??"")?{artifact_sha256:env.RELEASE_ARTIFACT_SHA256}:{}),production_doors:"disabled",operational_certified:false});
 if(url.pathname!=="/api/staging/probe"||!["GET","POST"].includes(request.method))return json({ok:false,error:"STAGING_DOOR_DISABLED"},403);
 const auth=await authorize(request,env.STAGING_PROBE_TOKEN);
 if(!auth.ok)return json({ok:false,error:auth.error},auth.status);
 // Same logical object name as production, distinct script-local DO namespace.
 const stub=env.LIVE_STATE.get(env.LIVE_STATE.idFromName("estate"));
 const subject="staging-probe-"+sha;
 if(request.method==="POST"){
  const res=await stub.fetch(new Request("https://live-state/append",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({source:"staging-isolation",kind:"optimus",subject,status:"DIRECT",value:sha,interval_s:900})}));
  if(!res.ok)return json({ok:false,error:"STAGING_APPEND_REFUSED"},502);
  const ack=await res.json();
  if(ack.accepted!==1)return json({ok:false,error:"STAGING_APPEND_UNVERIFIED"},502);
 }
 const res=await stub.fetch(new Request("https://live-state/snapshot"));
 if(!res.ok)return json({ok:false,error:"STAGING_READBACK_FAILED"},502);
 const snap=await res.json(),marker=snap.subjects?.["optimus:"+subject];
 if(marker?.value!==sha)return json({ok:false,error:"STAGING_MARKER_UNOBSERVED"},404);
 return json({ok:true,ring:"staging",commit_sha:sha,marker:subject,observed_value:marker.value,snapshot_hash:snap.hash??null,operational_certified:false});
}
