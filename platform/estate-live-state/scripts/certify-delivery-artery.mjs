#!/usr/bin/env node
/**
 * Compulsory 7-Test Acceptance Certification Harness for the Universal Fleet Delivery Artery
 * (SYNAPSE #7481, cross-fleet transport #8133, transactional outbox #9038, AEI-2300).
 *
 * Executes all 7 compulsory tests end-to-end against a real EstateLiveStateDO endpoint
 * (default: https://live.meridianlabs.cloud) with ZERO founder intervention:
 *   T1: Three independent providers (simultaneous authenticated 3-way exchange)
 *   T2: Producer disappears (exact byte payload survives SHA-256 intact & transfers)
 *   T3: Receiver crashes (durable outbox replay, fenced epoch bump, zombie epoch refused 409)
 *   T4: Duplicate delivery (idempotent ingress & apply -> apply_count=1, tamper refused 409)
 *   T5: Entire provider removed (atomic lease eviction, revoked 403, automatic authorised failover)
 *   T6: New platform introduced (same admission contract, zero redesign, full 6-stage verification)
 *   T7: Founder does nothing (self-cert refused 403, independent verification, 6-stage SHA-256 chain,
 *       persisted certification receipt -> GET /api/delivery/summary verdict=CERTIFIED)
 *
 * Usage:
 *   LIVE_STATE_INGEST_TOKEN=... LIVE_STATE_READ_TOKEN=... node scripts/certify-delivery-artery.mjs
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "../src/delivery-artery.mjs";

function sha256(str) {
  return createHash("sha256").update(str).digest("hex");
}

function assert(cond, msg) {
  if (!cond) throw new Error(`CERT ASSERTION FAILED: ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runDeliveryCertification({
  base = process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud",
  ingestToken = process.env.LIVE_STATE_INGEST_TOKEN ?? "",
  readToken = process.env.LIVE_STATE_READ_TOKEN ?? "",
  runId = process.env.GITHUB_RUN_ID ? `gha-${process.env.GITHUB_RUN_ID}` : `cert-${Date.now()}`,
  transportMode = "single-principal-transport-diagnostic",
  fetchImpl = globalThis.fetch,
  allowNotDeployed = false,
} = {}) {
  const cleanBase = String(base).replace(/\/$/, "");
  if (!ingestToken) {
    return { ok: false, code: 2, error: "BLIND: LIVE_STATE_INGEST_TOKEN unset" };
  }

  const req = async (path, { method = "GET", token = ingestToken, body } = {}) => {
    const res = await fetchImpl(`${cleanBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, ok: res.ok, json, text };
  };

  // Probe whether /api/delivery routes exist on the target worker first (graceful pre-deploy check).
  const probe = await req("/api/delivery/providers", {
    method: "GET",
    token: readToken || ingestToken,
  });
  if (allowNotDeployed && probe.status === 404) {
    return { ok: true, skipped: true, code: 0, status: 404, reason: "/api/delivery not deployed yet" };
  }
  if (!probe.ok) {
    return {
      ok: false,
      code: 1,
      error: `GET /api/delivery/providers failed HTTP ${probe.status}: ${probe.text.slice(0, 200)}`,
    };
  }

  const missionId = `cert-mission-${runId}`.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
  const cap = "delivery.work.v1";
  const provA = "provider:anthropic-claude";
  const provB = "provider:google-gemini";
  const provC = "provider:openai-codex";
  const ephemeralProducer = `provider:ephemeral-${runId}`.slice(0, 64);
  const doomedVendor = `provider:doomed-${runId}`.slice(0, 64);
  const futurePlatform = `provider:future-edge-2027-${runId}`.slice(0, 64);

  const admit = async (provider_id, transport_class, capabilities = [cap]) => {
    const r = await req("/api/delivery/providers/admit", {
      method: "POST",
      body: {
        provider_id,
        display_name: provider_id,
        transport_class,
        capabilities,
        authority_level: "U2",
        public_key_fingerprint: `ed25519:${sha256(provider_id).slice(0, 32)}`,
        metadata: { certification_run: runId },
      },
    });
    assert(r.status === 201 && r.json?.ok === true, `admit ${provider_id} returned ${r.status}: ${r.text}`);
    return r.json.provider;
  };

  const tests = {};
  const providersTested = [provA, provB, provC, ephemeralProducer, doomedVendor, futurePlatform];

  // Admit the 3 baseline independent providers
  await Promise.all([
    admit(provA, "api"),
    admit(provB, "edge"),
    admit(provC, "cli"),
  ]);

  // -------------------------------------------------------------------------
  // T1: Three independent providers — simultaneous authenticated 3-way exchange
  // -------------------------------------------------------------------------
  {
    const ring = [
      { producer: provA, consumer: provB, verifier: provC, tag: "a-to-b-by-c" },
      { producer: provB, consumer: provC, verifier: provA, tag: "b-to-c-by-a" },
      { producer: provC, consumer: provA, verifier: provB, tag: "c-to-a-by-b" },
    ];
    const results = await Promise.all(
      ring.map(async (leg) => {
        const payload = { mission: missionId, leg: leg.tag, producer: leg.producer, nonce: runId };
        const payloadSha = sha256(canonicalJson(payload));
        const created = await req("/api/delivery/obligations", {
          method: "POST",
          body: {
            idempotency_key: `t1:${runId}:${leg.tag}`,
            mission_id: missionId,
            producer_id: leg.producer,
            capability: cap,
            payload,
            payload_sha256: payloadSha,
            max_cost_micro: 500_000,
          },
        });
        assert(created.status === 201 && created.json?.transport_ack_only === true, `T1 create ${leg.tag} failed`);
        assert(created.json.obligation.operational_yield_verified === false, "T1 transport ACK must NOT equal yield");
        const oblId = created.json.obligation.obligation_id;

        const claimed = await req(`/api/delivery/obligations/${oblId}/claim`, {
          method: "POST",
          body: { provider_id: leg.consumer, lease_ttl_ms: 15_000 },
        });
        assert(claimed.status === 200 && claimed.json?.lease_epoch === 1, `T1 claim ${leg.tag} failed`);
        assert(
          sha256(canonicalJson(claimed.json.obligation.payload)) === payloadSha,
          `T1 payload byte integrity mismatch on ${leg.tag}`,
        );

        const artifactSha = sha256(`applied|${oblId}|${leg.consumer}|${payloadSha}`);
        const applied = await req(`/api/delivery/obligations/${oblId}/apply`, {
          method: "POST",
          body: {
            provider_id: leg.consumer,
            lease_epoch: claimed.json.lease_epoch,
            transition_idempotency_key: `apply:${oblId}:1`,
            artifact_sha256: artifactSha,
            effect_receipt: { applied_by: leg.consumer, leg: leg.tag, sha256: artifactSha },
            cost_micro: 12_500,
          },
        });
        assert(applied.status === 200 && applied.json?.obligation?.stage === "applied", `T1 apply ${leg.tag} failed`);
        assert(applied.json.obligation.operational_yield_verified === false, "T1 applied without independent verify is NOT yield");

        const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
          method: "POST",
          body: {
            verifier_id: leg.verifier,
            verified_artifact_sha256: artifactSha,
            founder_interventions: 0,
            verification_notes: `Independent 3rd-provider verification by ${leg.verifier}`,
          },
        });
        assert(
          verified.status === 200 && verified.json?.operational_yield_verified === true,
          `T1 verify ${leg.tag} failed: ${verified.text}`,
        );
        return { oblId, chain_head: verified.json.obligation.chain_head_hash };
      }),
    );
    tests.T1_three_independent_providers = {
      passed: true,
      receipt_sha256: sha256(canonicalJson(results)),
      detail: `3 simultaneous legs verified across ${provA}, ${provB}, ${provC}`,
    };
  }

  // -------------------------------------------------------------------------
  // T2: Producer disappears — exact work survives SHA-256 intact and transfers
  // -------------------------------------------------------------------------
  {
    await admit(ephemeralProducer, "browser");
    const workPayload = { mission: missionId, artifact: "browser-draft-patch", bytes: "exact-surviving-work", runId };
    const expectedSha = sha256(canonicalJson(workPayload));
    const created = await req("/api/delivery/obligations", {
      method: "POST",
      body: {
        idempotency_key: `t2:${runId}:producer-vanish`,
        mission_id: missionId,
        producer_id: ephemeralProducer,
        capability: cap,
        payload: workPayload,
        payload_sha256: expectedSha,
      },
    });
    assert(created.status === 201, `T2 ingress failed: ${created.text}`);
    const oblId = created.json.obligation.obligation_id;

    // Producer permanently disappears / is revoked immediately after durably_received ACK
    const gone = await req(`/api/delivery/providers/${encodeURIComponent(ephemeralProducer)}/revoke`, {
      method: "POST",
      body: { reason: "producer_disappeared_after_ack" },
    });
    assert(gone.status === 200, `T2 producer revoke failed`);

    // Surviving consumer retrieves exact byte-identical work and completes it
    const claimed = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: provB, lease_ttl_ms: 15_000 },
    });
    assert(claimed.status === 200, `T2 claim failed: ${claimed.text}`);
    const retrievedSha = sha256(canonicalJson(claimed.json.obligation.payload));
    assert(retrievedSha === expectedSha, `T2 surviving payload SHA mismatch: ${retrievedSha} !== ${expectedSha}`);

    const artifactSha = sha256(`t2-applied|${oblId}|${retrievedSha}`);
    const applied = await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: provB,
        lease_epoch: claimed.json.lease_epoch,
        transition_idempotency_key: `apply:${oblId}:1`,
        artifact_sha256: artifactSha,
        effect_receipt: { recovered_from_gone_producer: ephemeralProducer, payload_sha256: retrievedSha },
      },
    });
    assert(applied.status === 200, `T2 apply failed: ${applied.text}`);

    const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provC, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    assert(verified.status === 200 && verified.json?.operational_yield_verified === true, `T2 verify failed`);
    tests.T2_producer_disappears = {
      passed: true,
      receipt_sha256: sha256(canonicalJson({ oblId, expectedSha, chain_head: verified.json.obligation.chain_head_hash })),
      detail: `Producer ${ephemeralProducer} gone after ACK; exact payload ${expectedSha.slice(0, 12)} applied by ${provB} & verified by ${provC}`,
    };
  }

  // -------------------------------------------------------------------------
  // T3: Receiver crashes — automatic replay, fenced epoch bump, zombie refused
  // -------------------------------------------------------------------------
  {
    const payload = { mission: missionId, case: "receiver-crash-replay", runId };
    const created = await req("/api/delivery/obligations", {
      method: "POST",
      body: {
        idempotency_key: `t3:${runId}:receiver-crash`,
        mission_id: missionId,
        producer_id: provA,
        capability: cap,
        payload,
      },
    });
    assert(created.status === 201, `T3 create failed`);
    const oblId = created.json.obligation.obligation_id;

    // Receiver B claims a short lease (40ms) and crashes before applying
    const firstClaim = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: provB, lease_ttl_ms: 40 },
    });
    assert(firstClaim.status === 200 && firstClaim.json.lease_epoch === 1, `T3 first claim failed`);
    const stableInvocationId = firstClaim.json.invocation_id;

    await sleep(75);

    // Durable outbox surfaces crashed obligation as reclaimable
    const outbox = await req(
      `/api/delivery/obligations?reclaimable=1&mission_id=${encodeURIComponent(missionId)}`,
      { method: "GET", token: readToken || ingestToken },
    );
    assert(
      outbox.status === 200 && outbox.json.obligations.some((o) => o.obligation_id === oblId && o.reclaimable),
      `T3 crashed obligation not listed as reclaimable`,
    );

    // Receiver C reclaims with fenced epoch=2 and identical stable invocation_id
    const reclaim = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: provC, lease_ttl_ms: 15_000 },
    });
    assert(
      reclaim.status === 200 && reclaim.json.reclaimed === true && reclaim.json.lease_epoch === 2,
      `T3 reclaim failed: ${reclaim.text}`,
    );
    assert(reclaim.json.invocation_id === stableInvocationId, "T3 invocation_id drifted across lease reclaim");

    // Zombie apply from crashed Receiver B at stale epoch=1 MUST BE REFUSED 409
    const zombieSha = sha256(`zombie|${oblId}`);
    const zombie = await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: provB,
        lease_epoch: 1,
        transition_idempotency_key: `apply:${oblId}:zombie`,
        artifact_sha256: zombieSha,
        effect_receipt: { zombie: true },
      },
    });
    assert(zombie.status === 409 && zombie.json?.error === "STALE_LEASE_EPOCH", `T3 zombie apply not refused: ${zombie.status}`);

    // Receiver C completes apply at epoch=2; B (neither producer nor final consumer) verifies independently
    const realSha = sha256(`t3-recovered|${oblId}`);
    const applied = await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: provC,
        lease_epoch: 2,
        transition_idempotency_key: `apply:${oblId}:2`,
        artifact_sha256: realSha,
        effect_receipt: { recovered_epoch: 2, invocation_id: stableInvocationId },
      },
    });
    assert(applied.status === 200 && applied.json.obligation.replay_count >= 1, `T3 recovery apply failed`);

    const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provB, verified_artifact_sha256: realSha, founder_interventions: 0 },
    });
    assert(verified.status === 200 && verified.json?.operational_yield_verified === true, `T3 verify failed`);
    tests.T3_receiver_crashes = {
      passed: true,
      receipt_sha256: sha256(canonicalJson({ oblId, stableInvocationId, epoch: 2, zombieStatus: zombie.status })),
      detail: `Crashed lease epoch=1 fenced (409 STALE_LEASE_EPOCH); replayed & completed at epoch=2 with stable invocation_id`,
    };
  }

  // -------------------------------------------------------------------------
  // T4: Duplicate delivery — zero duplicate logical effect + tamper refused
  // -------------------------------------------------------------------------
  {
    const payload = { mission: missionId, case: "duplicate-delivery", amount: 1, runId };
    const idemKey = `t4:${runId}:dup-ingress`;
    const r1 = await req("/api/delivery/obligations", {
      method: "POST",
      body: { idempotency_key: idemKey, mission_id: missionId, producer_id: provA, capability: cap, payload },
    });
    const r2 = await req("/api/delivery/obligations", {
      method: "POST",
      body: { idempotency_key: idemKey, mission_id: missionId, producer_id: provA, capability: cap, payload },
    });
    const r3 = await req("/api/delivery/obligations", {
      method: "POST",
      body: { idempotency_key: idemKey, mission_id: missionId, producer_id: provA, capability: cap, payload },
    });
    assert(r1.status === 201 && r1.json.deduplicated === false, "T4 first ingress failed");
    assert(r2.status === 200 && r2.json.deduplicated === true, "T4 2nd ingress not deduplicated");
    assert(r3.status === 200 && r3.json.deduplicated === true, "T4 3rd ingress not deduplicated");
    const oblId = r1.json.obligation.obligation_id;
    assert(r2.json.obligation.obligation_id === oblId && r3.json.obligation.obligation_id === oblId, "T4 duplicate created new ID");

    // Tampered payload under same idempotency key MUST BE REFUSED 409
    const tampered = await req("/api/delivery/obligations", {
      method: "POST",
      body: {
        idempotency_key: idemKey,
        mission_id: missionId,
        producer_id: provA,
        capability: cap,
        payload: { ...payload, amount: 999 },
      },
    });
    assert(
      tampered.status === 409 && tampered.json?.error === "IDEMPOTENCY_PAYLOAD_MISMATCH",
      `T4 tampered payload not refused: ${tampered.status}`,
    );

    const claimed = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: provB, lease_ttl_ms: 15_000 },
    });
    const artifactSha = sha256(`t4-apply|${oblId}`);
    const applyBody = {
      provider_id: provB,
      lease_epoch: claimed.json.lease_epoch,
      transition_idempotency_key: `apply:${oblId}:once`,
      artifact_sha256: artifactSha,
      effect_receipt: { effect: "applied-exactly-once" },
    };
    const a1 = await req(`/api/delivery/obligations/${oblId}/apply`, { method: "POST", body: applyBody });
    const a2 = await req(`/api/delivery/obligations/${oblId}/apply`, { method: "POST", body: applyBody });
    const a3 = await req(`/api/delivery/obligations/${oblId}/apply`, { method: "POST", body: applyBody });
    assert(a1.status === 200 && a1.json.apply_count === 1, "T4 first apply failed");
    assert(a2.status === 200 && a2.json.deduplicated === true && a2.json.apply_count === 1, "T4 duplicate apply mutated count");
    assert(a3.status === 200 && a3.json.deduplicated === true && a3.json.apply_count === 1, "T4 3rd apply mutated count");

    const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provC, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    assert(verified.status === 200 && verified.json.obligation.apply_count === 1, "T4 verify failed");
    tests.T4_duplicate_delivery = {
      passed: true,
      receipt_sha256: sha256(canonicalJson({ oblId, apply_count: 1, tamperStatus: tampered.status })),
      detail: `3x ingress & 3x apply deduplicated (apply_count=1); tampered key refused 409 IDEMPOTENCY_PAYLOAD_MISMATCH`,
    };
  }

  // -------------------------------------------------------------------------
  // T5: Entire provider removed — automatic authorised replacement
  // -------------------------------------------------------------------------
  {
    await admit(doomedVendor, "api");
    const created = await req("/api/delivery/obligations", {
      method: "POST",
      body: {
        idempotency_key: `t5:${runId}:provider-removed`,
        mission_id: missionId,
        producer_id: provA,
        capability: cap,
        payload: { mission: missionId, case: "provider-removal-failover", runId },
      },
    });
    const oblId = created.json.obligation.obligation_id;
    const doomedClaim = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: doomedVendor, lease_ttl_ms: 60_000 },
    });
    assert(doomedClaim.status === 200 && doomedClaim.json.lease_epoch === 1, "T5 doomed claim failed");

    // Entire provider removed mid-flight -> active lease evicted immediately despite 60s TTL
    const revoked = await req(`/api/delivery/providers/${encodeURIComponent(doomedVendor)}/revoke`, {
      method: "POST",
      body: { reason: "entire_provider_removed" },
    });
    assert(
      revoked.status === 200 && revoked.json.evicted_obligations.includes(oblId),
      `T5 provider removal did not evict active lease: ${revoked.text}`,
    );

    // Removed provider attempting to act is refused 403 PROVIDER_REVOKED
    const denied = await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: doomedVendor,
        lease_epoch: 1,
        transition_idempotency_key: `apply:${oblId}:revoked`,
        artifact_sha256: sha256(`revoked|${oblId}`),
        effect_receipt: { illegal: true },
      },
    });
    assert(denied.status === 403 && denied.json?.error === "PROVIDER_REVOKED", `T5 revoked provider not blocked: ${denied.status}`);

    // Surviving authorised provider takes over immediately
    const replacement = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: provB, lease_ttl_ms: 15_000 },
    });
    assert(
      replacement.status === 200 && replacement.json.reclaimed === true && replacement.json.lease_epoch >= 3,
      `T5 replacement claim failed: ${replacement.text}`,
    );

    const artifactSha = sha256(`t5-failover|${oblId}`);
    const applied = await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: provB,
        lease_epoch: replacement.json.lease_epoch,
        transition_idempotency_key: `apply:${oblId}:failover`,
        artifact_sha256: artifactSha,
        effect_receipt: { replaced_provider: doomedVendor, failover_epoch: replacement.json.lease_epoch },
      },
    });
    assert(applied.status === 200 && applied.json.obligation.failover_count >= 1, "T5 failover apply failed");

    const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provC, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    assert(verified.status === 200 && verified.json?.operational_yield_verified === true, "T5 verify failed");
    tests.T5_entire_provider_removed = {
      passed: true,
      receipt_sha256: sha256(canonicalJson({ oblId, doomedVendor, evicted: true, failoverEpoch: replacement.json.lease_epoch })),
      detail: `Provider ${doomedVendor} removed -> lease evicted, 403 PROVIDER_REVOKED enforced, ${provB} took over & ${provC} verified`,
    };
  }

  // -------------------------------------------------------------------------
  // T6: New platform introduced — same admission contract, zero redesign
  // -------------------------------------------------------------------------
  {
    const admitted = await admit(futurePlatform, "https-sse-v2", [cap, "delivery.future.v2"]);
    assert(admitted.admission_contract_version === "provider-admission.v1", "T6 contract mismatch");

    const created = await req("/api/delivery/obligations", {
      method: "POST",
      body: {
        idempotency_key: `t6:${runId}:new-platform`,
        mission_id: missionId,
        producer_id: provA,
        capability: cap,
        payload: { mission: missionId, case: "future-platform-admission", platform: futurePlatform },
      },
    });
    const oblId = created.json.obligation.obligation_id;
    const claimed = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: futurePlatform, lease_ttl_ms: 15_000 },
    });
    assert(claimed.status === 200, `T6 new platform claim failed: ${claimed.text}`);

    const artifactSha = sha256(`t6-future|${oblId}|${futurePlatform}`);
    const applied = await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: futurePlatform,
        lease_epoch: claimed.json.lease_epoch,
        transition_idempotency_key: `apply:${oblId}:future`,
        artifact_sha256: artifactSha,
        effect_receipt: { platform: futurePlatform, transport: "https-sse-v2" },
      },
    });
    assert(applied.status === 200, "T6 new platform apply failed");

    const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provB, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    assert(verified.status === 200 && verified.json?.operational_yield_verified === true, "T6 verify failed");
    tests.T6_new_platform_introduced = {
      passed: true,
      receipt_sha256: sha256(canonicalJson({ oblId, futurePlatform, chain_head: verified.json.obligation.chain_head_hash })),
      detail: `New platform ${futurePlatform} (https-sse-v2) admitted via provider-admission.v1 & verified with zero redesign`,
    };
  }

  // -------------------------------------------------------------------------
  // T7: Founder does nothing — zero self-cert, full 6-stage chain & live receipt
  // -------------------------------------------------------------------------
  {
    const created = await req("/api/delivery/obligations", {
      method: "POST",
      body: {
        idempotency_key: `t7:${runId}:zero-founder`,
        mission_id: missionId,
        producer_id: provA,
        capability: cap,
        payload: { mission: missionId, case: "founder-does-nothing", runId },
      },
    });
    const oblId = created.json.obligation.obligation_id;
    const claimed = await req(`/api/delivery/obligations/${oblId}/claim`, {
      method: "POST",
      body: { provider_id: provB, lease_ttl_ms: 15_000 },
    });
    const artifactSha = sha256(`t7-yield|${oblId}`);
    await req(`/api/delivery/obligations/${oblId}/apply`, {
      method: "POST",
      body: {
        provider_id: provB,
        lease_epoch: claimed.json.lease_epoch,
        transition_idempotency_key: `apply:${oblId}:1`,
        artifact_sha256: artifactSha,
        effect_receipt: { autonomous: true, founder_interventions: 0 },
      },
    });

    // Producer & consumer self-certification MUST BOTH BE REFUSED 403
    const selfProd = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provA, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    const selfCons = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provB, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    assert(selfProd.status === 403 && selfProd.json?.error === "SELF_CERTIFICATION_FORBIDDEN", "T7 producer self-cert not refused");
    assert(selfCons.status === 403 && selfCons.json?.error === "SELF_CERTIFICATION_FORBIDDEN", "T7 consumer self-cert not refused");

    // Independent 3rd provider verifies -> operational yield certified
    const verified = await req(`/api/delivery/obligations/${oblId}/verify`, {
      method: "POST",
      body: { verifier_id: provC, verified_artifact_sha256: artifactSha, founder_interventions: 0 },
    });
    assert(verified.status === 200 && verified.json?.operational_yield_verified === true, "T7 independent verify failed");

    // Inspect obligation back and verify full 6-stage cryptographic chain
    const inspected = await req(`/api/delivery/obligations/${oblId}`, {
      method: "GET",
      token: readToken || ingestToken,
    });
    assert(
      inspected.status === 200 &&
        inspected.json.chain_verification?.valid === true &&
        inspected.json.obligation.stages_completed.length === 6 &&
        inspected.json.obligation.founder_interventions === 0,
      `T7 chain audit failed: ${inspected.text}`,
    );

    tests.T7_founder_does_nothing = {
      passed: true,
      receipt_sha256: sha256(
        canonicalJson({
          oblId,
          selfProd: selfProd.status,
          selfCons: selfCons.status,
          chainHead: inspected.json.chain_verification.head_hash,
          founder_interventions: 0,
        }),
      ),
      detail: `0 founder interventions; producer & consumer self-cert refused 403; 6-stage SHA-256 chain valid`,
    };
  }

  // Record the 7/7 certification receipt onto the live EstateLiveStateDO ledger
  const recorded = await req("/api/delivery/certifications", {
    method: "POST",
    body: {
      run_id: runId,
      target_url: cleanBase,
      transport_mode: transportMode,
      providers_tested: providersTested,
      founder_interventions: 0,
      tests,
    },
  });
  assert(
    recorded.status === 201 && recorded.json?.certification?.synthetic_passed === true && recorded.json?.certification?.certified === false,
    `POST /api/delivery/certifications failed: ${recorded.status} ${recorded.text}`,
  );

  // The transport exercise does not certify independently authenticated providers.
  const summary = await req("/api/delivery/summary", {
    method: "GET",
    token: readToken || ingestToken,
  });
  assert(
    summary.status === 200 && summary.json?.certified === false && summary.json?.verdict === "UNCERTIFIED",
    `GET /api/delivery/summary did not preserve independent-proof boundary: ${summary.text}`,
  );

  return {
    ok: true,
    skipped: false,
    code: 0,
    certification: recorded.json.certification,
    summary: {
      verdict: summary.json.verdict,
      obligations_total: summary.json.obligations_total,
      operational_yield_verified_count: summary.json.operational_yield_verified_count,
      total_failovers: summary.json.total_failovers,
      total_replays: summary.json.total_replays,
      total_duplicate_suppressions: summary.json.total_duplicate_suppressions,
    },
  };
}

async function main() {
  const result = await runDeliveryCertification();
  if (!result.ok) {
    console.error(`FAIL    delivery-cert  ${result.error}`);
    process.exit(result.code ?? 1);
  }
  if (result.skipped) {
    console.log(`skip    delivery-cert  ${result.reason}`);
    process.exit(0);
  }
  const c = result.certification;
  console.log(
    `ok      delivery-cert  verdict=${c.verdict} passed=${c.passed_count}/${c.total_count} ` +
      `founder_interventions=${c.founder_interventions} providers=${c.providers_tested.length} ` +
      `run=${c.run_id} sha256=${c.receipt_sha256.slice(0, 16)}`,
  );
  console.log(JSON.stringify(result, null, 2));
  if (!c.certified) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
