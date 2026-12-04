#!/usr/bin/env node
// Emits live LEGION MUSTER telemetry to EstateLiveStateDO (`POST /append` on live.meridianlabs.cloud).
//
//   node scripts/legion-muster.mjs [--dry-run] [--repo chidionyema/idp]
//                                  [--fitness-dir <dir>] [--receipts <file.json>]
//   LIVE_STATE_URL           default https://live.meridianlabs.cloud
//   LIVE_STATE_INGEST_TOKEN  required unless --dry-run (never printed)
//   LIVE_STATE_READ_TOKEN    optional; when set, merges live agent-session:* subjects from /snapshot
//
// Exit: 0 posted (or --dry-run), 1 read/post failure, 2 BLIND (no ingest token).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { post } from "./sweep-lib.mjs";
import { buildLegionMuster } from "./legion-muster-lib.mjs";

function argVal(args, flag, fallback = null) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function ghJson(ghArgs) {
  try {
    const out = execFileSync("gh", ghArgs, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
    return { data: JSON.parse(out), error: null };
  } catch (e) {
    return { data: null, error: String(e.stderr || e.message || e).trim().slice(0, 180) };
  }
}

function loadFitnessDir(dir) {
  if (!dir || !existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".json")) continue;
    try {
      const d = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (d && d.schema === "estate.lane-fitness.v1") out.push(d);
    } catch {
      // Malformed record is ignored rather than poisoning the corpus (AGENTS.md §3a).
    }
  }
  return out;
}

function loadReceipts(file) {
  if (!file || !existsSync(file)) return [];
  try {
    const d = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(d) ? d : Array.isArray(d?.formations) ? d.formations : [];
  } catch {
    return [];
  }
}

async function fetchLiveSessions(base, token) {
  if (!token) return [];
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/snapshot`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const snap = await res.json();
    const subjects = snap?.subjects ?? {};
    const sessions = [];
    for (const [k, rec] of Object.entries(subjects)) {
      if (!k.startsWith("agent-session:") || !rec?.value) continue;
      sessions.push({
        session_id: k.slice("agent-session:".length),
        ...rec.value,
        updated_at: rec.ts,
      });
    }
    return sessions;
  } catch {
    return [];
  }
}

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const repo = argVal(args, "--repo", "chidionyema/idp");
const fitnessDir = argVal(args, "--fitness-dir", process.env.LEGION_FITNESS_DIR ?? null);
const receiptsFile = argVal(args, "--receipts", null);
const base = process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud";

const runnersRes = ghJson(["api", `repos/${repo}/actions/runners`]);
const runsRes = ghJson([
  "run",
  "list",
  "--repo",
  repo,
  "--workflow",
  "agent-sandbox.yml",
  "--limit",
  "20",
  "--json",
  "databaseId,status,conclusion,createdAt,updatedAt,displayTitle,url",
]);
const sessions = await fetchLiveSessions(base, process.env.LIVE_STATE_READ_TOKEN);
const fitnessRecords = loadFitnessDir(fitnessDir);
const formationReceipts = loadReceipts(receiptsFile);

const { payload, events, sha256 } = buildLegionMuster({
  runners: runnersRes.data ? runnersRes.data.runners : null,
  runnersError: runnersRes.error,
  runs: runsRes.data,
  runsError: runsRes.error,
  sessions,
  fitnessRecords,
  formationReceipts,
  now: Date.now(),
});

console.log(
  `legion-muster  blind=${payload.blind}  self_hosted=${payload.summary.registered_self_hosted}  ` +
    `active_workers=${payload.summary.active_workers}  fit_lanes=${payload.summary.fit_lanes}  ` +
    `certified=${payload.summary.certified_formations}/${payload.summary.total_formations}  ` +
    `events=${events.length}  sha256=${sha256.slice(0, 16)}`,
);
if (dry) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

const { code, out, err } = await post({
  base,
  token: process.env.LIVE_STATE_INGEST_TOKEN,
  events,
});
for (const l of out) console.log(l);
for (const l of err) console.error(l);
process.exit(code);
