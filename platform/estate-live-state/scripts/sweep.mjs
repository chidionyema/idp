#!/usr/bin/env node
// Runs every Optimus metric once and appends one event per metric to the live-state worker, then
// appends the capability registry (one event per record plus a summary, scripts/registry-lib.mjs).
//   node scripts/sweep.mjs [--dry-run] [--catalog catalog/optimus-metrics.json]
//                          [--registry catalog/estate-capability-registry.json]
//   LIVE_STATE_URL           default https://live.meridianlabs.cloud
//   LIVE_STATE_INGEST_TOKEN  by name, from the vault; never printed, and stripped from the measures' env
// Exit: 0 every event posted (a BLIND metric is data, not a failure) or --dry-run, 1 a read or post
// failure, 2 BLIND: measured, but there was no ingest token, so nothing was sent.
// Runs where the repo is checked out, from the repo root (CI), not on the laptop.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expectedDeploymentSha, isCloudLiveStateOrigin, metricsOf, post, runMeasure, sweep, tally, runAcceptanceChecks } from "./sweep-lib.mjs";
import { registryBlind, registryEvents } from "./registry-lib.mjs";
import { proveCloudSession } from "./prove-cloud-session.mjs";
import { probeSyncs } from "./sync-probe-lib.mjs";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";
import { runDeliveryCertification } from "./certify-delivery-artery.mjs";
import { proveIssueIntelligence } from "./prove-issue-intelligence.mjs";
import { proveFounderBrowser } from "./prove-founder-browser.mjs";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const at = args.indexOf("--catalog");
const catalogPath = at >= 0 ? args[at + 1] : "catalog/optimus-metrics.json";
const rat = args.indexOf("--registry");
const registryPath = rat >= 0 ? args[rat + 1] : "catalog/estate-capability-registry.json";
const base = process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud";

// A red acceptance must not suppress independent telemetry or turn the release green.
let acceptance = [];
if (!dry && isCloudLiveStateOrigin(base)) {
  const checks = [["issue-intelligence", async () => {
    const expectedClasses=JSON.parse(readFileSync(new URL("../../../catalog/issue-classes.json",import.meta.url),"utf8")).classes;
    return proveIssueIntelligence({base,readToken:process.env.LIVE_STATE_READ_TOKEN,ingestToken:process.env.LIVE_STATE_INGEST_TOKEN,expectedClasses,expectedSha:expectedDeploymentSha(process.env)});
  }]];
  if(["push","workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME)){
    checks.push(["founder-browser", () => proveFounderBrowser({base,token:process.env.LIVE_STATE_READ_TOKEN})]);
  }
  acceptance=await runAcceptanceChecks(checks);
  for(const row of acceptance){
    if(!row.ok)console.error("FAIL "+row.name+" "+row.error);
    else console.log("ok "+row.name+" "+JSON.stringify(row.result.results??row.result));
  }
}
let metrics;
try {
  metrics = metricsOf(JSON.parse(readFileSync(catalogPath, "utf8")));
} catch (e) {
  console.error(`SWEEP FAIL  ${catalogPath}: ${e.message}`);
  process.exit(1);
}
const events = await sweep({ metrics, run: (argv) => runMeasure(argv, { cwd: process.cwd() }), now: Date.now });
console.log(tally(events));
for (const e of events) console.log(e.status === "BLIND" ? `${e.subject}  BLIND  (${e.reason})` : `${e.subject}  DIRECT  ${e.value}`);
// A registry that cannot be read is published as BLIND with its reason, never as an empty registry,
// and it does not stop the metrics from being posted.
let registry;
try {
  registry = registryEvents(readFileSync(registryPath), { now: Date.now(), path: registryPath });
  const sum = registry[registry.length - 1];
  console.log(`registry  records=${sum.value.records}  sha256=${sum.evidence.sha256.slice(0, 16)}`);
} catch (e) {
  registry = [registryBlind(`${registryPath}: ${e.message}`, { now: Date.now() })];
  console.log(`registry  BLIND  (${registry[0].reason})`);
}
events.push(...registry);
if (dry) process.exit(0);
const { code, out, err } = await post({ base, token: process.env.LIVE_STATE_INGEST_TOKEN, events });
for (const l of out) console.log(l);
for (const l of err) console.error(l);
if (code !== 0) process.exit(code);

// Every sync the estate runs is a heartbeat entity (idp#8165). Observe the ones that can be observed
// from here and post a beat for each; the rest are printed with the reason and stay BLIND on the
// founder surface, never green. A failed post is a failure of the sweep, like the metrics above.
const syncProbe = await probeSyncs({ entities: SYNC_ENTITIES, token: process.env.GITHUB_TOKEN ?? "", base });
for (const r of syncProbe.report) console.log(`${r.id}  ${r.status}  (${r.detail})`);
if (syncProbe.beats.length > 0) {
  try {
    const res = await fetch(`${base}/api/heartbeats`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.LIVE_STATE_INGEST_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(syncProbe.beats),
      signal: AbortSignal.timeout(15_000),
    });
    console.log(`sync beats  posted=${syncProbe.beats.length}  HTTP ${res.status}`);
    if (!res.ok) process.exit(1);
  } catch (e) {
    console.error(`SWEEP FAIL  ${base}/api/heartbeats unreachable: ${e.message}`);
    process.exit(1);
  }
}

// On the real Cloudflare Edge deployment, also prove live remote AgentSessionDO admission,
// authenticated WSS event push, mid-flight session.steer, interrupt, and resume (#8705).
if (isCloudLiveStateOrigin(base) && process.env.PROVE_CLOUD_SESSION !== "0") {
  const proof = await proveCloudSession({ base, token: process.env.LIVE_STATE_INGEST_TOKEN });
  if (!proof.ok) {
    console.error(`FAIL    cloud-session  ${proof.error}`);
    process.exit(proof.code ?? 1);
  }
  const s = proof.summary;
  console.log(
    `ok      cloud-session  ${s.base}/sessions/${s.session_id} status=${s.final_status} seq=${s.final_seq} ` +
    `admit=${s.admit_ms}ms event_ws=${s.event_push_ms}ms steer_ws=${s.steer_push_ms}ms ` +
    `steers=${s.steering_queue_len} frames=${s.ws_frames_received} sha256=${s.receipt_sha256.slice(0, 16)}`
  );
}

// Emit Tempo + whole-estate heartbeats to /api/heartbeats on the scheduled cloud sweep (#7833, #9088).
if (isCloudLiveStateOrigin(base) && process.env.EMIT_HEARTBEATS !== "0") {
  const atoms = [];
  const estateEmitterPath = fileURLToPath(new URL("./heartbeat-emit.mjs", import.meta.url));
  if (existsSync(estateEmitterPath)) {
    const { PROBE_TARGETS, probeTarget } = await import(pathToFileURL(estateEmitterPath).href);
    atoms.push(...(await Promise.all(PROBE_TARGETS.map((t) => probeTarget(t)))));
  }
  const tempoEmitterPath = fileURLToPath(new URL("../../tempo/tools/emit-live-heartbeats.mjs", import.meta.url));
  if (existsSync(tempoEmitterPath)) {
    const { collectTempoHeartbeats, postHeartbeats } = await import(pathToFileURL(tempoEmitterPath).href);
    atoms.push(...(await collectTempoHeartbeats()));
    if (atoms.length > 0) {
      const posted = await postHeartbeats({
        baseUrl: base,
        token: process.env.LIVE_STATE_INGEST_TOKEN,
        atoms,
        allowNotDeployed: true,
      });
      if (!posted.ok) {
        console.error(`FAIL    heartbeats  HTTP ${posted.status} ${posted.body.slice(0, 200)}`);
        process.exit(posted.code ?? 1);
      }
      if (posted.skipped) {
        console.log(`skip    heartbeats  /api/heartbeats not deployed yet (HTTP 404, prepared=${atoms.length})`);
      } else {
        console.log(`ok      heartbeats  posted=${atoms.length} status=${posted.status}`);
      }
    }
  }
}

// Execute the compulsory 7-test Universal Fleet Delivery Artery certification live on Cloudflare Edge (#7481, #8133).
if (isCloudLiveStateOrigin(base) && process.env.CERTIFY_DELIVERY !== "0") {
  const cert = await runDeliveryCertification({
    base,
    ingestToken: process.env.LIVE_STATE_INGEST_TOKEN,
    readToken: process.env.LIVE_STATE_READ_TOKEN,
    allowNotDeployed: true,
  });
  if (!cert.ok) {
    console.error(`FAIL    delivery-cert  ${cert.error}`);
    process.exit(cert.code ?? 1);
  }
  if (cert.skipped) {
    console.log(`skip    delivery-cert  ${cert.reason}`);
    acceptance.push({name:"independent-fleet-delivery",ok:false,error:cert.reason});
  } else {
    const c = cert.certification;
    if (!c.certified) acceptance.push({name:"independent-fleet-delivery",ok:false,error:"Synthetic transport checks are not independent runtime certification"});
    console.log(
      `ok      delivery-cert  verdict=${c.verdict} passed=${c.passed_count}/${c.total_count} ` +
      `founder_interventions=${c.founder_interventions} failovers=${cert.summary.total_failovers} ` +
      `replays=${cert.summary.total_replays} dedups=${cert.summary.total_duplicate_suppressions} ` +
      `sha256=${c.receipt_sha256.slice(0, 16)}`
    );
  }
}
process.exit(acceptance.some(row=>!row.ok)?1:0);
