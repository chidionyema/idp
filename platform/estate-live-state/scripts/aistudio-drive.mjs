// The founder's Google AI Studio folder (Drive) -> private custody, and its beat on /syncs.
// AI Studio keeps every app in Drive; its GitHub export is a manual button, so this reads Drive.
//   node scripts/aistudio-drive.mjs pull   GOOGLE_OAUTH_ACCESS_TOKEN, OUT_DIR -> OUT_DIR/.result.json
//   node scripts/aistudio-drive.mjs post   RESULT_FILE, COMMITTED, LIVE_STATE_INGEST_TOKEN -> beat
// Prints optimus.estate.aistudio_drive_files=N. Exit 1 unless the folder was read.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./aistudio-drive-lib.mjs";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";

const mode = process.argv[2];
const entity = SYNC_ENTITIES.find((e) => e.entity_id === "sync:aistudio-drive-custody");

export function gradeDrive(result, committed, commitOutcome = "success") {
  if (!result) return { tempo_kind: "anomaly", verdict: "UNCONFIGURED", exit_code: 1, metrics: {} };
  const metrics={files:result.files??0,skipped:result.skipped??0,roots:result.roots??0,expected_roots:result.expected_roots??0,roots_verified:result.roots_verified?1:0,native_workspace_verified:0,newest_modified:result.newest??null,observed_at:result.observed_at??null,manifest_sha256:result.manifest_sha256??null,committed:committed||null};
  if(!["OK","PARTIAL_CUSTODY"].includes(result.verdict))return {tempo_kind:"anomaly",verdict:result.verdict,exit_code:1,metrics};
  if(commitOutcome!=="success"||!committed)return {tempo_kind:"anomaly",verdict:"CUSTODY_PUSH_FAILED",exit_code:1,metrics};
  if(!result.roots_verified||result.skipped!==0||result.verdict!=="OK"||!result.files)return {tempo_kind:"anomaly",verdict:"PARTIAL_CUSTODY",exit_code:1,metrics};
  return {tempo_kind:"heartbeat",verdict:"OK",exit_code:0,metrics};
}

if (mode === "pull") {
  const token = process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? "";
  const outDir = process.env.OUT_DIR ?? "out";
  if (!token) { console.log("BLIND   aistudio-drive  no Google access token"); process.exit(2); }
  const names = (process.env.AISTUDIO_FOLDER_NAMES ?? "Google AI Studio").split(",").map((s) => s.trim()).filter(Boolean);
  const expected = await readFile(process.env.AISTUDIO_EXPECTED_ROOT_FILE ?? "", "utf8").then(JSON.parse).catch(()=>null);
  const r = await run({ token, outDir, names, expectedRootIds: expected?.root_ids ?? [] }).catch((e) => ({ verdict: "DRIVE_READ_FAILED", reason: String(e.message).split(" ")[0], files: 0, skipped: 0, newest: null }));
  await writeFile(`${outDir}.result.json`, JSON.stringify(r));
  console.log(`optimus.estate.aistudio_drive_files=${r.files}`);
  console.log(`aistudio-drive  verdict=${r.verdict} files=${r.files} skipped=${r.skipped} newest=${r.newest}`);
  process.exit(["OK","PARTIAL_CUSTODY"].includes(r.verdict) ? 0 : 1);
} else if (mode === "post") {
  const result = await readFile(process.env.RESULT_FILE ?? "", "utf8").then(JSON.parse).catch(() => null);
  const grade = gradeDrive(result, process.env.COMMITTED ?? "", process.env.COMMIT_OUTCOME ?? "");
  const ingest = process.env.LIVE_STATE_INGEST_TOKEN ?? "";
  if (!ingest) { console.log("BLIND   no LIVE_STATE_INGEST_TOKEN: verdict measured, not posted"); process.exit(2); }
  const res = await fetch(`${process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud"}/api/heartbeats`, {
    method: "POST",
    headers: { authorization: `Bearer ${ingest}`, "content-type": "application/json" },
    body: JSON.stringify([{ entity_id: entity.entity_id, tempo_kind: grade.tempo_kind, verdict: grade.verdict, exit_code: grade.exit_code, source: "aistudio-drive", device_ts: Date.now(), interval_s: entity.interval_s, metrics: grade.metrics }]),
    signal: AbortSignal.timeout(15_000),
  });
  console.log(`beat  ${entity.entity_id}  ${grade.verdict}  HTTP ${res.status}`);
  process.exit(res.ok ? grade.exit_code : 1);
}
