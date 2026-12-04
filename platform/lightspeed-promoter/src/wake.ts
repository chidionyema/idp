// LIGHTSPEED Event-Driven Wake Layer (ported from Kimi #8981 greenlane/wake.py + partition.py).
//
// Pure, deterministic, zero-polling wake continuation engine for `lightspeed.meridianlabs.cloud`:
//   - Verdict classification: landed -> stand down, infra hold -> suppress, red/timeout -> fix
//   - Idempotency: deterministic ASCII event_id `(batch, lane, kind)` prevents duplicate wakes
//   - Flake ledger: repeated failure fingerprint across >=2 lanes or >=3 occurrences suppresses
//     blind code rewrites and marks brief as SUSPECTED INFRASTRUCTURE FLAKE
//   - One-read ASCII resume brief with `<!-- WAKE:<event_id> -->` marker and DBG-NNN reference
//   - Escalation sweep for unacted fixes past SLA
//   - Deterministic partition seam (`laneInPartition`) for sharded horizontal scale-out

export const WAKE_MARKER_PREFIX = "<!-- WAKE:";
export const WAKE_MARKER_SUFFIX = " -->";
export const POSTED_KEEP = 500;
export const LEDGER_KEEP = 200;
export const FLAKE_DISTINCT_LANES = 2;
export const FLAKE_OCCURRENCES = 3;

const IN_FLIGHT_OUTCOMES = new Set(["retried", "bisected", "main-moved", "member-changed"]);
const IN_FLIGHT_ACTIONS = new Set(["retry", "bisect", "requeue", "defer"]);
const INFRA_HOLD_ACTION = "runner-admission-hold";
const FIX_ACTIONS = new Set(["park", "fix", "repush", "refuse"]);
const LANE_ISSUE_RE = /(?:^|[-/])(\d{3,6})(?:$|[-/])/;
const DBG_REF_RE = /\b(DBG-\d{3,4})\b/;

export type WakeKind = "landed" | "fix" | "infra";

export interface BatchRecord {
  id: string;
  base?: string;
  outcome: string;
  action?: string;
  reason?: string;
  failure_id?: string;
  verdict_at: number; // epoch seconds
  members: string[];
  heads?: string[];
}

export interface FlakeEntry {
  count: number;
  lanes: string[];
  first: number;
  last: number;
}

export interface WakeCounters {
  posted_total: number;
  duplicates_suppressed_total: number;
  flake_wakes_suppressed_total: number;
  infra_wakes_suppressed_total: number;
  escalations_total: number;
}

export interface WakeState {
  watermark: number;
  posted: Record<string, number>;
  kinds: Record<string, WakeKind>;
  heads: Record<string, string>;
  lanes: Record<string, string>;
  issues: Record<string, number>;
  escalated: Record<string, number>;
  flake_ledger: Record<string, FlakeEntry>;
  counters: WakeCounters;
  last_latency_s: number;
}

export interface EmittedWake {
  event_id: string;
  lane: string;
  issue: number | null;
  kind: WakeKind;
  flake_suspect: boolean;
  brief: string;
}

export interface EscalationNotice {
  event_id: string;
  lane: string;
  issue: number;
  age_s: number;
  brief: string;
}

export function createWakeState(): WakeState {
  return {
    watermark: 0,
    posted: {},
    kinds: {},
    heads: {},
    lanes: {},
    issues: {},
    escalated: {},
    flake_ledger: {},
    counters: {
      posted_total: 0,
      duplicates_suppressed_total: 0,
      flake_wakes_suppressed_total: 0,
      infra_wakes_suppressed_total: 0,
      escalations_total: 0,
    },
    last_latency_s: 0,
  };
}

export function parseWakeState(raw: string | null | undefined): WakeState {
  const ws = createWakeState();
  if (!raw || !raw.trim()) return ws;
  const data = JSON.parse(raw) as Partial<WakeState>;
  return {
    ...ws,
    ...data,
    counters: { ...ws.counters, ...(data.counters ?? {}) },
  };
}

export function serializeWakeState(ws: WakeState): string {
  const trimRing = <T>(rec: Record<string, T>, keep: number) => {
    const keys = Object.keys(rec);
    for (let i = 0; i < keys.length - keep; i++) delete rec[keys[i]];
  };
  trimRing(ws.posted, POSTED_KEEP);
  trimRing(ws.kinds, POSTED_KEEP);
  trimRing(ws.heads, POSTED_KEEP);
  trimRing(ws.lanes, POSTED_KEEP);
  trimRing(ws.issues, POSTED_KEEP);
  trimRing(ws.flake_ledger, LEDGER_KEEP);
  return JSON.stringify(ws);
}

/** Extract numeric claim issue from lane name (`lane/8875-...` or `lane/...-8898`). */
export function claimIssue(lane: string): number | null {
  const m = lane.replace(/^lane\//, "").match(LANE_ISSUE_RE);
  return m ? Number(m[1]) : null;
}

/** Classify a settled batch verdict into wake kind or null if in-flight. */
export function classifyVerdict(record: BatchRecord): WakeKind | null {
  const outcome = record.outcome || "";
  const action = record.action || "";
  if (IN_FLIGHT_OUTCOMES.has(outcome) || IN_FLIGHT_ACTIONS.has(action)) return null;
  if (action === INFRA_HOLD_ACTION) return "infra";
  if (outcome === "landed") return "landed";
  if (
    (outcome === "red" || outcome === "timeout" || outcome === "land-refused") &&
    (!action || FIX_ACTIONS.has(action))
  ) {
    return "fix";
  }
  if (outcome === "red" || outcome === "timeout" || outcome === "land-refused") return "fix";
  return null;
}

/** Deterministic ASCII idempotency key per (batch, lane, kind). */
export function wakeEventId(record: BatchRecord, lane: string, kind: WakeKind): string {
  const slug = lane
    .replace(/^lane\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  return `${record.id || "b0"}-${slug}-${kind}`;
}

/** Deterministic failure fingerprint when `record.failure_id` is absent. */
export function fingerprintReason(reason: string): string {
  const norm = reason
    .toLowerCase()
    .replace(/[0-9a-f]{7,40}/g, "<sha>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  if (!norm) return "";
  // FNV-1a 32-bit deterministic hash (sync, zero-dep, pure ASCII).
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fp-${h.toString(16).padStart(8, "0")}`;
}

/** Record failure fingerprint in flake ledger; returns true if flake-suspect. */
export function recordFlakeAndCheckSuspect(
  ws: WakeState,
  record: BatchRecord,
  lane: string,
  atSec: number,
): boolean {
  const fid = record.failure_id || fingerprintReason(record.reason || "");
  if (!fid) return false;
  const entry: FlakeEntry = ws.flake_ledger[fid] ?? {
    count: 0,
    lanes: [],
    first: atSec,
    last: atSec,
  };
  entry.count += 1;
  entry.last = atSec;
  if (!entry.lanes.includes(lane)) entry.lanes.push(lane);
  ws.flake_ledger[fid] = entry;
  return entry.lanes.length >= FLAKE_DISTINCT_LANES || entry.count >= FLAKE_OCCURRENCES;
}

/** Pure ASCII one-read resume brief carrying everything a cold agent session needs. */
export function buildResumeBrief(
  record: BatchRecord,
  lane: string,
  kind: WakeKind,
  flakeSuspect: boolean,
): string {
  const eid = wakeEventId(record, lane, kind);
  const idx = record.members.indexOf(lane);
  const head = idx >= 0 && record.heads && idx < record.heads.length ? record.heads[idx] : "UNKNOWN";
  const reason = (record.reason || "").trim().slice(0, 400);
  const lines: string[] = [
    `${WAKE_MARKER_PREFIX}${eid}${WAKE_MARKER_SUFFIX}`,
    "",
    `lane: ${lane}`,
    `head: ${head || "UNKNOWN"}`,
    `verdict: ${record.outcome || "UNKNOWN"}${record.action ? ` (action: ${record.action})` : ""}`,
    `batch: ${record.id || "UNKNOWN"} on base ${record.base || "UNKNOWN"}`,
    "",
  ];
  if (kind === "landed") {
    lines.push(
      "next: STAND DOWN. The lane landed on main; post-landing probes run from verify. Do not repush this head.",
    );
  } else if (kind === "infra") {
    lines.push(
      "next: NO AGENT ACTION. The hold is runner admission (infra), not your source. LightSpeed re-admits when capacity returns.",
    );
  } else if (flakeSuspect) {
    lines.push(
      "next: SUSPECTED INFRASTRUCTURE FLAKE per wake ledger -- this exact failure fingerprint recurred across lanes. Do NOT rewrite source blindly; requeue or reproduce deterministically against main.",
    );
  } else {
    lines.push(
      "next: FIX AND REPUSH. Push a new head on the same lane branch; LightSpeed re-arms automatically without polling.",
    );
  }
  if (reason) lines.push("", `reason: ${reason}`);
  const dbg = reason.match(DBG_REF_RE);
  if (dbg) {
    lines.push(
      `debug-pack: ${dbg[1]} (docs/debugging-packs.json -- symptom, root cause, falsifier and remedy)`,
    );
  }
  lines.push("", "This comment is the whole brief: one read resumes the lane.");
  return lines.join("\n");
}

/** Deterministic shard assignment for horizontal wake scale-out (FNV-1a mod total). */
export function laneInPartition(lane: string, index: number, total: number): boolean {
  if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(index) || index < 0 || index >= total) {
    throw new Error("BLIND: invalid partition bounds");
  }
  if (total === 1) return true;
  let h = 0x811c9dc5;
  for (let i = 0; i < lane.length; i++) {
    h ^= lane.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % total === index;
}

/** Process settled history records newer than `ws.watermark` idempotently. */
export function emitWakes(
  history: BatchRecord[],
  ws: WakeState,
  opts: { nowSec?: number; partition?: [number, number] } = {},
): { emitted: EmittedWake[]; metrics: string[] } {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const emitted: EmittedWake[] = [];
  const ordered = [...history].sort((a, b) => a.verdict_at - b.verdict_at);

  for (const record of ordered) {
    if (record.verdict_at <= ws.watermark) continue;
    const kind = classifyVerdict(record);
    if (!kind) {
      ws.watermark = Math.max(ws.watermark, record.verdict_at);
      continue;
    }
    for (let i = 0; i < record.members.length; i++) {
      const lane = record.members[i];
      if (opts.partition && !laneInPartition(lane, opts.partition[0], opts.partition[1])) {
        continue;
      }
      const eid = wakeEventId(record, lane, kind);
      if (eid in ws.posted) {
        ws.counters.duplicates_suppressed_total += 1;
        continue;
      }
      if (kind === "infra") {
        ws.counters.infra_wakes_suppressed_total += 1;
        ws.posted[eid] = nowSec;
        ws.kinds[eid] = kind;
        ws.lanes[eid] = lane;
        continue;
      }
      const flakeSuspect = kind === "fix" ? recordFlakeAndCheckSuspect(ws, record, lane, record.verdict_at) : false;
      if (flakeSuspect) {
        ws.counters.flake_wakes_suppressed_total += 1;
      }
      const issue = claimIssue(lane);
      const brief = buildResumeBrief(record, lane, kind, flakeSuspect);
      ws.posted[eid] = nowSec;
      ws.kinds[eid] = kind;
      ws.lanes[eid] = lane;
      ws.heads[eid] = record.heads && i < record.heads.length ? record.heads[i] : "";
      ws.issues[eid] = issue ?? 0;
      ws.counters.posted_total += 1;
      ws.last_latency_s = Math.max(0, nowSec - record.verdict_at);
      emitted.push({ event_id: eid, lane, issue, kind, flake_suspect: flakeSuspect, brief });
    }
    ws.watermark = Math.max(ws.watermark, record.verdict_at);
  }
  return { emitted, metrics: wakeMetrics(ws) };
}

/** Sweep unacted fix wakes whose head has not moved past `slaSec` and emit escalations once. */
export function sweepEscalations(
  ws: WakeState,
  currentLaneHeads: Record<string, string>,
  opts: { nowSec?: number; slaSec?: number } = {},
): { escalations: EscalationNotice[]; metrics: string[] } {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const slaSec = opts.slaSec ?? 1800;
  const escalations: EscalationNotice[] = [];

  for (const [eid, postedAt] of Object.entries(ws.posted)) {
    if (ws.kinds[eid] !== "fix") continue;
    if (eid in ws.escalated) continue;
    const ageS = nowSec - postedAt;
    if (ageS < slaSec) continue;
    const lane = ws.lanes[eid] || "";
    const issue = ws.issues[eid] || 0;
    if (!lane || issue <= 0) continue;
    const postedHead = ws.heads[eid] || "";
    const liveHead = currentLaneHeads[lane] || "";
    // If agent pushed a new head, the fix wake was acted upon -- do not escalate.
    if (postedHead && liveHead && liveHead !== postedHead) continue;

    ws.escalated[eid] = nowSec;
    ws.counters.escalations_total += 1;
    escalations.push({
      event_id: eid,
      lane,
      issue,
      age_s: ageS,
      brief: [
        `${WAKE_MARKER_PREFIX}${eid}:escalate${WAKE_MARKER_SUFFIX}`,
        "",
        `lane: ${lane}`,
        `unacted_age_s: ${ageS}`,
        "next: ESCALATED. No new head pushed within wake SLA; lease eligible for reassignment.",
      ].join("\n"),
    });
  }
  return { escalations, metrics: wakeMetrics(ws) };
}

export function wakeMetrics(ws: WakeState): string[] {
  return [
    `optimus.lightspeed.wake_posted_total=${ws.counters.posted_total}`,
    `optimus.lightspeed.wake_duplicates_suppressed_total=${ws.counters.duplicates_suppressed_total}`,
    `optimus.lightspeed.wake_flake_suppressed_total=${ws.counters.flake_wakes_suppressed_total}`,
    `optimus.lightspeed.wake_infra_suppressed_total=${ws.counters.infra_wakes_suppressed_total}`,
    `optimus.lightspeed.wake_escalations_total=${ws.counters.escalations_total}`,
    `optimus.lightspeed.wake_last_latency_s=${ws.last_latency_s}`,
  ];
}
