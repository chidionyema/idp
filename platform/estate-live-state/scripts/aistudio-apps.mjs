#!/usr/bin/env node
// Ingest every AI Studio app into private custody and put the verdict on the founder surface (idp#9260).
// Runs in GitHub Actions with the estate App's installation token (APP_TOKEN, by name; never printed).
//   LIVE_STATE_URL            default https://live.meridianlabs.cloud
//   LIVE_STATE_INGEST_TOKEN   by name; the beat is posted with it
// Exit 0 every visible app mirrored at its head; 1 pending, none visible or failed (loud, never a pass).
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAppRepos, readHead, readCustody, mirrorApp, gradeCustody, beatFor, MIRROR_CAP } from "./aistudio-apps-lib.mjs";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";

const token = process.env.APP_TOKEN ?? "";
const base = process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud";
const entity = SYNC_ENTITIES.find((e) => e.entity_id === "sync:aistudio-app-custody");
const run = (args, env) => new Promise((resolve) => {
  const p = spawn("git", args, { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "ignore"] });
  const t = setTimeout(() => p.kill("SIGKILL"), 90_000);
  p.on("close", (code) => { clearTimeout(t); resolve({ code: code ?? 1 }); });
  p.on("error", () => { clearTimeout(t); resolve({ code: 1 }); });
});

async function post(grade) {
  const ingest = process.env.LIVE_STATE_INGEST_TOKEN ?? "";
  if (!ingest) { console.log("BLIND   no LIVE_STATE_INGEST_TOKEN: the verdict was measured but not posted"); return; }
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
const publicOnes = list.repos.filter((r) => !r.private);
const apps = [];
for (const r of list.repos.filter((x) => x.private)) {
  const h = await readHead({ fetchFn: fetch, token, app: r });
  if (!h.ok) { console.error(`FAIL    ${r.name}: ${h.reason}`); continue; }
  apps.push({ ...r, head: h.sha });
}
let custody = await readCustody({ fetchFn: fetch, token });
if (!custody.ok) { console.error(`FAIL    custody: ${custody.reason}`); await post({ tempo_kind: "anomaly", verdict: "CUSTODY_UNREADABLE", exit_code: 1, metrics: { reason: custody.reason } }); process.exit(1); }
const tmp = mkdtempSync(join(tmpdir(), "aistudio-"));
let done = 0;
for (const a of apps.filter((x) => custody.map[x.id] !== x.head).slice(0, MIRROR_CAP)) {
  const m = await mirrorApp({ run, token, app: a, head: a.head, tmp });
  console.log(`${m.ok ? "ok     " : "FAIL   "} ${a.id}  ${a.name}  ${m.ok ? "mirrored" : m.reason}`);
  if (m.ok) done += 1;
}
if (publicOnes.length) console.log(`skip    ${publicOnes.length} public ais- repo(s) are never mirrored`);
custody = await readCustody({ fetchFn: fetch, token });
if (!custody.ok) { console.error(`FAIL    custody re-read: ${custody.reason}`); process.exit(1); }
const grade = gradeCustody({ apps, custody: custody.map });
grade.metrics.mirrored_this_run = done;
console.log(`optimus.estate.aistudio_apps_behind=${grade.metrics.behind}`);
console.log(`${grade.verdict}  apps=${grade.metrics.apps} mirrored=${grade.metrics.mirrored} behind=${grade.metrics.behind}`);
console.log(`optimus.estate.aistudio_apps_unparsed=${list.unparsed.length}`);
await post(grade);
if (list.unparsed.length) { console.error(`FAIL    ${list.unparsed.length} ais- repo(s) have no app id and were not ingested: ${list.unparsed.join(", ")}`); process.exit(1); }
process.exit(grade.exit_code);
