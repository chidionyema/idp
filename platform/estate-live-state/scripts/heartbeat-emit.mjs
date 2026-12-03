#!/usr/bin/env node
// Zero-Mac Live Estate Heartbeat Emitter (idp#9088, #7833, AEI-2300).
// Probes real production endpoints across Cloudflare Edge + Modal, computes SHA-256
// receipts over the observed response bodies, and emits 7-axis Tempo + Kimi SET-01
// heartbeat atoms to POST https://live.meridianlabs.cloud/api/heartbeats.
//
// Usage:
//   node scripts/heartbeat-emit.mjs --dry-run
//   LIVE_STATE_INGEST_TOKEN=... node scripts/heartbeat-emit.mjs --post

import { createHash } from "node:crypto";

export const PROBE_TARGETS = Object.freeze([
  {
    entity_id: "edge:llm.meridianlabs.cloud",
    url: "https://llm.meridianlabs.cloud/health",
    expectStatus: [200],
    capability_id: "cap:service/meridian-router-edge",
  },
  {
    entity_id: "edge:live.meridianlabs.cloud",
    url: "https://live.meridianlabs.cloud/health",
    expectStatus: [200],
    capability_id: "cap:service/estate-live-state",
  },
  {
    entity_id: "edge:lightspeed.meridianlabs.cloud",
    url: "https://lightspeed.meridianlabs.cloud/health",
    expectStatus: [200],
    capability_id: "cap:service/lightspeed-promoter",
  },
  {
    entity_id: "edge:beast.meridianlabs.cloud",
    url: "https://beast.meridianlabs.cloud/health",
    expectStatus: [200],
    capability_id: "cap:service/beast-edge-door",
  },
  {
    entity_id: "edge:mcp.meridianlabs.cloud",
    url: "https://mcp.meridianlabs.cloud/health",
    expectStatus: [200, 503],
    capability_id: "cap:service/mcp-edge-front",
  },
  {
    entity_id: "edge:control-theory",
    url: "https://live.meridianlabs.cloud/control/state",
    expectStatus: [200, 401],
    capability_id: "cap:layer/platform-estate-live-state-src-control-theory",
  },
  {
    entity_id: "edge:lightspeed-wake",
    url: "https://lightspeed.meridianlabs.cloud/wake/metrics",
    expectStatus: [200, 401],
    capability_id: "cap:layer/platform-lightspeed-promoter-src-wake",
  },
  {
    entity_id: "site:meridianlabs.cloud",
    url: "https://meridianlabs.cloud/",
    expectStatus: [200],
    capability_id: "cap:service/public-sites-meridian",
  },
  {
    entity_id: "site:mumchimp.com",
    url: "https://mumchimp.com/",
    expectStatus: [200],
    capability_id: "cap:service/public-sites-mumchimp",
  },
  {
    entity_id: "product:mums-concierge",
    url: "https://chidionyema--mums-concierge-web-web.us-east.modal.run/concierge/surface",
    expectStatus: [200],
    capability_id: "cap:service/mums-concierge-modal",
  },
]);

export async function probeTarget(target, fetchImpl = fetch) {
  const started = Date.now();
  try {
    const res = await fetchImpl(target.url, { signal: AbortSignal.timeout(8000) });
    const body = await res.text();
    const latency_ms = Date.now() - started;
    const ok = target.expectStatus.includes(res.status);
    let commit_sha = "UNKNOWN";
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed?.commit_sha === "string") commit_sha = parsed.commit_sha;
    } catch {
      /* non-JSON body */
    }
    const receipt_sha256 = createHash("sha256")
      .update(`${target.entity_id}|${res.status}|${body}`)
      .digest("hex");
    return {
      entity_id: target.entity_id,
      tempo_kind: ok ? "heartbeat" : "anomaly",
      source: "estate-heartbeat-emitter",
      device_ts: Date.now(),
      identity: {
        agent: "heartbeat-emitter",
        harness: "cloud-probe",
        model: "deterministic",
      },
      capability: {
        capability_id: target.capability_id,
        contract: "tempo.http-probe.v1",
        exit_code: ok ? 0 : 1,
        http_status: res.status,
        verdict: ok ? "OK" : "ANOMALY",
      },
      state: {
        commit_sha,
        verdict: ok ? "OK" : "ANOMALY",
        metrics: { bytes: body.length, url: target.url },
      },
      causality: {
        trigger: "scheduled-probe",
        decision: ok ? "verify-http-expected" : "flag-http-anomaly",
        effect: `${target.entity_id}:HTTP_${res.status}`,
      },
      authority: {
        gate: "tempo.http-probe.v1",
        receipt_sha256: ok ? receipt_sha256 : null,
      },
      cost: { cost_usd: 0, tokens: 0, latency_ms },
    };
  } catch (err) {
    return {
      entity_id: target.entity_id,
      tempo_kind: "anomaly",
      source: "estate-heartbeat-emitter",
      device_ts: Date.now(),
      capability: {
        capability_id: target.capability_id,
        contract: "tempo.http-probe.v1",
        exit_code: 2,
        http_status: 0,
        verdict: "ANOMALY",
      },
      state: {
        verdict: "ANOMALY",
        metrics: { error: String(err?.message || err).slice(0, 160), url: target.url },
      },
      causality: {
        trigger: "scheduled-probe",
        decision: "flag-probe-error",
        effect: `${target.entity_id}:PROBE_ERROR`,
      },
      authority: { gate: "tempo.http-probe.v1", receipt_sha256: null },
      cost: { cost_usd: 0, tokens: 0, latency_ms: Date.now() - started },
    };
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run") || !args.has("--post");
  const baseUrl = (process.env.LIVE_STATE_URL || "https://live.meridianlabs.cloud").replace(/\/$/, "");
  const atoms = await Promise.all(PROBE_TARGETS.map((t) => probeTarget(t)));
  if (dryRun) {
    console.log(JSON.stringify({ mode: "dry-run", count: atoms.length, atoms }, null, 2));
    return;
  }
  const token = process.env.LIVE_STATE_INGEST_TOKEN || "";
  if (!token) {
    console.error("REFUSED: LIVE_STATE_INGEST_TOKEN is required for --post");
    process.exit(2);
  }
  const res = await fetch(`${baseUrl}/api/heartbeats`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(atoms),
  });
  const text = await res.text();
  console.log(`POST ${baseUrl}/api/heartbeats -> HTTP ${res.status} ${text}`);
  if (!res.ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
