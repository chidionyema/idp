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
  if (result.verdict !== "OK") return { tempo_kind: "anomaly", verdict: result.verdict, exit_code: 1, metrics: { files: 0 } };
  if (commitOutcome !== "success") return { tempo_kind: "anomaly", verdict: "CUSTODY_PUSH_FAILED", exit_code: 1, metrics: { files: result.files } };
  return { tempo_kind: "heartbeat", verdict: "OK", exit_code: 0, metrics: { files: result.files, skipped: result.skipped, newest_modified: result.newest, committed: committed || "unchanged" } };
}

if (mode === "pull") {
  const token = process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? "";
  const outDir = process.env.OUT_DIR ?? "out";
  if (!token) { console.log("BLIND   aistudio-drive  no Google access token"); process.exit(2); }
  const names = (process.env.AISTUDIO_FOLDER_NAMES ?? "Google AI Studio").split(",").map((s) => s.trim()).filter(Boolean);
  const r = await run({ token, outDir, names }).catch((e) => ({ verdict: `DRIVE_READ_FAILED ${e.message}`, files: 0, skipped: 0, newest: null }));
  await writeFile(`${outDir}.result.json`, JSON.stringify(r));
  console.log(`optimus.estate.aistudio_drive_files=${r.files}`);
  console.log(`aistudio-drive  verdict=${r.verdict} files=${r.files} skipped=${r.skipped} newest=${r.newest}`);
  process.exit(r.verdict === "OK" ? 0 : 1);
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
  process.exit(res.ok ? 0 : 1);
}
