#!/usr/bin/env node
// Tempo Node -> Estate Live State Heartbeat Emitter (idp#7833, #9088, AEI-2300).
//
// Bridges Meridian's Rust Tempo Node (`platform/tempo/`, `chidionyema/tempo-node`)
// directly into the canonical Founder Surface (`https://live.meridianlabs.cloud/api/heartbeats`):
//   - When TEMPO_NODE_URL (or --url) is provided, probes `/health` and `/state`,
//     computes a SHA-256 receipt over the observed response body ONLY when `health.ok`
//     is true, ledger is unrefused, and clock confidence is not degraded (Kimi SET-01 law),
//     and emits 7-axis AEI-2300 atoms for `liveness:tempo-node` + every Tempo principal.
//   - When no live TEMPO_NODE_URL is configured yet, verifies the imported `platform/tempo/`
//     tree integrity (`IMPORT-SHA`, `Cargo.toml`, `Cargo.lock`, `tempo-estate`) and emits
//     an honest `observation` with `receipt_sha256: null` (PROVISIONAL / amber, NEVER fake green).
//
// Usage:
//   node platform/tempo/tools/emit-live-heartbeats.mjs --dry-run [--url http://127.0.0.1:8080]
//   LIVE_STATE_INGEST_TOKEN=... node platform/tempo/tools/emit-live-heartbeats.mjs --post [--url ...]

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TEMPO_DIR = resolve(HERE, "..");
const VALID_AUTHORITIES = new Set(["U0", "U1", "U2"]);

export function readImportSha(tempoDir = DEFAULT_TEMPO_DIR) {
  const shaPath = join(tempoDir, "IMPORT-SHA");
  if (!existsSync(shaPath)) return "UNKNOWN";
  const raw = readFileSync(shaPath, "utf8").trim();
  return /^[0-9a-f]{40}$/i.test(raw) ? raw : "UNKNOWN";
}

function clampAuthority(raw) {
  const v = String(raw ?? "U0").trim().toUpperCase();
  return VALID_AUTHORITIES.has(v) ? v : "U0";
}

function principalToTempoKind(liveness, frozen) {
  if (frozen || liveness === "anomaly") return "anomaly";
  if (liveness === "alive") return "heartbeat";
  return "observation";
}

export function buildTempoNodeAtoms({
  health,
  state,
  url,
  latencyMs = 0,
  rawBody = "",
  importSha = "UNKNOWN",
  nowMs = Date.now(),
}) {
  const ledger = state?.ledger ?? {};
  const timeConfidence = String(health?.time_confidence ?? state?.time?.confidence ?? "unknown");
  const refused = ledger?.refused ?? null;
  const healthy =
    health?.ok === true &&
    !refused &&
    timeConfidence !== "degraded" &&
    timeConfidence !== "unknown";

  const receiptSha256 = healthy
    ? createHash("sha256")
        .update(`liveness:tempo-node|${url}|${rawBody || JSON.stringify({ health, state })}`)
        .digest("hex")
    : null;

  const principals = Array.isArray(state?.principals) ? state.principals : [];
  const nodeId = String(health?.node_id ?? state?.node_id ?? "tempo-node");
  const deviceTs = typeof state?.time?.ts === "number" ? state.time.ts : nowMs;

  const nodeAtom = {
    entity_id: "liveness:tempo-node",
    tempo_kind: healthy ? "heartbeat" : "anomaly",
    source: "tempo-node-emitter",
    device_ts: deviceTs,
    identity: {
      agent: "tempo-node-emitter",
      harness: "tempo-node",
      model: "deterministic",
    },
    capability: {
      capability_id: "cap:service/tempo-node",
      contract: "tempo.node-health.v1",
      exit_code: healthy ? 0 : 1,
      http_status: 200,
      verdict: healthy ? "OK" : "ANOMALY",
    },
    state: {
      commit_sha: importSha,
      verdict: healthy ? "OK" : "ANOMALY",
      metrics: {
        mode: "live-http-probe",
        node_id: nodeId,
        version: state?.version ?? "unknown",
        last_seq: health?.last_seq ?? ledger?.last_seq ?? 0,
        records: ledger?.records ?? 0,
        torn_recovered: ledger?.torn_recovered ?? false,
        refused,
        time_confidence: timeConfidence,
        total_dropped: state?.bus?.total_dropped ?? 0,
        principals_count: principals.length,
        url,
      },
    },
    causality: {
      trigger: "tempo-node-probe",
      decision: healthy ? "verify-tempo-ledger-and-state" : "flag-tempo-anomaly",
      effect: healthy
        ? `liveness:tempo-node:SEQ_${health?.last_seq ?? 0}`
        : `liveness:tempo-node:ANOMALY_${refused ? "LEDGER_REFUSED" : timeConfidence}`,
    },
    authority: {
      gate: "tempo.node-health.v1",
      level: healthy ? "U2" : "U1",
      receipt_sha256: receiptSha256,
    },
    cost: {
      cost_usd: 0,
      tokens: 0,
      latency_ms: latencyMs,
    },
  };

  const principalAtoms = principals.map((p) => {
    const pid = String(p?.id ?? "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
    const liveness = String(p?.liveness ?? "stale");
    const frozen = Boolean(p?.frozen);
    const kind = principalToTempoKind(liveness, frozen);
    const pHealthy = healthy && kind === "heartbeat" && !p?.demoted;
    const pReceipt = pHealthy
      ? createHash("sha256")
          .update(`tempo-principal:${nodeId}:${pid}|${JSON.stringify(p)}`)
          .digest("hex")
      : null;

    return {
      entity_id: `tempo:${nodeId}:${pid}`.slice(0, 96),
      tempo_kind: kind,
      source: "tempo-node-emitter",
      device_ts: typeof p?.last_seen_ms === "number" && p.last_seen_ms > 0 ? p.last_seen_ms : deviceTs,
      identity: {
        agent: pid,
        harness: "tempo-node",
        model: "deterministic",
      },
      capability: {
        capability_id: "cap:service/tempo-node",
        contract: "tempo.principal-state.v1",
        exit_code: pHealthy ? 0 : 1,
        http_status: 200,
        verdict: pHealthy ? "OK" : kind === "anomaly" ? "ANOMALY" : "DEGRADED",
      },
      state: {
        commit_sha: importSha,
        verdict: liveness.toUpperCase(),
        metrics: {
          node_id: nodeId,
          principal: pid,
          liveness,
          granted: clampAuthority(p?.granted),
          effective_authority: clampAuthority(p?.effective_authority),
          frozen,
          demoted: Boolean(p?.demoted),
          anomaly_reasons: Array.isArray(p?.anomaly_reasons) ? p.anomaly_reasons : [],
        },
      },
      causality: {
        trigger: "tempo-node-state-fold",
        decision: pHealthy ? "attest-principal-alive" : "report-principal-non-alive",
        effect: `${nodeId}:${pid}:${liveness}`,
      },
      authority: {
        gate: "tempo.principal-state.v1",
        level: clampAuthority(p?.effective_authority),
        receipt_sha256: pReceipt,
      },
      cost: {
        cost_usd: 0,
        tokens: 0,
        latency_ms: latencyMs,
      },
    };
  });

  return [nodeAtom, ...principalAtoms];
}

export async function probeTempoNode({
  url,
  tempoDir = DEFAULT_TEMPO_DIR,
  fetchImpl = fetch,
  nowMs = Date.now(),
}) {
  const base = String(url).replace(/\/$/, "");
  const importSha = readImportSha(tempoDir);
  const started = Date.now();
  try {
    const [hRes, sRes] = await Promise.all([
      fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(8000) }),
      fetchImpl(`${base}/state`, { signal: AbortSignal.timeout(8000) }),
    ]);
    const [hText, sText] = await Promise.all([hRes.text(), sRes.text()]);
    const latencyMs = Date.now() - started;
    if (!hRes.ok || !sRes.ok) {
      return [
        {
          entity_id: "liveness:tempo-node",
          tempo_kind: "anomaly",
          source: "tempo-node-emitter",
          device_ts: nowMs,
          identity: { agent: "tempo-node-emitter", harness: "tempo-node", model: "deterministic" },
          capability: {
            capability_id: "cap:service/tempo-node",
            contract: "tempo.node-health.v1",
            exit_code: 1,
            http_status: !hRes.ok ? hRes.status : sRes.status,
            verdict: "ANOMALY",
          },
          state: {
            commit_sha: importSha,
            verdict: "ANOMALY",
            metrics: { mode: "live-http-probe", health_status: hRes.status, state_status: sRes.status, url: base },
          },
          causality: {
            trigger: "tempo-node-probe",
            decision: "flag-http-anomaly",
            effect: `liveness:tempo-node:HTTP_${hRes.status}_${sRes.status}`,
          },
          authority: { gate: "tempo.node-health.v1", level: "U0", receipt_sha256: null },
          cost: { cost_usd: 0, tokens: 0, latency_ms: latencyMs },
        },
      ];
    }
    const health = JSON.parse(hText);
    const state = JSON.parse(sText);
    return buildTempoNodeAtoms({
      health,
      state,
      url: base,
      latencyMs,
      rawBody: `${hText}\n${sText}`,
      importSha,
      nowMs,
    });
  } catch (err) {
    return [
      {
        entity_id: "liveness:tempo-node",
        tempo_kind: "anomaly",
        source: "tempo-node-emitter",
        device_ts: nowMs,
        identity: { agent: "tempo-node-emitter", harness: "tempo-node", model: "deterministic" },
        capability: {
          capability_id: "cap:service/tempo-node",
          contract: "tempo.node-health.v1",
          exit_code: 2,
          http_status: 0,
          verdict: "ANOMALY",
        },
        state: {
          commit_sha: importSha,
          verdict: "ANOMALY",
          metrics: { mode: "live-http-probe", error: String(err?.message || err).slice(0, 160), url: base },
        },
        causality: {
          trigger: "tempo-node-probe",
          decision: "flag-probe-error",
          effect: "liveness:tempo-node:PROBE_ERROR",
        },
        authority: { gate: "tempo.node-health.v1", level: "U0", receipt_sha256: null },
        cost: { cost_usd: 0, tokens: 0, latency_ms: Date.now() - started },
      },
    ];
  }
}

export function buildImportIntegrityAtom({ tempoDir = DEFAULT_TEMPO_DIR, nowMs = Date.now() } = {}) {
  const required = [
    "IMPORT-SHA",
    "Cargo.toml",
    "Cargo.lock",
    "crates/tempo-core/src/lib.rs",
    "crates/tempo-adapters/src/lib.rs",
    "crates/tempo-estate/src/estate.rs",
  ];
  const missing = required.filter((rel) => !existsSync(join(tempoDir, rel)));
  const importSha = readImportSha(tempoDir);
  const intact = missing.length === 0 && importSha !== "UNKNOWN";
  const digest = intact
    ? createHash("sha256")
        .update(required.map((rel) => `${rel}:${readFileSync(join(tempoDir, rel), "utf8").length}`).join("\n"))
        .digest("hex")
    : null;

  // Honest PROVISIONAL observation when no TEMPO_NODE_URL is configured yet:
  // receipt_sha256 stays null so Kimi SET-01 never falsely illuminates a non-deployed node.
  return {
    entity_id: "liveness:tempo-node",
    tempo_kind: intact ? "observation" : "anomaly",
    source: "tempo-node-emitter",
    device_ts: nowMs,
    identity: {
      agent: "tempo-node-emitter",
      harness: "tempo-import-verifier",
      model: "deterministic",
    },
    capability: {
      capability_id: "cap:service/tempo-node",
      contract: "tempo.import-integrity.v1",
      exit_code: intact ? 0 : 1,
      http_status: 0,
      verdict: intact ? "PROVISIONAL" : "ANOMALY",
    },
    state: {
      commit_sha: importSha,
      verdict: intact ? "IMPORTED_AWAITING_LIVE_HOST" : "IMPORT_INCOMPLETE",
      metrics: {
        mode: "import-verified-no-live-url",
        import_sha: importSha,
        tree_manifest_sha256: digest,
        missing_files: missing,
      },
    },
    causality: {
      trigger: "scheduled-integrity-check",
      decision: intact ? "report-provisional-no-live-url" : "flag-incomplete-import",
      effect: intact
        ? "liveness:tempo-node:PROVISIONAL_IMPORT_VERIFIED"
        : `liveness:tempo-node:MISSING_${missing.length}`,
    },
    authority: {
      gate: "tempo.import-integrity.v1",
      level: "U0",
      receipt_sha256: null,
    },
    cost: {
      cost_usd: 0,
      tokens: 0,
      latency_ms: 0,
    },
  };
}

export async function collectTempoHeartbeats({
  url = process.env.TEMPO_NODE_URL || "",
  tempoDir = DEFAULT_TEMPO_DIR,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  if (url && String(url).trim()) {
    return probeTempoNode({ url: String(url).trim(), tempoDir, fetchImpl, nowMs });
  }
  return [buildImportIntegrityAtom({ tempoDir, nowMs })];
}

export async function postHeartbeats({
  baseUrl = process.env.LIVE_STATE_URL || "https://live.meridianlabs.cloud",
  token = process.env.LIVE_STATE_INGEST_TOKEN || "",
  atoms,
  allowNotDeployed = false,
  fetchImpl = fetch,
}) {
  if (!token) {
    return { ok: false, code: 2, status: 0, body: "REFUSED: LIVE_STATE_INGEST_TOKEN is required" };
  }
  const cleanBase = String(baseUrl).replace(/\/$/, "");
  const res = await fetchImpl(`${cleanBase}/api/heartbeats`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(atoms),
  });
  const body = await res.text();
  if (allowNotDeployed && res.status === 404) {
    return { ok: true, skipped: true, code: 0, status: 404, body };
  }
  return { ok: res.ok, skipped: false, code: res.ok ? 0 : 1, status: res.status, body };
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const urlIdx = argv.indexOf("--url");
  const url = urlIdx >= 0 ? argv[urlIdx + 1] : process.env.TEMPO_NODE_URL || "";
  const dryRun = args.has("--dry-run") || !args.has("--post");
  const atoms = await collectTempoHeartbeats({ url });
  if (dryRun) {
    console.log(JSON.stringify({ mode: "dry-run", count: atoms.length, atoms }, null, 2));
    return;
  }
  const res = await postHeartbeats({ atoms });
  console.log(`POST /api/heartbeats -> HTTP ${res.status} ${res.body}`);
  if (!res.ok) process.exit(res.code);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
