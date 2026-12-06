#!/usr/bin/env node
// Ingest every AI Studio app into private custody and put the verdict on the founder surface (idp#9260).
// Runs in GitHub Actions with the estate App's installation token (APP_TOKEN, by name; never printed).
//   LIVE_STATE_URL            default https://live.meridianlabs.cloud
//   LIVE_STATE_INGEST_TOKEN   by name; the beat is posted with it
// Exit 0 every visible app mirrored at its head; 1 pending, none visible or failed (loud, never a pass).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAppRepos, readCustody, readHistory, readBranchInventory, archiveApp, missingHistory, gradeCoverage, persistCensus, beatFor, MIRROR_CAP } from "./aistudio-apps-lib.mjs";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";

const token = process.env.APP_TOKEN ?? "";
const base = process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud";
const entity = SYNC_ENTITIES.find((e) => e.entity_id === "sync:aistudio-app-custody");
const run = (args, env) => new Promise((resolve) => {
  const p = spawn("git", args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  // Keep bounded stderr only in memory; emit a fixed category, never raw output or credentials.
  let diagnostic = "";
  p.stderr.on("data", chunk => { diagnostic = (diagnostic + String(chunk)).slice(-8192); });
  const t = setTimeout(() => p.kill("SIGKILL"), 90_000);
  p.on("close", (code) => {
    clearTimeout(t);
    const reason = /workflow.*(?:permission|refus|scope)|(?:permission|refus).*workflow/i.test(diagnostic) ? "WORKFLOW_PERMISSION" :
      /protected branch|repository rule|GH013|GH006/i.test(diagnostic) ? "PROTECTED_REF" :
      /authentication failed|permission denied|403|not authorized/i.test(diagnostic) ? "AUTHORITY_REFUSED" :
      /large file|exceeds.*limit|GH001/i.test(diagnostic) ? "OBJECT_SIZE" :
      /non-fast-forward|stale info/i.test(diagnostic) ? "STALE_REF" :
      /timed out|connection|could not resolve/i.test(diagnostic) ? "TRANSPORT" : "UNCLASSIFIED";
    resolve({ code: code ?? 1, reason });
  });
  p.on("error", () => { clearTimeout(t); resolve({ code: 1 }); });
});

async function post(grade) {
  const ingest = process.env.LIVE_STATE_INGEST_TOKEN ?? "";
  if (!ingest) { console.log("BLIND   no LIVE_STATE_INGEST_TOKEN: the verdict was measured but not posted"); process.exit(2); }
  const res = await fetch(`${base}/api/heartbeats`, {
    method: "POST",
    headers: { authorization: `Bearer ${ingest}`, "content-type": "application/json" },
    body: JSON.stringify([beatFor(entity.entity_id, grade, entity.interval_s, Date.now())]),
    signal: AbortSignal.timeout(15_000),
  });
  console.log(`beat  ${entity.entity_id}  ${grade.verdict}  HTTP ${res.status}`);
  if (!res.ok) process.exit(1);
}

if (!token) { console.error("BLIND   no APP_TOKEN: the estate App's installation token was not provided"); process.exit(2); }
const list = await listAppRepos({ fetchFn: fetch, token });
if (!list.ok) { console.error(`FAIL    cannot list the App's repositories: ${list.reason}`); await post({ tempo_kind: "anomaly", verdict: "APP_CANNOT_LIST", exit_code: 1, metrics: { reason: list.reason } }); process.exit(1); }
const observedAt = new Date().toISOString();
const publicOnes = list.repos.filter(r=>!r.private);
const expected = list.repos.filter(r=>r.private);
const failures = [];
const apps = [], supplemental = [];
for (const app of [...expected,...list.supplemental.filter(r=>r.private)]) {
  const inventory = await readBranchInventory({fetchFn:fetch,token,app});
  if (!inventory.ok) { failures.push({id:app.id,reason:inventory.reason}); continue; }
  (app.supplemental ? supplemental : apps).push({...app,head:inventory.head,branches:inventory.branches,observed_at:new Date().toISOString()});
}
let custody = await readCustody({fetchFn:fetch,token});
if (!custody.ok) { await post({tempo_kind:"anomaly",verdict:"CUSTODY_UNREADABLE",exit_code:1,metrics:{reason:custody.reason}});process.exit(1); }
let history = await readHistory({fetchFn:fetch,token});
if (!history.ok) { await post({tempo_kind:"anomaly",verdict:"HISTORY_UNREADABLE",exit_code:1,metrics:{reason:history.reason}});process.exit(1); }
const missingKnown=Object.keys(custody.map).filter(id=>!expected.some(a=>a.id===id));
const priorHeads={...custody.map};
const tmp=mkdtempSync(join(tmpdir(),"aistudio-"));
try {
  let done=0;
  const candidates=[...apps,...supplemental].filter(a=>missingHistory(a,history.keys,priorHeads[a.id]).length || (!a.supplemental && priorHeads[a.id]!==a.head));
  for(const app of candidates.slice(0,MIRROR_CAP)) {
    const result=await archiveApp({run,token,app,previous:priorHeads[app.id],history:history.keys,tmp});
    console.log(`${result.ok?"ok     ":"FAIL   "} ${app.id} ${result.ok?"history captured":result.reason}`);
    if(result.ok)done++;else failures.push({id:app.id,reason:result.reason});
  }
  custody=await readCustody({fetchFn:fetch,token});
  history=await readHistory({fetchFn:fetch,token});
  if(!custody.ok||!history.ok){await post({tempo_kind:"anomaly",verdict:"CUSTODY_READBACK_FAILED",exit_code:1,metrics:{}});process.exitCode=1;}
  else {
    // Re-list after copying: a producer changing its refs during the run is not current.
    for(const app of [...apps,...supplemental]){
      const fresh=await readBranchInventory({fetchFn:fetch,token,app});
      if(!fresh.ok||JSON.stringify(fresh.branches)!==JSON.stringify(app.branches))failures.push({id:app.id,reason:"source changed or unreadable during custody"});
      if(missingHistory(app,history.keys,priorHeads[app.id]).length)failures.push({id:app.id,reason:"historical revision missing on readback"});
    }
    const finalList=await listAppRepos({fetchFn:fetch,token});
    const identities=l=>[...l.repos,...l.supplemental].map(a=>[a.id,a.full_name,a.private,a.default_branch]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if(!finalList.ok||JSON.stringify(identities(list))!==JSON.stringify(identities(finalList))||JSON.stringify(list.unparsed.sort())!==JSON.stringify(finalList.unparsed.sort()))failures.push({reason:"installation inventory changed or unreadable during custody"});
    const grade=gradeCoverage({apps,supplemental,custody:custody.map,history:history.keys,failures,discovered:expected.length,unparsed:list.unparsed.length,publicCount:publicOnes.length,missingKnown});
    grade.metrics.mirrored_this_run=done;
    const receipt={schema:"meridian.aistudio.census.v1",observed_at:observedAt,completed_at:new Date().toISOString(),run_id:process.env.GITHUB_RUN_ID??null,scope:"GitHub-visible branches and reachable commit history only",native_workspace_verified:false,native_instruction_timestamps:null,known_gaps:["unexported AI Studio work","deleted refs before first observation","tags and provider-native revision history not audited","Drive custody requires separate reconciliation"],expected,apps,supplemental,priorHeads,custody:custody.map,failures,missingKnown,unparsed:list.unparsed,public_exports:publicOnes,grade};
    const saved=await persistCensus({run,fetchFn:fetch,token,tmp,receipt}).catch(()=>({ok:false,reason:"census persistence exception"}));
    if(!saved.ok){grade.verdict="CENSUS_RECEIPT_FAILED";grade.tempo_kind="anomaly";grade.exit_code=1;console.error(saved.reason);}
    else grade.metrics.census_sha256=saved.digest;
    console.log(`optimus.estate.aistudio_apps_behind=${grade.metrics.behind}`);
    console.log(`${grade.verdict} apps=${grade.metrics.apps} mirrored=${grade.metrics.mirrored} behind=${grade.metrics.behind} history_pending=${grade.metrics.branch_history_pending} native_workspace_verified=0`);
    console.log(`optimus.estate.aistudio_apps_unparsed=${list.unparsed.length}`);
    await post(grade);
    process.exitCode=grade.exit_code;
  }
} finally {rmSync(tmp,{recursive:true,force:true});}
