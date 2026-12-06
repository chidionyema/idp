// Universal Estate Heartbeat Engine -- Tempo Liveness/Authority Fold + Kimi SET-01 Illumination
// + AEI-2300 7-Axis Atomic Telemetry (idp#9088, #7833, #8847, #8881).
//
// Composes existing estate primitives into ONE live cloud spine (EstateLiveStateDO):
//   1. Tempo (chidionyema/tempo-node crates/tempo-core/src/{schema,state}.rs):
//      - Ingest-allowed kinds: heartbeat, presence, observation, anomaly, co_sign.
//      - Engine-internal kinds (command, cross_scope_request, audit, checkpoint) REFUSED at ingest.
//      - Liveness fold: alive -> stale -> anomaly -> dormant (+ planned_offline, snoozed).
//      - Authority fold: U0, U1, U2 (U3 REFUSED fail-closed); dormant/unknown -> U0; anomaly -> <= U1.
//      - Skewed device_ts keeps the observation and marks low_time_confidence = true (F-TIME-2).
//      - Append-only SHA-256 hash chain per entity (prev_hash -> atom_hash).
//   2. Kimi Observatory SET-01 Illumination ("Lightbulb" law, REGISTER-KIMI-2026-11-30.md B5):
//      - ILLUMINATED (bright white) ONLY when liveness === "alive" AND receipt_sha256 resolves to a
//        SETTLED certification-ledger record naming this entity (idp#9177; shape alone is not proof).
//      - PROVISIONAL (amber) when alive without a settled receipt or degraded.
//      - STALE (violet), ANOMALY (red), BLIND (grey), PLANNED_SILENCE (slate).
//   3. AEI-2300 Founder Surface Standard:
//      - All 7 axes on every atom: time, identity, capability, state, causality, authority, cost.
//      - Unseen canonical entities render explicitly as BLIND / dormant (never hidden or fake green).

import { FUTURE_SKEW_MS, STALE_FACTOR } from "./fold.mjs";
import { SYNC_ENTITIES } from "./sync-entities.mjs";

export const HEARTBEAT_SCHEMA = "estate-heartbeat-atom.v1";
export const TEMPO_INGEST_KINDS = Object.freeze([
  "heartbeat",
  "presence",
  "observation",
  "anomaly",
  "co_sign",
]);
export const TEMPO_INTERNAL_KINDS = Object.freeze([
  "command",
  "cross_scope_request",
  "audit",
  "checkpoint",
]);
export const TEMPO_LIVENESS = Object.freeze([
  "alive",
  "stale",
  "anomaly",
  "dormant",
  "planned_offline",
  "snoozed",
]);
export const TEMPO_AUTHORITY = Object.freeze(["U0", "U1", "U2"]);
export const ILLUMINATION_STATES = Object.freeze([
  "ILLUMINATED",
  "PROVISIONAL",
  "STALE",
  "ANOMALY",
  "BLIND",
  "PLANNED_SILENCE",
]);
export const GENESIS_HASH = "0".repeat(64);
export const MAX_ATOMS_PER_ENTITY = 32;

const ID_RE = /^[a-zA-Z0-9._:/-]{1,96}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const AUTHORITY_RANK = Object.freeze({ U0: 0, U1: 1, U2: 2 });

/**
 * Canonical estate entity census: every critical surface/engine/domain MUST have a heartbeat.
 * Any entity with zero observed beats renders truthfully as BLIND / dormant / U0.
 */
export const ESTATE_HEARTBEAT_ENTITIES = Object.freeze([
  {
    entity_id: "edge:llm.meridianlabs.cloud",
    kind: "edge-worker",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U2",
    capability_id: "cap:service/meridian-router-edge",
    source_url: "https://github.com/chidionyema/idp/tree/main/platform/router-edge",
  },
  {
    entity_id: "edge:live.meridianlabs.cloud",
    kind: "edge-worker",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U2",
    capability_id: "cap:service/estate-live-state",
    source_url: "https://github.com/chidionyema/idp/tree/main/platform/estate-live-state",
  },
  {
    entity_id: "edge:lightspeed.meridianlabs.cloud",
    kind: "edge-worker",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U2",
    capability_id: "cap:service/lightspeed-promoter",
    source_url: "https://github.com/chidionyema/idp/tree/main/platform/lightspeed-promoter",
  },
  {
    entity_id: "edge:beast.meridianlabs.cloud",
    kind: "edge-worker",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U1",
    capability_id: "cap:service/beast-edge-door",
    source_url: "https://github.com/chidionyema/idp/blob/main/platform/lightspeed-promoter/src/edge-doors.ts",
  },
  {
    entity_id: "edge:mcp.meridianlabs.cloud",
    kind: "edge-worker",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U1",
    capability_id: "cap:service/mcp-edge-front",
    source_url: "https://github.com/chidionyema/idp/blob/main/platform/lightspeed-promoter/src/edge-doors.ts",
  },
  {
    entity_id: "edge:control-theory",
    kind: "control-plane",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U2",
    capability_id: "cap:layer/platform-estate-live-state-src-control-theory",
    source_url: "https://github.com/chidionyema/idp/blob/main/platform/estate-live-state/src/control-theory.mjs",
  },
  {
    entity_id: "edge:lightspeed-wake",
    kind: "control-plane",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U2",
    capability_id: "cap:layer/platform-lightspeed-promoter-src-wake",
    source_url: "https://github.com/chidionyema/idp/blob/main/platform/lightspeed-promoter/src/wake.ts",
  },
  {
    entity_id: "site:meridianlabs.cloud",
    kind: "domain",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U1",
    capability_id: "cap:service/public-sites-meridian",
    source_url: "https://github.com/chidionyema/idp/issues/9048",
  },
  {
    entity_id: "site:mumchimp.com",
    kind: "domain",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U1",
    capability_id: "cap:service/public-sites-mumchimp",
    source_url: "https://github.com/chidionyema/idp/issues/9048",
  },
  {
    entity_id: "product:mums-concierge",
    kind: "modal-app",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U1",
    capability_id: "cap:service/mums-concierge-modal",
    source_url: "https://github.com/chidionyema/mums-concierge",
  },
  {
    entity_id: "liveness:tempo-node",
    kind: "tempo-node",
    owner: "@chidionyema",
    interval_s: 300,
    authority_granted: "U2",
    capability_id: "cap:service/tempo-node",
    source_url: "https://github.com/chidionyema/tempo-node",
  },
  {
    entity_id: "engine:meridian-control",
    kind: "rust-engine",
    owner: "@chidionyema",
    interval_s: 900,
    authority_granted: "U2",
    capability_id: "cap:layer/platform-meridian-core-engines-crates-meridian-control-src-lib",
    source_url: "https://github.com/chidionyema/idp/tree/main/platform/meridian-core-engines/crates/meridian-control",
  },
  {
    entity_id: "engine:mitp-consolidationd",
    kind: "rust-engine",
    owner: "@chidionyema",
    interval_s: 900,
    authority_granted: "U1",
    capability_id: "cap:layer/platform-meridian-core-engines-crates-mitp-consolidationd-src-lib",
    source_url: "https://github.com/chidionyema/idp/tree/main/platform/meridian-core-engines/crates/mitp-consolidationd",
  },
  {
    entity_id: "fleet:remote-lane-autosync",
    kind: "gha-workflow",
    owner: "@chidionyema",
    interval_s: 1800,
    authority_granted: "U1",
    capability_id: "cap:tool/remote-lane-autosync",
    source_url: "https://github.com/chidionyema/idp/blob/main/scripts/remote-lane-autosync.mjs",
  },
  {
    entity_id: "memory:estate-graph",
    kind: "memory-store",
    owner: "@chidionyema",
    interval_s: 900,
    authority_granted: "U1",
    capability_id: "cap:service/estate-graph",
    source_url: "https://github.com/chidionyema/idp/issues/8184",
  },
  {
    entity_id: "harness:opencode-plugins",
    kind: "harness",
    owner: "@chidionyema",
    interval_s: 900,
    authority_granted: "U1",
    capability_id: "cap:layer/platform-estate-harness-render",
    source_url: "https://github.com/chidionyema/idp/blob/main/platform/estate/harness/render.py",
  },
  // Every sync in the estate is a canonical entity: unobserved, it renders BLIND (idp#8165).
  ...SYNC_ENTITIES,
]);

export const ENTITY_BY_ID = Object.freeze(
  Object.fromEntries(ESTATE_HEARTBEAT_ENTITIES.map((e) => [e.entity_id, e])),
);

export function parseTempoAuthority(raw) {
  const s = String(raw ?? "U0").trim().toUpperCase();
  if (s === "U3") {
    return { ok: false, error: "authority level U3 is refused in v1 (Tempo spec Section 8)" };
  }
  if (!TEMPO_AUTHORITY.includes(s)) {
    return { ok: false, error: `unknown authority level: ${s}` };
  }
  return { ok: true, value: s };
}

export function foldEffectiveAuthority(liveness, granted, knownPrincipal = true) {
  if (!knownPrincipal) return "U0";
  const g = TEMPO_AUTHORITY.includes(granted) ? granted : "U0";
  if (liveness === "dormant") return "U0";
  if (liveness === "anomaly") {
    return AUTHORITY_RANK[g] > AUTHORITY_RANK.U1 ? "U1" : g;
  }
  return g;
}

export function computeLiveness(atom, nowMs) {
  if (!atom || typeof atom !== "object") return "dormant";
  const declared = atom.state?.declared_silence;
  if (declared === "planned_offline" || declared === "snoozed") return declared;
  if (atom.tempo_kind === "anomaly" || atom.state?.verdict === "ANOMALY" || atom.state?.verdict === "REFUSED") {
    return "anomaly";
  }
  const ts = atom.time?.ts;
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "dormant";
  const intervalMs = Math.max(1000, Number(atom.time?.interval_s || 300) * 1000);
  const ageMs = Math.max(0, nowMs - ts);
  if (ageMs <= intervalMs) return "alive";
  if (ageMs <= intervalMs * STALE_FACTOR) return "stale";
  return "dormant";
}

/**
 * The settled-receipt index the Lightbulb resolves against: receipt_sha256 -> { settled, subjects }.
 * Built from the DO's own certification ledger (delivery-artery `recordCertification`, which refuses
 * self-certification), so there is one ledger of settled work, not a second one (idp#9177, P7).
 */
export const EMPTY_SETTLED_INDEX = Object.freeze(new Map());

export function buildSettledReceiptIndex(certRecords = []) {
  const index = new Map();
  for (const record of certRecords || []) {
    const receipt = record?.receipt_sha256;
    if (typeof receipt !== "string" || !SHA256_RE.test(receipt)) continue;
    const subjects = new Set(
      [...(Array.isArray(record.providers_tested) ? record.providers_tested : []), record.target_url]
        .filter((s) => typeof s === "string" && s.trim())
        .map((s) => s.trim()),
    );
    const settled = record.certified === true && record.verdict === "CERTIFIED";
    index.set(receipt.toLowerCase(), { settled, subjects, run_id: record.run_id ?? null });
  }
  return index;
}

/** Why a receipt does or does not light the bulb: resolved against the ledger, never by its shape. */
export function resolveSettledReceipt(atom, settled = EMPTY_SETTLED_INDEX) {
  const receipt = atom?.authority?.receipt_sha256;
  if (typeof receipt !== "string" || !SHA256_RE.test(receipt)) return { ok: false, why: "no_receipt" };
  const record = settled.get(receipt.toLowerCase());
  if (!record) return { ok: false, why: "receipt_not_in_ledger" };
  if (!record.settled) return { ok: false, why: "receipt_not_settled" };
  const claimants = [
    atom?.identity?.entity_id,
    atom?.capability?.capability_id,
    atom?.identity?.source_url,
  ].filter((s) => typeof s === "string" && s);
  if (!claimants.some((c) => record.subjects.has(c))) return { ok: false, why: "receipt_for_other_work" };
  return { ok: true, why: "settled", run_id: record.run_id };
}

export function computeIllumination(liveness, atom, settled = EMPTY_SETTLED_INDEX) {
  if (liveness === "planned_offline" || liveness === "snoozed") return "PLANNED_SILENCE";
  if (liveness === "anomaly") return "ANOMALY";
  if (liveness === "stale") return "STALE";
  if (liveness === "dormant") return "BLIND";
  // Kimi SET-01 Lightbulb law: bright white ONLY when a healthy live entity's receipt resolves to a
  // SETTLED ledger record for the work it claims. A hash-shaped string proves nothing: a missing,
  // unrelated or unsettled receipt stays PROVISIONAL (idp#9177 P7; the shape-only check was the
  // defect the founder's review found).
  const verdict = String(atom?.capability?.verdict || "OK").toUpperCase();
  const healthy = verdict === "OK" || verdict === "PASS" || verdict === "SETTLED";
  if (liveness === "alive" && healthy && resolveSettledReceipt(atom, settled).ok) return "ILLUMINATED";
  return "PROVISIONAL";
}

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalStringify).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(value[k])).join(",") + "}";
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Validate and normalize an incoming heartbeat (supports both native AEI-2300 7-axis payloads
 * and direct chidionyema/tempo-node ingest envelopes).
 */
export function normalizeHeartbeatInput(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "heartbeat must be a JSON object" };
  }

  // Tempo strict EventKind gate
  const tempoKind = String(raw.tempo_kind || raw.kind || "heartbeat").trim().toLowerCase();
  if (TEMPO_INTERNAL_KINDS.includes(tempoKind)) {
    return { ok: false, error: `tempo kind '${tempoKind}' is internal-only and refused at ingest` };
  }
  if (!TEMPO_INGEST_KINDS.includes(tempoKind)) {
    return { ok: false, error: `unknown tempo kind '${tempoKind}'` };
  }

  // Entity / Principal identity
  const entityId = String(raw.entity_id || raw.principal || "").trim();
  if (!ID_RE.test(entityId)) {
    return { ok: false, error: "entity_id/principal missing or invalid charset" };
  }
  const catalogEntry = ENTITY_BY_ID[entityId] || null;

  // Tempo authority parse (fail-closed on U3 / unknown)
  const rawAuth =
    raw.authority?.granted ??
    raw.authority_granted ??
    catalogEntry?.authority_granted ??
    "U1";
  const authParsed = parseTempoAuthority(rawAuth);
  if (!authParsed.ok) return authParsed;

  // Interval validation
  const intervalS = Number(raw.interval_s ?? raw.time?.interval_s ?? catalogEntry?.interval_s ?? 300);
  if (!Number.isFinite(intervalS) || intervalS <= 0 || intervalS > 86_400) {
    return { ok: false, error: "interval_s must be finite in (0, 86400]" };
  }

  // Tempo F-TIME-2: advisory device_ts skew sets low_time_confidence instead of dropping observation
  const deviceTs =
    raw.device_ts !== undefined
      ? Number(raw.device_ts)
      : raw.time?.device_ts !== undefined
        ? Number(raw.time.device_ts)
        : null;
  if (deviceTs !== null && !Number.isFinite(deviceTs)) {
    return { ok: false, error: "device_ts must be a finite epoch ms number" };
  }
  const lowTimeConfidence =
    deviceTs !== null && Math.abs(deviceTs - nowMs) > FUTURE_SKEW_MS;

  const receipt = raw.authority?.receipt_sha256 ?? raw.receipt_sha256 ?? null;
  if (receipt !== null && (typeof receipt !== "string" || !SHA256_RE.test(receipt))) {
    return { ok: false, error: "receipt_sha256 must be a 64-char hex SHA-256 or null" };
  }

  const declaredSilence = raw.state?.declared_silence ?? raw.declared_silence ?? null;
  if (declaredSilence !== null && declaredSilence !== "planned_offline" && declaredSilence !== "snoozed") {
    return { ok: false, error: "declared_silence must be planned_offline, snoozed, or null" };
  }

  const source = String(raw.source || raw.identity?.source || "unknown-source").trim() || "unknown-source";
  const verdict = String(
    raw.capability?.verdict ?? raw.verdict ?? (tempoKind === "anomaly" ? "ANOMALY" : "OK"),
  )
    .trim()
    .toUpperCase();

  const atomCore = {
    schema: HEARTBEAT_SCHEMA,
    tempo_kind: tempoKind,
    time: {
      ts: nowMs,
      emitted_at: new Date(nowMs).toISOString(),
      device_ts: deviceTs,
      low_time_confidence: lowTimeConfidence,
      interval_s: intervalS,
      ttl_ms: intervalS * 1000 * STALE_FACTOR,
      next_due_at: new Date(nowMs + intervalS * 1000).toISOString(),
    },
    identity: {
      entity_id: entityId,
      principal: String(raw.principal || entityId),
      kind: String(raw.entity_kind || raw.identity?.kind || catalogEntry?.kind || "service"),
      source,
      agent: String(raw.identity?.agent ?? raw.agent ?? "UNKNOWN"),
      harness: String(raw.identity?.harness ?? raw.harness ?? "UNKNOWN"),
      model: String(raw.identity?.model ?? raw.model ?? "UNKNOWN"),
      session_id: String(raw.identity?.session_id ?? raw.session_id ?? "UNKNOWN"),
      owner: String(raw.identity?.owner ?? catalogEntry?.owner ?? "UNKNOWN"),
      source_url: String(raw.identity?.source_url ?? raw.source_url ?? catalogEntry?.source_url ?? "ABSENT"),
    },
    capability: {
      capability_id: String(
        raw.capability?.capability_id ?? raw.capability_id ?? catalogEntry?.capability_id ?? "UNKNOWN",
      ),
      contract: String(raw.capability?.contract ?? raw.contract ?? "tempo.heartbeat.v1"),
      exit_code: Number.isInteger(raw.capability?.exit_code ?? raw.exit_code)
        ? Number(raw.capability?.exit_code ?? raw.exit_code)
        : 0,
      http_status:
        raw.capability?.http_status !== undefined
          ? Number(raw.capability.http_status)
          : raw.http_status !== undefined
            ? Number(raw.http_status)
            : null,
      verdict,
    },
    state: {
      declared_silence: declaredSilence,
      verdict,
      dof_level: String(raw.state?.dof_level ?? raw.dof_level ?? "UNKNOWN"),
      commit_sha: String(raw.state?.commit_sha ?? raw.commit_sha ?? "UNKNOWN"),
      metrics:
        raw.state?.metrics && typeof raw.state.metrics === "object"
          ? raw.state.metrics
          : raw.metrics && typeof raw.metrics === "object"
            ? raw.metrics
            : {},
    },
    causality: {
      trace_id: String(raw.causality?.trace_id ?? raw.trace_id ?? "UNKNOWN"),
      parent_span: String(raw.causality?.parent_span ?? raw.parent_span ?? "UNKNOWN"),
      trigger: String(raw.causality?.trigger ?? raw.trigger ?? tempoKind),
      decision: String(raw.causality?.decision ?? raw.decision ?? "admit-heartbeat"),
      effect: String(raw.causality?.effect ?? raw.effect ?? `${entityId}:${verdict}`),
    },
    authority: {
      granted: authParsed.value,
      gate: String(raw.authority?.gate ?? raw.gate ?? "tempo.ingest.v1"),
      lease_id: String(raw.authority?.lease_id ?? raw.lease_id ?? "UNKNOWN"),
      ed25519_verified: Boolean(raw.authority?.ed25519_verified ?? raw.ed25519_verified ?? false),
      receipt_sha256: receipt,
    },
    cost: {
      cost_usd: Number.isFinite(Number(raw.cost?.cost_usd ?? raw.cost_usd))
        ? Number(raw.cost?.cost_usd ?? raw.cost_usd)
        : 0,
      tokens: Number.isFinite(Number(raw.cost?.tokens ?? raw.tokens))
        ? Number(raw.cost?.tokens ?? raw.tokens)
        : 0,
      latency_ms: Number.isFinite(Number(raw.cost?.latency_ms ?? raw.latency_ms))
        ? Number(raw.cost?.latency_ms ?? raw.latency_ms)
        : null,
      cache_hit:
        raw.cost?.cache_hit !== undefined
          ? Boolean(raw.cost.cache_hit)
          : raw.cache_hit !== undefined
            ? Boolean(raw.cache_hit)
            : null,
    },
  };

  return { ok: true, atomCore };
}

export async function chainHeartbeatAtom(atomCore, prevHash = GENESIS_HASH, seq = 1) {
  const base = {
    ...atomCore,
    seq,
    prev_hash: prevHash || GENESIS_HASH,
  };
  const atom_hash = await sha256Hex(`${base.prev_hash}|${canonicalStringify(base)}`);
  return { ...base, atom_hash };
}

export async function verifyAtomChain(atoms) {
  if (!Array.isArray(atoms) || atoms.length === 0) return { valid: true, checked: 0, broken_at: null };
  for (let i = 0; i < atoms.length; i += 1) {
    const a = atoms[i];
    if (!a || typeof a !== "object" || typeof a.atom_hash !== "string") {
      return { valid: false, checked: i, broken_at: i };
    }
    if (i > 0 && a.prev_hash !== atoms[i - 1].atom_hash) {
      return { valid: false, checked: i, broken_at: i };
    }
    const { atom_hash: claimed, ...withoutHash } = a;
    const expected = await sha256Hex(`${withoutHash.prev_hash || GENESIS_HASH}|${canonicalStringify(withoutHash)}`);
    if (claimed !== expected) {
      return { valid: false, checked: i, broken_at: i };
    }
  }
  return { valid: true, checked: atoms.length, broken_at: null };
}

/**
 * Fold canonical census + observed heartbeat atom histories into the live whole-estate
 * heartbeat & illumination view for the Founder Surface.
 */

// Learn from the existing bounded per-entity atom ring. Server receipt cadence is
// not uptime, and a self-reported latency is not an independent service verdict.
// No authority change; an absent, damaged or shifted cohort cannot train.
export function learnHeartbeat(atoms, nowMs, chainValid) {
  const unknown = (reason, n = 0) => ({
    state: "unknown", reason, observations: n, authority: "advisory_only",
  });
  if (!chainValid || !Array.isArray(atoms) || !Number.isFinite(nowMs))
    return unknown("unverified chain or clock");
  const latest = atoms.at(-1);
  const interval = latest?.time?.interval_s;
  if (!latest || !Number.isFinite(interval) || interval <= 0 ||
      !Number.isFinite(latest.time.ts) || latest.time.ts > nowMs ||
      nowMs - latest.time.ts > 2 * interval * 1000)
    return unknown("no fresh cadence");
  const entity = latest.identity?.entity_id, source = latest.identity?.source;
  const contract = latest.capability?.contract, revision = latest.state?.commit_sha;
  if (!entity || !source || source === "unknown-source" || !contract)
    return unknown("unresolved stream identity");
  // Only the contiguous most recent compatible cohort. An interval/producer/
  // release change, planned silence or unresolved device clock starts a new regime.
  const compatible = a => a?.identity?.entity_id === entity &&
    a.identity.source === source && a.capability?.contract === contract &&
    a.state?.commit_sha === revision && a.time?.interval_s === interval &&
    Number.isFinite(a.time.ts) && a.time.ts > 0 && a.time.ts <= nowMs &&
    a.time.low_time_confidence === false && !a.state?.declared_silence &&
    a.tempo_kind === "heartbeat";
  const cohort = [];
  for (const a of atoms.slice(-32).reverse()) {
    if (!compatible(a) || (cohort.length && a.time.ts >= cohort[0].time.ts)) break;
    cohort.unshift(a);
  }
  const gaps = cohort.slice(1).map((a,i) =>
    (a.time.ts - cohort[i].time.ts) / (interval * 1000));
  if (gaps.length < 16) return unknown("insufficient compatible observations", gaps.length);
  const median = xs => {
    const a = [...xs].sort((x,y)=>x-y), j=Math.floor(a.length/2);
    return a.length%2 ? a[j] : (a[j-1]+a[j])/2;
  };
  const mean = xs => xs.reduce((a,b)=>a+b,0)/xs.length;
  const quantile = (xs,p) => [...xs].sort((a,b)=>a-b)[Math.max(0,Math.ceil(xs.length*p)-1)];
  // Nested temporal evaluation: fixed training and calibration windows, then
  // untouched final holdout. Learn a simple AR(1) transition and a robust constant
  // challenger; choose on calibration only, evaluate on the final four intervals.
  function fit(xs) {
    const lag=xs.slice(0,-1),next=xs.slice(1),mx=mean(lag),my=mean(next);
    const den=lag.reduce((s,x)=>s+(x-mx)**2,0);
    const coefficient=den>1e-12 ? Math.max(-1,Math.min(1,lag.reduce((s,x,i)=>s+(x-mx)*(next[i]-my),0)/den)) : 0;
    const intercept=my-coefficient*mx;
    const center=median(xs);
    return {constant:()=>center,ar1:x=>Math.max(0,intercept+coefficient*x),coefficient,intercept};
  }
  function score(predict, xs, last) {
    const errors=xs.map((y,i)=>Math.abs(y-predict(i===0?last:xs[i-1])));
    return {mae:mean(errors),max:Math.max(...errors)};
  }
  const train=gaps.slice(0,-8),calibration=gaps.slice(-8,-4),hold=gaps.slice(-4);
  const model=fit(train);
  const c=score(model.constant,calibration,train.at(-1)),a=score(model.ar1,calibration,train.at(-1));
  const selected=a.mae<c.mae?"ar1":"constant";
  const holdout=score(model[selected],hold,calibration.at(-1));
  const baseline=score(()=>1,hold,calibration.at(-1));
  const persistence=score(x=>x,hold,calibration.at(-1));
  // No claimed uplift on ties; the conventional declared cadence remains the
  // fallback. Holdout does not select hyperparameters or get refit for this claim.
  const accepted=holdout.mae+1e-9<Math.min(baseline.mae,persistence.mae);
  const prediction=accepted?model[selected](gaps.at(-1)):1;
  const prior=gaps.slice(0,-4);
  const late=prior.filter(x=>x>1.5).length;
  const center=median(prior),mad=median(prior.map(x=>Math.abs(x-center)));
  const ageRatio=(nowMs-latest.time.ts)/(interval*1000);
  // Independent of the fitted forecast: empirical observed receipt-gap distribution.
  // The beta mean is descriptive; not an outage probability or calibrated guarantee.
  const p90=quantile(prior,.9);
  const latency=cohort.filter(x=>typeof x.cost?.latency_ms==="number"&&
    Number.isFinite(x.cost.latency_ms)&&x.cost.latency_ms>0).map(x=>x.cost.latency_ms);
  const lagAnomaly=ageRatio>Math.max(1.5,p90);
  return {
    state:accepted?"validated_cadence_model":"declared_cadence_baseline",
    observations:gaps.length, model:accepted?selected:"declared_interval",
    training:train.length, calibration:calibration.length, holdout:hold.length,
    holdout_mae_ratio:holdout.mae, baseline_mae_ratio:baseline.mae,
    persistence_mae_ratio:persistence.mae,
    predicted_next_receipt_ms:latest.time.ts+prediction*interval*1000,
    forecast_is_overdue:ageRatio>prediction,
    historical_late_gap_beta_mean:(late+1)/(prior.length+2),
    historical_gap_p90_ms:p90*interval*1000,
    robust_gap_anomaly:lagAnomaly,
    robust_gap_z:mad>0?(ageRatio-center)/(1.4826*mad):null,
    reported_latency_samples:latency.length,
    reported_latency_p90_ms:latency.length>=12?quantile(latency,.9):null,
    scope:"receipt_cadence_not_service_availability",
    authority:"advisory_only",
  };
}


// Infrastructure learning on the existing bounded heartbeat ring. HTTP transport
// results are not application correctness; resource metrics must be explicit.
// No model grants authority, suppresses incidents or changes deterministic floors.
export function learnInfrastructure(atoms,now,chainValid) {
  const unknown=reason=>({state:"unknown",reason,authority:"advisory_only"});
  if(!chainValid||!Array.isArray(atoms)||!Number.isFinite(now))return unknown("unverified history");
  const last=atoms.at(-1), interval=last?.time?.interval_s;
  if(!last||!Number.isFinite(interval)||interval<=0||!Number.isFinite(last.time.ts)||
     last.time.ts>now||now-last.time.ts>2*interval*1000)return unknown("no fresh observations");
  const id=last.identity?.entity_id,source=last.identity?.source,contract=last.capability?.contract;
  if(!id||!source||source==="unknown-source"||!contract)return unknown("unresolved producer");
  const rows=[];
  for(const x of atoms.slice(-32).reverse()){
    if(x?.identity?.entity_id!==id||x.identity.source!==source||x.capability?.contract!==contract||
       x.state?.commit_sha!==last.state?.commit_sha||x.time?.interval_s!==interval||
       x.time.low_time_confidence!==false||x.state?.declared_silence||
       !Number.isFinite(x.time.ts)||x.time.ts<=0||x.time.ts>now||
       (rows.length&&x.time.ts>=rows[0].time.ts))break;
    rows.unshift(x);
  }
  const average=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
  const median=xs=>{const s=[...xs].sort((a,b)=>a-b);return s.length%2?s[(s.length-1)/2]:(s[s.length/2-1]+s[s.length/2])/2;};
  // Consecutive probe outcomes, including actual transport failures. An expected
  // access refusal is evidence of reachability only, never a successful health label.
  const label=x=>{
    const status=x.capability?.http_status,verdict=x.capability?.verdict;
    if(x.tempo_kind==="observation"||!Number.isInteger(status))return null;
    if(status===401||status===403)return null;
    if(x.tempo_kind==="heartbeat"&&status>=200&&status<300&&verdict==="OK")return 0;
    if(x.tempo_kind==="anomaly"&&(status===0||status>=400)&&verdict==="ANOMALY")return 1;
    return null;
  };
  let transport=unknown("not a compatible HTTP probe");
  if(contract==="tempo.http-probe.v1"){
    const pairs=[];
    for(let i=1;i<rows.length;i++){
      const prev=label(rows[i-1]),next=label(rows[i]);
      if(prev!==null&&next!==null&&rows[i].time.ts-rows[i-1].time.ts<=3*interval*1000)pairs.push([prev,next]);
    }
    transport=unknown("insufficient labelled transitions");
    if(pairs.length>=20){
      const train=pairs.slice(0,-6),hold=pairs.slice(-6);
      const base=(train.reduce((s,r)=>s+r[1],0)+1)/(train.length+2);
      const fit=prior=>{const g=train.filter(x=>x[0]===prior);return {n:g.length,p:(g.reduce((s,r)=>s+r[1],0)+4*base)/(g.length+4)};};
      const groups=[fit(0),fit(1)];
      const brier=average(hold.map(([x,y])=>(groups[x].p-y)**2));
      const baseline=average(hold.map(([,y])=>(base-y)**2));
      const current=label(last);
      const accepted=groups.every(g=>g.n>=4)&&brier+1e-9<baseline;
      transport={state:accepted?"validated_transition_model":"baseline_retained",training:train.length,holdout:hold.length,
        brier,baselineBrier:baseline,nextProbeFailureProbability:current===null?null:accepted?groups[current].p:base,
        currentProbeLabel:current,scope:"next_observed_transport_probe_not_service_availability",authority:"advisory_only"};
    }
  }
  // Explicitly typed resource signals only. Missing data never becomes zero.
  // Robust slope regression is fitted on past samples and compared to persistence
  // on a final untouched window. Forecasts are limited to one hour and no longer
  // than the measured training span. Thresholds are producer-supplied policy,
  // not ML-created permissions; no claim of safety is made above a floor.
  const resources={};
  const fields=[["disk_free_mb","disk_floor_mb","lower"],["memory_available_mb","memory_floor_mb","lower"],
    ["swap_used_mb","swap_ceiling_mb","upper"],["cpu_utilisation_pct","cpu_ceiling_pct","upper"],
    ["inode_free_pct","inode_floor_pct","lower"],["connection_utilisation_pct","connection_ceiling_pct","upper"],
    ["quota_remaining","quota_floor","lower"]];
  const lastMetrics=last.state?.metrics;
  for(const [key,limitKey,direction] of fields){
    const threshold=lastMetrics?.[limitKey], current=lastMetrics?.[key];
    const percentage=key.endsWith("_pct");
    const valid=x=>typeof x==="number"&&Number.isFinite(x)&&x>=0&&(!percentage||x<=100);
    if(!valid(current)||!valid(threshold)){resources[key]=unknown("metric or declared threshold absent");continue;}
    const actualBreach=direction==="lower"?current<=threshold:current>=threshold;
    const baseInfo={current,threshold,direction,actualThresholdBreach:actualBreach};
    const series=[];
    // Resource identity must name the exact measured pool/volume/host.
    const resourceId=lastMetrics?.resource_id;
    if(typeof resourceId!=="string"||!resourceId||resourceId.length>160){resources[key]={...unknown("resource identity absent"),...baseInfo};continue;}
    for(const x of [...rows].reverse()){
      const m=x.state?.metrics;
      if(m?.resource_id!==resourceId||m?.[limitKey]!==threshold||!valid(m[key])||
         (series.length&&series[0].t-x.time.ts>3*interval*1000))break;
      series.unshift({t:x.time.ts,v:m[key]});
    }
    if(series.length<16){resources[key]={...unknown("insufficient compatible resource history"),...baseInfo,n:series.length};continue;}
    const train=series.slice(0,-4),hold=series.slice(-4);
    const rate=median(train.slice(1).map((x,i)=>(x.v-train[i].v)/((x.t-train[i].t)/60000)));
    const errors=hold.map((x,i)=>{
      const prev=i?hold[i-1]:train.at(-1);
      return Math.abs(x.v-Math.max(0,Math.min(percentage?100:Infinity,prev.v+rate*(x.t-prev.t)/60000)));
    });
    const baseline=hold.map((x,i)=>Math.abs(x.v-(i?hold[i-1]:train.at(-1)).v));
    const mae=average(errors),baselineMae=average(baseline);
    const accepted=mae+1e-9<baselineMae;
    const adverse=direction==="lower"?rate<0:rate>0;
    const horizon=Math.min(60,(train.at(-1).t-train[0].t)/60000);
    const eta=actualBreach?0:accepted&&adverse?(threshold-current)/rate:null;
    resources[key]={state:accepted?"validated_trend":"baseline_retained",...baseInfo,n:series.length,
      ratePerMinute:accepted?rate:null,holdoutMae:mae,baselineMae,horizonMinutes:horizon,
      minutesToThreshold:eta!==null&&eta>=0&&eta<=horizon?eta:null,
      scope:"measured_resource_only",authority:"advisory_only"};
  }
  return {state:"evaluated",transport,resources,observations:rows.length,authority:"advisory_only"};
}

export async function evaluateHeartbeats(
  historyByEntity = {},
  nowMs = Date.now(),
  settled = EMPTY_SETTLED_INDEX,
) {
  const allIds = new Set([
    ...ESTATE_HEARTBEAT_ENTITIES.map((e) => e.entity_id),
    ...Object.keys(historyByEntity || {}),
  ]);

  const livenessCounts = {
    alive: 0,
    stale: 0,
    anomaly: 0,
    dormant: 0,
    planned_offline: 0,
    snoozed: 0,
  };
  const illuminationCounts = {
    ILLUMINATED: 0,
    PROVISIONAL: 0,
    STALE: 0,
    ANOMALY: 0,
    BLIND: 0,
    PLANNED_SILENCE: 0,
  };
  const authorityCounts = { U0: 0, U1: 0, U2: 0 };
  const entities = [];
  const blindEntities = [];
  let chainsValid = true;

  for (const entityId of [...allIds].sort()) {
    const catalog = ENTITY_BY_ID[entityId] || null;
    const atoms = Array.isArray(historyByEntity?.[entityId]) ? historyByEntity[entityId] : [];
    const latest = atoms.length > 0 ? atoms[atoms.length - 1] : null;
    const chainCheck = await verifyAtomChain(atoms);
    if (!chainCheck.valid) chainsValid = false;

    const liveness = latest ? computeLiveness(latest, nowMs) : "dormant";
    const granted = latest?.authority?.granted || catalog?.authority_granted || "U0";
    const knownPrincipal = Boolean(catalog || latest);
    const effective = foldEffectiveAuthority(liveness, granted, knownPrincipal);
    const illumination = latest ? computeIllumination(liveness, latest, settled) : "BLIND";
    const receipt_resolution = latest ? resolveSettledReceipt(latest, settled).why : "no_receipt";
    const ageMs = latest?.time?.ts !== undefined ? Math.max(0, nowMs - latest.time.ts) : null;
    const intervalS = latest?.time?.interval_s || catalog?.interval_s || 300;
    const ttlMs = intervalS * 1000 * STALE_FACTOR;

    livenessCounts[liveness] = (livenessCounts[liveness] || 0) + 1;
    illuminationCounts[illumination] = (illuminationCounts[illumination] || 0) + 1;
    authorityCounts[effective] = (authorityCounts[effective] || 0) + 1;
    if (illumination === "BLIND") blindEntities.push(entityId);

    entities.push({
      entity_id: entityId,
      canonical: Boolean(catalog),
      kind: latest?.identity?.kind || catalog?.kind || "service",
      owner: latest?.identity?.owner || catalog?.owner || "UNKNOWN",
      source_url: latest?.identity?.source_url || catalog?.source_url || "ABSENT",
      capability_id: latest?.capability?.capability_id || catalog?.capability_id || "UNKNOWN",
      liveness,
      illumination,
      pulsing: liveness === "alive", // AEI-2300 Rendering Rule 3: motion stops when feed stops
      authority_granted: granted,
      authority_effective: effective,
      age_ms: ageMs,
      interval_s: intervalS,
      ttl_ms: ttlMs,
      atom_count: atoms.length,
      chain_valid: chainCheck.valid,
      learning: learnHeartbeat(atoms, nowMs, chainCheck.valid),
      infrastructure_learning: learnInfrastructure(atoms, nowMs, chainCheck.valid),
      ed25519_verified: Boolean(latest?.authority?.ed25519_verified),
      receipt_sha256: latest?.authority?.receipt_sha256 || null,
      receipt_resolution,
      low_time_confidence: Boolean(latest?.time?.low_time_confidence),
      latency_ms: latest?.cost?.latency_ms ?? null,
      http_status: latest?.capability?.http_status ?? null,
      sync: catalog?.sync ?? null,
      verdict: latest?.state?.verdict ?? null,
      metrics: latest?.state?.metrics ?? {},
      commit_sha: latest?.state?.commit_sha || "UNKNOWN",
      latest_atom: latest,
      blind_reason: latest ? null : "no heartbeat received yet",
    });
  }

  return {
    schema: HEARTBEAT_SCHEMA,
    as_of: new Date(nowMs).toISOString(),
    now_ms: nowMs,
    axes: ["time", "identity", "capability", "state", "causality", "authority", "cost"],
    total_entities: entities.length,
    chains_valid: chainsValid,
    liveness: livenessCounts,
    illumination: illuminationCounts,
    authority: authorityCounts,
    blind_entities: blindEntities,
    infrastructure_learning_coverage: { total: entities.length, probeModels: entities.filter(e=>e.infrastructure_learning.transport?.state === "validated_transition_model").length, resourceModels: entities.reduce((n,e)=>n+Object.values(e.infrastructure_learning.resources??{}).filter(r=>r.state === "validated_trend").length,0), predictedBreaches: entities.reduce((n,e)=>n+Object.values(e.infrastructure_learning.resources??{}).filter(r=>r.minutesToThreshold!==null&&r.minutesToThreshold!==undefined).length,0), authority:"advisory_only" },
    learning_coverage: { total: entities.length, evaluated: entities.filter(e => e.learning.state !== "unknown").length, validated: entities.filter(e => e.learning.state === "validated_cadence_model").length, anomalous: entities.filter(e => e.learning.robust_gap_anomaly === true).length, authority: "advisory_only" },
    entities,
  };
}
