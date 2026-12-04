// LEGION MUSTER live telemetry builder for EstateLiveStateDO (#7775 / #7927).
//
// Single canonical backend schema agreed across live.meridianlabs.cloud and fallback clients:
//   legion-muster:fleet       summary payload { ts, blind, error, workers, lanes, formations, summary }
//   legion-worker:<id>        per-worker live state (GH-hosted runs, self-hosted runners, AgentSessionDO)
//   legion-lane:<p>/<m>       per-model-lane fitness & quota state (estate.lane-fitness.v1)
//   legion-formation:<id>     per-formation certification state across all 8 canonical formations
//
// Fail-closed (AGENTS.md §3 & §9 R1): an unreachable runner/run feed emits BLIND with its exact
// reason, never a fabricated 0-worker healthy state; unverified formations never upgrade to certified.
import { createHash } from "node:crypto";

export const SOURCE = "legion-muster";
export const KIND_MUSTER = "legion-muster";
export const KIND_WORKER = "legion-worker";
export const KIND_LANE = "legion-lane";
export const KIND_FORMATION = "legion-formation";

export const CANONICAL_FORMATIONS = Object.freeze([
  { id: "sniper", name: "Sniper" },
  { id: "phalanx", name: "Phalanx" },
  { id: "pipeline", name: "Pipeline" },
  { id: "swarm", name: "Swarm" },
  { id: "centurion", name: "Centurion" },
  { id: "adversarial", name: "Adversarial" },
  { id: "tournament", name: "Tournament" },
  { id: "sieve", name: "Sieve" },
]);

const QUAL_LEVELS = new Set(["L0", "L1", "L2", "L3", "L4", "L5", "L6"]);
const WORKER_STATES = new Set(["up", "degraded", "refused", "stale", "blind"]);

function toEpochSec(v, fallbackSec) {
  if (typeof v === "number" && Number.isFinite(v)) {
    return v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
  }
  if (typeof v === "string" && v.length > 0) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return fallbackSec;
}

function normState(s) {
  return WORKER_STATES.has(s) ? s : "blind";
}

function normalizeWorkers({ runners, runs, sessions, nowSec }) {
  const workers = [];
  const seen = new Set();

  if (Array.isArray(runners)) {
    for (const r of runners) {
      if (!r || typeof r !== "object") continue;
      const id = `runner-${r.id ?? r.name ?? "unknown"}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const online = r.status === "online";
      workers.push({
        id,
        runtime: `self-hosted-${r.os ?? "unknown"}`,
        zone: "self-hosted",
        formation: null,
        qualification_level: "L1",
        lease_id: r.busy ? `busy:${id}` : null,
        state: online ? "up" : "stale",
        last_ts: nowSec,
        age_s: 0,
      });
    }
  }

  if (Array.isArray(runs)) {
    for (const run of runs) {
      if (!run || typeof run !== "object") continue;
      const id = `gha-${run.databaseId ?? run.id ?? "unknown"}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const lastTs = toEpochSec(run.updatedAt ?? run.createdAt, nowSec);
      const ageS = Math.max(0, nowSec - lastTs);
      let state = "stale";
      if (run.status === "in_progress" || run.status === "queued") {
        state = "up";
      } else if (run.conclusion === "success") {
        state = ageS <= 86400 ? "up" : "stale";
      } else if (run.conclusion === "failure" || run.conclusion === "timed_out") {
        state = "degraded";
      } else if (run.conclusion === "skipped" || run.conclusion === "cancelled") {
        state = "refused";
      }
      workers.push({
        id,
        runtime: "gh-actions-ubuntu-24.04",
        zone: "github-actions",
        formation: run.formation ?? "sniper",
        qualification_level: QUAL_LEVELS.has(run.qualification_level) ? run.qualification_level : "L1",
        lease_id: run.lease_id ?? null,
        state: normState(state),
        last_ts: lastTs,
        age_s: ageS,
      });
    }
  }

  if (Array.isArray(sessions)) {
    for (const s of sessions) {
      if (!s || typeof s !== "object" || !s.session_id) continue;
      const id = `session-${s.session_id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const lastTs = toEpochSec(s.updated_at ?? s.created_at, nowSec);
      const ageS = Math.max(0, nowSec - lastTs);
      const st = s.status === "running" || s.status === "active"
        ? "up"
        : s.status === "interrupted" || s.status === "failed"
          ? "degraded"
          : s.status === "completed"
            ? "stale"
            : "blind";
      workers.push({
        id,
        runtime: s.agent ?? "agent-session-do",
        zone: "zone-b-cloudflare-edge",
        formation: s.formation ?? "sniper",
        qualification_level: QUAL_LEVELS.has(s.qualification_level) ? s.qualification_level : "L1",
        lease_id: `agent-session:${s.session_id}`,
        state: st,
        last_ts: lastTs,
        age_s: ageS,
      });
    }
  }

  return workers;
}

function normalizeLanes({ fitnessRecords, nowMs }) {
  if (!Array.isArray(fitnessRecords) || fitnessRecords.length === 0) {
    return [];
  }
  const lanes = [];
  const seen = new Set();
  for (const rec of fitnessRecords) {
    if (!rec || typeof rec !== "object") continue;
    const provider = String(rec.provider ?? "").trim();
    const model = String(rec.model ?? "").trim();
    if (!provider || !model) continue;
    const key = `${provider}/${model}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const expMs = typeof rec.expires_at === "string"
      ? Date.parse(rec.expires_at)
      : typeof rec.expires_at_utc === "number"
        ? rec.expires_at_utc * 1000
        : NaN;
    const expired = Number.isFinite(expMs) ? expMs <= nowMs : true;
    const verdict = String(rec.verdict ?? rec.status ?? "").toUpperCase();
    let state = "blind";
    let score = 0;
    if (expired) {
      state = "stale";
      score = 0;
    } else if (verdict === "FIT") {
      state = "up";
      score = 1;
    } else if (verdict === "DRAINED" || verdict === "DEGRADED") {
      state = "degraded";
      score = 0.25;
    } else if (verdict === "UNFIT" || verdict === "REFUSED") {
      state = "refused";
      score = 0;
    }
    const quotaPct = typeof rec.quota_pct === "number" && Number.isFinite(rec.quota_pct)
      ? Math.max(0, Math.min(100, rec.quota_pct))
      : null;
    lanes.push({
      model,
      provider,
      fitness_score: score,
      quota_pct: quotaPct,
      state,
    });
  }
  return lanes;
}

function normalizeFormations({ workers, formationReceipts }) {
  const receiptMap = new Map();
  if (Array.isArray(formationReceipts)) {
    for (const r of formationReceipts) {
      if (r && typeof r.id === "string") receiptMap.set(r.id.toLowerCase(), r);
    }
  }
  return CANONICAL_FORMATIONS.map((f) => {
    const activeWorkers = workers.filter(
      (w) => w.formation === f.id && w.state === "up",
    ).length;
    const rec = receiptMap.get(f.id);
    // Strict certification guard: only explicit receipt with verified=true AND negative_control_passed=true
    // AND a non-empty receipt_sha256 earns "certified".
    let policyStatus = "unverified";
    if (
      rec &&
      rec.verified === true &&
      rec.negative_control_passed === true &&
      typeof rec.receipt_sha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(rec.receipt_sha256)
    ) {
      policyStatus = "certified";
    } else if (rec && rec.demonstrated === true) {
      policyStatus = "partial";
    }
    return {
      id: f.id,
      name: f.name,
      active_workers: activeWorkers,
      policy_status: policyStatus,
    };
  });
}

/**
 * Build the canonical LEGION MUSTER payload + EstateLiveStateDO events.
 *
 * Fail-closed: if `runnersError` or `runsError` is set, the fleet summary event is emitted
 * as `status: "BLIND"` with `blind: true` and `error` naming every missing source.
 */
export function buildLegionMuster({
  runners = null,
  runnersError = null,
  runs = null,
  runsError = null,
  sessions = [],
  fitnessRecords = [],
  formationReceipts = [],
  now = Date.now(),
  intervalS = 900,
} = {}) {
  const nowMs = typeof now === "number" ? now : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const errors = [];
  if (runnersError) errors.push(`runners: ${runnersError}`);
  else if (runners !== null && !Array.isArray(runners)) errors.push("runners: invalid response");
  if (runsError) errors.push(`runs: ${runsError}`);
  else if (runs !== null && !Array.isArray(runs)) errors.push("runs: invalid response");
  if (runners === null && !runnersError) errors.push("runners: unmeasured");
  if (runs === null && !runsError) errors.push("runs: unmeasured");

  const blind = errors.length > 0;
  const error = blind ? errors.join("; ") : null;

  const workers = normalizeWorkers({
    runners: Array.isArray(runners) ? runners : [],
    runs: Array.isArray(runs) ? runs : [],
    sessions: Array.isArray(sessions) ? sessions : [],
    nowSec,
  });
  const lanes = normalizeLanes({ fitnessRecords, nowMs });
  const formations = normalizeFormations({ workers, formationReceipts });

  const payload = {
    ts: nowSec,
    blind,
    error,
    workers,
    lanes,
    formations,
    summary: {
      registered_self_hosted: Array.isArray(runners) ? runners.length : null,
      active_workers: workers.filter((w) => w.state === "up").length,
      fit_lanes: lanes.filter((l) => l.state === "up").length,
      certified_formations: formations.filter((f) => f.policy_status === "certified").length,
      total_formations: CANONICAL_FORMATIONS.length,
    },
  };

  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const base = { source: SOURCE, ts: nowMs, interval_s: intervalS };
  const events = [];

  events.push(
    blind
      ? {
          ...base,
          kind: KIND_MUSTER,
          subject: "fleet",
          status: "BLIND",
          reason: error,
          evidence: { sha256: digest, summary: payload.summary },
        }
      : {
          ...base,
          kind: KIND_MUSTER,
          subject: "fleet",
          status: "DIRECT",
          value: payload,
          evidence: { sha256: digest },
        },
  );

  for (const w of workers) {
    events.push({
      ...base,
      kind: KIND_WORKER,
      subject: w.id,
      status: w.state === "blind" ? "BLIND" : "DIRECT",
      ...(w.state === "blind" ? { reason: "worker state blind" } : { value: w }),
      evidence: { sha256: digest },
    });
  }

  for (const l of lanes) {
    const subj = `${l.provider}/${l.model}`;
    events.push({
      ...base,
      kind: KIND_LANE,
      subject: subj,
      status: l.state === "blind" ? "BLIND" : "DIRECT",
      ...(l.state === "blind" ? { reason: "lane fitness unverified" } : { value: l }),
      evidence: { sha256: digest },
    });
  }

  for (const f of formations) {
    events.push({
      ...base,
      kind: KIND_FORMATION,
      subject: f.id,
      status: "DIRECT",
      value: f,
      evidence: { sha256: digest },
    });
  }

  return { payload, events, sha256: digest };
}
