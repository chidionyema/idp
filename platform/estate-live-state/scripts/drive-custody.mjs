// What landed in Drive custody, judged, and its beat on /aistudio and /syncs (idp#9317).
//   node scripts/drive-custody.mjs post   RESULT_FILE (bin/drive-custody-operate --out), LIVE_STATE_INGEST_TOKEN -> beat
// The result file is written by a job that ran untrusted bundle code, so it is DATA: it is checked
// field by field here, and anything that is not the exact shape reads UNCONFIGURED, never healthy.
// Exit 0 when the verdict was posted (a bundle awaiting a decision is the system working, and a red
// run would only open a ticket); 2 when it could not be posted.
import { readFile } from "node:fs/promises";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";

export const STATUSES = ["CANDIDATE", "NEEDS_DECISION", "FAILING", "UNPROVEN", "UNPACKABLE", "REFERENCE"];
const entity = SYNC_ENTITIES.find((e) => e.entity_id === "sync:aistudio-drive-operate");
const syncEntity = SYNC_ENTITIES.find((e) => e.entity_id === "sync:aistudio-drive-sync");
export const SYNC_STALE_MS = 15 * 60 * 1000;

// Counts are integers in [0, 100000] for every status, and they add up to `artifacts`.
export function readCounts(result) {
  const c = result?.counts;
  if (!c || typeof c !== "object" || !Number.isInteger(result.artifacts)) return null;
  let sum = 0;
  for (const s of STATUSES) {
    const v = c[s];
    if (!Number.isInteger(v) || v < 0 || v > 100000) return null;
    sum += v;
  }
  return sum === result.artifacts ? c : null;
}

export function gradeCustody(result) {
  const counts = readCounts(result);
  if (!counts) return { tempo_kind: "anomaly", verdict: "UNCONFIGURED", exit_code: 1, metrics: {} };
  const metrics = { artifacts: result.artifacts, ...Object.fromEntries(STATUSES.map((s) => [s.toLowerCase(), counts[s]])) };
  if (result.artifacts === 0) return { tempo_kind: "anomaly", verdict: "CUSTODY_EMPTY", exit_code: 1, metrics };
  // Every artifact has a verdict; the ones that are not yet operational are the work that is left.
  const awaiting = counts.CANDIDATE + counts.NEEDS_DECISION + counts.FAILING + counts.UNPROVEN + counts.UNPACKABLE;
  metrics.awaiting_operation = awaiting;
  if (awaiting > 0) return { tempo_kind: "anomaly", verdict: "ATTENTION", exit_code: 1, metrics };
  return { tempo_kind: "heartbeat", verdict: "OK", exit_code: 0, metrics };
}

// The Drive sync's own verdict, from the ledger it commits every run (_sync-state.json). Deterministic:
// a dead trigger, a Drive error, a window it cannot scan, and a run that moved nothing are each a
// named anomaly; a healthy drain reads DRAINING with how far behind now the cursor still is.
export function gradeSync(state, nowMs) {
  const bad = (verdict, metrics = {}) => ({ tempo_kind: "anomaly", verdict, exit_code: 1, metrics });
  if (!state || typeof state !== "object") return bad("UNCONFIGURED");
  const runAt = Date.parse(state.run_at);
  const cursorIso = state.cursor_after ?? state.cursor_before ?? state.cursor;
  const cursor = Date.parse(cursorIso);
  if (!Number.isFinite(runAt) || !Number.isFinite(cursor) || !Number.isFinite(nowMs)) return bad("UNCONFIGURED");
  const int = (v) => (Number.isInteger(v) && v >= 0 && v <= 10_000_000 ? v : 0);
  const metrics = {
    run_age_min: Math.max(0, Math.round((nowMs - runAt) / 60000)),
    lag_hours: Math.max(0, Math.round(((nowMs - cursor) / 3600000) * 10) / 10),
    window_hours: int(state.window_hours),
    committed: int(state.committed),
    scanned: int(state.scanned_in_window ?? state.scanned),
    backlog_remaining: int(state.backlog_remaining_in_window),
  };
  // The older backlog drains behind the latest work; how far it still has to go is shown, not graded.
  const b = state.backfill;
  if (b && typeof b === "object") {
    const end = Date.parse(b.end), at = Date.parse(b.cursor_after);
    if (Number.isFinite(end) && Number.isFinite(at)) metrics.backfill_lag_hours = Math.max(0, Math.round(((end - at) / 3600000) * 10) / 10);
    if (b.done === true || b.skipped === "backfill_done") metrics.backfill_lag_hours = 0;
  }
  if (nowMs - runAt > SYNC_STALE_MS) return bad("STALLED", metrics);
  if (state.note === "drive_error") return bad("DRIVE_ERROR", metrics);
  if (state.note === "window_halved") return bad("CANNOT_SCAN_WINDOW", metrics);
  if (state.window_drained === false && metrics.committed === 0 && state.cursor_after === state.cursor_before) return bad("NO_PROGRESS", metrics);
  if (state.window_drained === true && state.at_head === true) return { tempo_kind: "heartbeat", verdict: "AT_HEAD", exit_code: 0, metrics };
  return { tempo_kind: "heartbeat", verdict: "DRAINING", exit_code: 0, metrics };
}

if (process.argv[2] === "post") {
  const result = await readFile(process.env.RESULT_FILE ?? "", "utf8").then(JSON.parse).catch(() => null);
  const grade = gradeCustody(result);
  const ingest = process.env.LIVE_STATE_INGEST_TOKEN ?? "";
  const syncGrade = gradeSync(result?.sync_state, Date.now());
  console.log(`optimus.estate.drive_custody_awaiting_operation=${grade.metrics.awaiting_operation ?? "unknown"}`);
  console.log(`sync    ${syncGrade.verdict}  lag_hours=${syncGrade.metrics.lag_hours ?? "unknown"}  run_age_min=${syncGrade.metrics.run_age_min ?? "unknown"}  backlog=${syncGrade.metrics.backlog_remaining ?? "unknown"}`);
  if (!ingest) { console.log("BLIND   no LIVE_STATE_INGEST_TOKEN: verdict measured, not posted"); process.exit(2); }
  const res = await fetch(`${process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud"}/api/heartbeats`, {
    method: "POST",
    headers: { authorization: `Bearer ${ingest}`, "content-type": "application/json" },
    body: JSON.stringify([
      { entity_id: entity.entity_id, tempo_kind: grade.tempo_kind, verdict: grade.verdict, exit_code: grade.exit_code, source: "drive-custody", device_ts: Date.now(), interval_s: entity.interval_s, metrics: grade.metrics },
      { entity_id: syncEntity.entity_id, tempo_kind: syncGrade.tempo_kind, verdict: syncGrade.verdict, exit_code: syncGrade.exit_code, source: "drive-custody", device_ts: Date.now(), interval_s: syncEntity.interval_s, metrics: syncGrade.metrics },
    ]),
    signal: AbortSignal.timeout(15_000),
  });
  console.log(`beat  ${entity.entity_id}  ${grade.verdict}  ${syncEntity.entity_id}  ${syncGrade.verdict}  HTTP ${res.status}`);
  process.exit(res.ok ? 0 : 2);
}
