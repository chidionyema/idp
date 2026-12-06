/**
 * Universal Fleet Delivery Artery -- 6-Stage Cryptographically Chained Delivery Lifecycle,
 * Provider Admission/Revocation, Fenced Epoch Leases & 7-Test Certification Ledger
 * (SYNAPSE #7481, cross-fleet transport #8133, transactional outbox #9038, AEI-2300).
 *
 * Non-negotiable invariants enforced inside EstateLiveStateDO storage transactions:
 *   1. Six strict monotonic stages:
 *        produced -> transmitted -> durably_received -> consumed -> applied -> independently_verified
 *   2. Transport ACK (durably_received) is NEVER conflated with delivery of work (applied)
 *      or operational yield (independently_verified).
 *   3. Atomic idempotency with canonical payload SHA-256 binding:
 *        - same idempotency_key + same payload_sha256 -> deduplicated replay (zero duplicate effect)
 *        - same idempotency_key + different payload_sha256 -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
 *   4. Fenced monotonic lease epochs (`lease_epoch`):
 *        - stale lease writes from crashed or replaced receivers -> 409 STALE_LEASE_EPOCH
 *        - stable `invocation_id` preserved across lease reclaims
 *   5. Universal provider admission contract:
 *        - any existing or future platform joins via POST /api/delivery/providers/admit
 *        - revoking a provider atomically evicts & fences all active leases it holds and
 *          refuses subsequent actions with 403 PROVIDER_REVOKED
 *   6. Independent verification refuses self-certification:
 *        - verifier_id !== producer_id && verifier_id !== consumer_id -> 403 SELF_CERTIFICATION_FORBIDDEN
 *        - verified_artifact_sha256 === applied_artifact_sha256 -> 422 ARTIFACT_DIGEST_MISMATCH
 *        - full 6-stage SHA-256 transition chain verified before operational_yield_verified = true
 *   7. Integer micro-unit cost accounting (never float) with fail-closed budget ceiling.
 */

export const DELIVERY_SCHEMA = "estate-delivery-artery.v1";

export const DELIVERY_STAGES = Object.freeze([
  "produced",
  "transmitted",
  "durably_received",
  "consumed",
  "applied",
  "independently_verified",
]);

export const STAGE_INDEX = Object.freeze(
  Object.fromEntries(DELIVERY_STAGES.map((s, i) => [s, i])),
);

export const ALLOWED_TRANSPORTS = Object.freeze([
  "api",
  "consumer",
  "browser",
  "cli",
  "edge",
  "webhook",
  "https-sse-v2",
  "nats-jetstream",
  "custom",
]);

export const ALLOWED_AUTHORITIES = Object.freeze(["U1", "U2"]);
export const ALLOWED_PRIVACY = Object.freeze(["private", "public-metadata"]);

export const COMPULSORY_CERT_TESTS = Object.freeze([
  "T1_three_independent_providers",
  "T2_producer_disappears",
  "T3_receiver_crashes",
  "T4_duplicate_delivery",
  "T5_entire_provider_removed",
  "T6_new_platform_introduced",
  "T7_founder_does_nothing",
]);

export const GENESIS_HASH = "0".repeat(64);
const ID_RE = /^[a-zA-Z0-9._:/-]{2,96}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const PROV_PREFIX = "dlv:prov:";
export const OBL_PREFIX = "dlv:obl:";
export const IDEM_PREFIX = "dlv:idem:";
export const CERT_PREFIX = "dlv:cert:";
export const MAX_CERT_HISTORY = 24;
const DEFAULT_LEASE_TTL_MS = 30_000;
const MIN_LEASE_TTL_MS = 20;
const MAX_LEASE_TTL_MS = 3_600_000;
const DEFAULT_OBL_TTL_MS = 3_600_000;

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashTransition(prevHash, entry) {
  const body = {
    seq: entry.seq,
    stage: entry.stage,
    actor: entry.actor,
    ts_ms: entry.ts_ms,
    lease_epoch: entry.lease_epoch,
    detail: entry.detail ?? {},
  };
  return sha256Hex(`${prevHash}|${canonicalJson(body)}`);
}

export async function verifyTransitionChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return { valid: false, reason: "empty chain" };
  let prev = GENESIS_HASH;
  for (let i = 0; i < chain.length; i++) {
    const step = chain[i];
    if (step.seq !== i + 1) return { valid: false, reason: `seq gap at index ${i}` };
    if (step.prev_hash !== prev) return { valid: false, reason: `prev_hash mismatch at seq ${step.seq}` };
    const expected = await hashTransition(prev, step);
    if (step.hash !== expected) return { valid: false, reason: `hash mismatch at seq ${step.seq}` };
    prev = step.hash;
  }
  return { valid: true, length: chain.length, head_hash: prev };
}

function makeResponse(status, body) {
  return { status, body };
}

async function appendTransition(obl, { stage, actor, ts_ms, lease_epoch, detail }) {
  const chain = Array.isArray(obl.stage_chain) ? obl.stage_chain : [];
  const prev_hash = chain.length > 0 ? chain[chain.length - 1].hash : GENESIS_HASH;
  const seq = chain.length + 1;
  const entry = { seq, stage, actor, ts_ms, lease_epoch, detail: detail ?? {}, prev_hash };
  entry.hash = await hashTransition(prev_hash, entry);
  chain.push(entry);
  obl.stage_chain = chain;
  obl.chain_head_hash = entry.hash;
  return entry;
}

export function isReclaimable(obl, nowMs) {
  if (!obl) return false;
  if (obl.stage === "durably_received") return true;
  if (obl.stage === "consumed") {
    if (!obl.lease_holder) return true;
    if (typeof obl.lease_expires_at_ms === "number" && obl.lease_expires_at_ms <= nowMs) return true;
  }
  return false;
}

export function publicObligationView(obl, nowMs = Date.now()) {
  const idx = STAGE_INDEX[obl.stage] ?? 0;
  return {
    obligation_id: obl.obligation_id,
    invocation_id: obl.invocation_id,
    idempotency_key: obl.idempotency_key,
    mission_id: obl.mission_id,
    capability: obl.capability,
    privacy_class: obl.privacy_class,
    producer_id: obl.producer_id,
    consumer_id: obl.consumer_id,
    verifier_id: obl.verifier_id,
    stage: obl.stage,
    stage_index: idx,
    stages_completed: DELIVERY_STAGES.slice(0, idx + 1),
    transport_acked: idx >= STAGE_INDEX.durably_received,
    work_applied: idx >= STAGE_INDEX.applied,
    operational_yield_verified: idx >= STAGE_INDEX.independently_verified && obl.chain_valid === true,
    payload_sha256: obl.payload_sha256,
    payload: obl.privacy_class === "public-metadata" ? null : obl.payload,
    applied_artifact_sha256: obl.applied_artifact_sha256 ?? null,
    verified_artifact_sha256: obl.verified_artifact_sha256 ?? null,
    effect_receipt: obl.effect_receipt ?? null,
    lease_holder: obl.lease_holder ?? null,
    lease_epoch: obl.lease_epoch,
    lease_expires_at_ms: obl.lease_expires_at_ms ?? null,
    reclaimable: isReclaimable(obl, nowMs),
    replay_count: obl.replay_count ?? 0,
    failover_count: obl.failover_count ?? 0,
    duplicate_suppressions: obl.duplicate_suppressions ?? 0,
    apply_count: obl.apply_count ?? 0,
    max_cost_micro: obl.max_cost_micro,
    spent_micro: obl.spent_micro,
    founder_interventions: obl.founder_interventions ?? 0,
    dissent: Array.isArray(obl.dissent) ? obl.dissent : [],
    chain_valid: obl.chain_valid !== false,
    chain_head_hash: obl.chain_head_hash,
    stage_chain: obl.stage_chain,
    created_at_ms: obl.created_at_ms,
    updated_at_ms: obl.updated_at_ms,
    expires_at_ms: obl.expires_at_ms,
  };
}

// --------------------------------------------------------------------------- Provider Admission

export async function admitProvider(storage, body, nowMs = Date.now()) {
  const provider_id = String(body?.provider_id ?? "").trim();
  if (!ID_RE.test(provider_id)) {
    return makeResponse(422, { error: "INVALID_PROVIDER_ID", detail: "provider_id must match [a-zA-Z0-9._:/-]{2,96}" });
  }
  const transport_class = String(body?.transport_class ?? "api").trim();
  if (!ALLOWED_TRANSPORTS.includes(transport_class)) {
    return makeResponse(422, { error: "INVALID_TRANSPORT_CLASS", allowed: ALLOWED_TRANSPORTS });
  }
  const authority_level = String(body?.authority_level ?? "U1").trim().toUpperCase();
  if (!ALLOWED_AUTHORITIES.includes(authority_level)) {
    return makeResponse(422, { error: "INVALID_AUTHORITY_LEVEL", allowed: ALLOWED_AUTHORITIES });
  }
  const capabilities = Array.isArray(body?.capabilities)
    ? [...new Set(body.capabilities.map((c) => String(c).trim()).filter((c) => ID_RE.test(c)))]
    : [];
  if (capabilities.length === 0) {
    return makeResponse(422, { error: "CAPABILITIES_REQUIRED", detail: "at least one valid capability is required" });
  }
  const display_name = String(body?.display_name ?? provider_id).trim().slice(0, 96);
  const public_key_fingerprint = String(body?.public_key_fingerprint ?? "").trim();
  if (!public_key_fingerprint || public_key_fingerprint.length < 8) {
    return makeResponse(422, { error: "PUBLIC_KEY_FINGERPRINT_REQUIRED" });
  }

  let record;
  await storage.transaction(async (txn) => {
    const existing = await txn.get(`${PROV_PREFIX}${provider_id}`);
    record = {
      provider_id,
      display_name,
      transport_class,
      capabilities,
      authority_level,
      public_key_fingerprint,
      status: "ACTIVE",
      revoked_reason: null,
      revoked_at_ms: null,
      admitted_at_ms: existing?.admitted_at_ms ?? nowMs,
      updated_at_ms: nowMs,
      admission_contract_version: "provider-admission.v1",
      metadata: body?.metadata && typeof body.metadata === "object" ? body.metadata : {},
    };
    await txn.put(`${PROV_PREFIX}${provider_id}`, record);
  });
  return makeResponse(201, { ok: true, provider: record });
}

export async function revokeProvider(storage, providerId, body, nowMs = Date.now()) {
  const provider_id = String(providerId ?? "").trim();
  const reason = String(body?.reason ?? "provider_removed").trim().slice(0, 200);
  let outcome;
  await storage.transaction(async (txn) => {
    const prov = await txn.get(`${PROV_PREFIX}${provider_id}`);
    if (!prov) {
      outcome = makeResponse(404, { error: "PROVIDER_NOT_FOUND", provider_id });
      return;
    }
    prov.status = "REVOKED";
    prov.revoked_reason = reason;
    prov.revoked_at_ms = nowMs;
    prov.updated_at_ms = nowMs;
    await txn.put(`${PROV_PREFIX}${provider_id}`, prov);

    // Atomically fence & release every active lease held by this revoked provider.
    const allObls = await txn.list({ prefix: OBL_PREFIX });
    const evicted = [];
    for (const [key, obl] of allObls.entries()) {
      if (obl.stage === "consumed" && obl.lease_holder === provider_id) {
        obl.lease_holder = null;
        obl.lease_expires_at_ms = nowMs;
        obl.lease_epoch = (obl.lease_epoch ?? 0) + 1;
        obl.failover_count = (obl.failover_count ?? 0) + 1;
        obl.updated_at_ms = nowMs;
        await appendTransition(obl, {
          stage: "consumed",
          actor: "delivery-artery:failover",
          ts_ms: nowMs,
          lease_epoch: obl.lease_epoch,
          detail: { event: "provider_revoked_lease_evicted", revoked_provider: provider_id, reason },
        });
        await txn.put(key, obl);
        evicted.push(obl.obligation_id);
      }
    }
    outcome = makeResponse(200, {
      ok: true,
      provider: prov,
      evicted_obligations: evicted,
      evicted_count: evicted.length,
    });
  });
  return outcome;
}

async function requireActiveProvider(txn, providerId, requiredCapability = null) {
  const id = String(providerId ?? "").trim();
  if (!id) return { ok: false, status: 422, error: "PROVIDER_ID_REQUIRED" };
  const prov = await txn.get(`${PROV_PREFIX}${id}`);
  if (!prov) return { ok: false, status: 403, error: "PROVIDER_NOT_ADMITTED", provider_id: id };
  if (prov.status !== "ACTIVE") {
    return {
      ok: false,
      status: 403,
      error: "PROVIDER_REVOKED",
      provider_id: id,
      revoked_reason: prov.revoked_reason,
    };
  }
  if (requiredCapability && !prov.capabilities.includes(requiredCapability) && !prov.capabilities.includes("*")) {
    return {
      ok: false,
      status: 403,
      error: "PROVIDER_CAPABILITY_DENIED",
      provider_id: id,
      required_capability: requiredCapability,
    };
  }
  return { ok: true, provider: prov };
}

// --------------------------------------------------------------------------- Stage 0..2: Atomic Ingress

export async function createObligation(storage, body, nowMs = Date.now()) {
  const idempotency_key = String(body?.idempotency_key ?? "").trim();
  if (!idempotency_key || idempotency_key.length > 128) {
    return makeResponse(422, { error: "IDEMPOTENCY_KEY_REQUIRED" });
  }
  const producer_id = String(body?.producer_id ?? "").trim();
  const capability = String(body?.capability ?? "").trim();
  if (!ID_RE.test(capability)) {
    return makeResponse(422, { error: "INVALID_CAPABILITY" });
  }
  if (body?.payload === undefined || body?.payload === null) {
    return makeResponse(422, { error: "PAYLOAD_REQUIRED" });
  }
  const privacy_class = String(body?.privacy_class ?? "private").trim();
  if (!ALLOWED_PRIVACY.includes(privacy_class)) {
    return makeResponse(422, { error: "INVALID_PRIVACY_CLASS", allowed: ALLOWED_PRIVACY });
  }
  const max_cost_micro = Number.isInteger(body?.max_cost_micro) && body.max_cost_micro >= 0
    ? body.max_cost_micro
    : 1_000_000;
  const ttlMs = Number.isInteger(body?.ttl_ms) && body.ttl_ms >= 500
    ? Math.min(body.ttl_ms, 86_400_000)
    : DEFAULT_OBL_TTL_MS;
  const expires_at_ms = typeof body?.expires_at_ms === "number" ? body.expires_at_ms : nowMs + ttlMs;
  if (expires_at_ms <= nowMs) {
    return makeResponse(422, { error: "OBLIGATION_ALREADY_EXPIRED" });
  }
  const mission_id = String(body?.mission_id ?? `mission-${nowMs}`).trim().slice(0, 96);
  const payload_sha256 = await sha256Hex(canonicalJson(body.payload));
  if (body?.payload_sha256 && String(body.payload_sha256).toLowerCase() !== payload_sha256) {
    return makeResponse(422, {
      error: "PAYLOAD_DIGEST_MISMATCH",
      expected: payload_sha256,
      provided: body.payload_sha256,
    });
  }
  const produced_ts_ms = typeof body?.produced_at_ms === "number" ? body.produced_at_ms : nowMs;
  const transmitted_ts_ms = typeof body?.transmitted_at_ms === "number" ? body.transmitted_at_ms : nowMs;
  const obligation_id = `obl-${(await sha256Hex(`${idempotency_key}|${payload_sha256}`)).slice(0, 20)}`;
  const invocation_id = `inv-${(await sha256Hex(`invoke|${obligation_id}|${mission_id}`)).slice(0, 20)}`;

  let outcome;
  await storage.transaction(async (txn) => {
    const auth = await requireActiveProvider(txn, producer_id);
    if (!auth.ok) {
      outcome = makeResponse(auth.status, auth);
      return;
    }
    const idemKey = `${IDEM_PREFIX}${idempotency_key}`;
    const existingId = await txn.get(idemKey);
    if (existingId) {
      const existing = await txn.get(`${OBL_PREFIX}${existingId}`);
      if (existing) {
        if (existing.payload_sha256 !== payload_sha256) {
          outcome = makeResponse(409, {
            error: "IDEMPOTENCY_PAYLOAD_MISMATCH",
            idempotency_key,
            existing_payload_sha256: existing.payload_sha256,
            incoming_payload_sha256: payload_sha256,
          });
          return;
        }
        existing.duplicate_suppressions = (existing.duplicate_suppressions ?? 0) + 1;
        existing.updated_at_ms = nowMs;
        await txn.put(`${OBL_PREFIX}${existingId}`, existing);
        outcome = makeResponse(200, {
          ok: true,
          deduplicated: true,
          transport_ack_only: existing.stage === "durably_received",
          obligation: publicObligationView(existing, nowMs),
        });
        return;
      }
    }

    const obl = {
      obligation_id,
      invocation_id,
      idempotency_key,
      mission_id,
      capability,
      privacy_class,
      producer_id,
      consumer_id: null,
      verifier_id: null,
      stage: "durably_received",
      payload: body.payload,
      payload_sha256,
      applied_artifact_sha256: null,
      verified_artifact_sha256: null,
      effect_receipt: null,
      apply_idempotency_key: null,
      verify_idempotency_key: null,
      apply_count: 0,
      lease_holder: null,
      lease_epoch: 0,
      lease_expires_at_ms: null,
      replay_count: 0,
      failover_count: 0,
      duplicate_suppressions: 0,
      max_cost_micro,
      spent_micro: 0,
      founder_interventions: 0,
      dissent: [],
      stage_chain: [],
      chain_head_hash: GENESIS_HASH,
      chain_valid: true,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
      expires_at_ms,
    };

    await appendTransition(obl, {
      stage: "produced",
      actor: producer_id,
      ts_ms: produced_ts_ms,
      lease_epoch: 0,
      detail: { payload_sha256, transport_class: auth.provider.transport_class },
    });
    await appendTransition(obl, {
      stage: "transmitted",
      actor: producer_id,
      ts_ms: transmitted_ts_ms,
      lease_epoch: 0,
      detail: { ingress: "estate-live-state-edge", idempotency_key },
    });
    await appendTransition(obl, {
      stage: "durably_received",
      actor: "estate-live-state-do",
      ts_ms: nowMs,
      lease_epoch: 0,
      detail: { persisted_before_ack: true, payload_sha256 },
    });

    await txn.put(idemKey, obligation_id);
    await txn.put(`${OBL_PREFIX}${obligation_id}`, obl);
    outcome = makeResponse(201, {
      ok: true,
      deduplicated: false,
      transport_ack_only: true,
      obligation: publicObligationView(obl, nowMs),
    });
  });
  return outcome;
}

// --------------------------------------------------------------------------- Stage 3: Fenced Lease Claim / Replay

export async function claimObligation(storage, obligationId, body, nowMs = Date.now()) {
  const provider_id = String(body?.provider_id ?? "").trim();
  const leaseTtlMs = Number.isInteger(body?.lease_ttl_ms)
    ? Math.max(MIN_LEASE_TTL_MS, Math.min(MAX_LEASE_TTL_MS, body.lease_ttl_ms))
    : DEFAULT_LEASE_TTL_MS;

  let outcome;
  await storage.transaction(async (txn) => {
    const obl = await txn.get(`${OBL_PREFIX}${obligationId}`);
    if (!obl) {
      outcome = makeResponse(404, { error: "OBLIGATION_NOT_FOUND", obligation_id: obligationId });
      return;
    }
    if (obl.expires_at_ms <= nowMs) {
      outcome = makeResponse(410, { error: "OBLIGATION_EXPIRED", obligation_id: obligationId });
      return;
    }
    const auth = await requireActiveProvider(txn, provider_id, obl.capability);
    if (!auth.ok) {
      outcome = makeResponse(auth.status, auth);
      return;
    }
    if (STAGE_INDEX[obl.stage] >= STAGE_INDEX.applied) {
      outcome = makeResponse(409, {
        error: "OBLIGATION_ALREADY_APPLIED",
        stage: obl.stage,
        obligation_id: obligationId,
      });
      return;
    }

    const wasConsumed = obl.stage === "consumed";
    if (wasConsumed && obl.lease_holder && obl.lease_expires_at_ms > nowMs) {
      outcome = makeResponse(409, {
        error: "LEASE_ACTIVE",
        lease_holder: obl.lease_holder,
        lease_epoch: obl.lease_epoch,
        lease_expires_at_ms: obl.lease_expires_at_ms,
      });
      return;
    }

    const priorHolder = obl.lease_holder;
    const isReclaim = wasConsumed;
    obl.stage = "consumed";
    obl.lease_epoch = (obl.lease_epoch ?? 0) + 1;
    obl.lease_holder = provider_id;
    obl.consumer_id = provider_id;
    obl.lease_expires_at_ms = nowMs + leaseTtlMs;
    if (isReclaim) {
      obl.replay_count = (obl.replay_count ?? 0) + 1;
      if (priorHolder && priorHolder !== provider_id) {
        obl.failover_count = (obl.failover_count ?? 0) + 1;
      }
    }
    obl.updated_at_ms = nowMs;

    await appendTransition(obl, {
      stage: "consumed",
      actor: provider_id,
      ts_ms: nowMs,
      lease_epoch: obl.lease_epoch,
      detail: {
        reclaimed: isReclaim,
        prior_holder: priorHolder,
        invocation_id: obl.invocation_id,
        lease_expires_at_ms: obl.lease_expires_at_ms,
        transport_class: auth.provider.transport_class,
      },
    });
    await txn.put(`${OBL_PREFIX}${obligationId}`, obl);
    outcome = makeResponse(200, {
      ok: true,
      reclaimed: isReclaim,
      lease_epoch: obl.lease_epoch,
      invocation_id: obl.invocation_id,
      lease_expires_at_ms: obl.lease_expires_at_ms,
      obligation: publicObligationView(obl, nowMs),
    });
  });
  return outcome;
}

// --------------------------------------------------------------------------- Stage 4: Fenced Apply

export async function applyObligation(storage, obligationId, body, nowMs = Date.now()) {
  const provider_id = String(body?.provider_id ?? "").trim();
  const lease_epoch = body?.lease_epoch;
  const apply_idempotency_key = String(body?.transition_idempotency_key ?? "").trim();
  const artifact_sha256 = String(body?.artifact_sha256 ?? "").trim().toLowerCase();
  const effect_receipt = body?.effect_receipt ?? null;
  const cost_micro = Number.isInteger(body?.cost_micro) && body.cost_micro >= 0 ? body.cost_micro : 0;

  if (!apply_idempotency_key) {
    return makeResponse(422, { error: "TRANSITION_IDEMPOTENCY_KEY_REQUIRED" });
  }
  if (!SHA256_RE.test(artifact_sha256)) {
    return makeResponse(422, { error: "VALID_ARTIFACT_SHA256_REQUIRED" });
  }
  if (!effect_receipt || typeof effect_receipt !== "object") {
    return makeResponse(422, { error: "EFFECT_RECEIPT_REQUIRED" });
  }
  if (!Number.isInteger(lease_epoch) || lease_epoch < 1) {
    return makeResponse(422, { error: "VALID_LEASE_EPOCH_REQUIRED" });
  }

  let outcome;
  await storage.transaction(async (txn) => {
    const obl = await txn.get(`${OBL_PREFIX}${obligationId}`);
    if (!obl) {
      outcome = makeResponse(404, { error: "OBLIGATION_NOT_FOUND", obligation_id: obligationId });
      return;
    }
    const auth = await requireActiveProvider(txn, provider_id, obl.capability);
    if (!auth.ok) {
      outcome = makeResponse(auth.status, auth);
      return;
    }

    // Idempotent duplicate apply check BEFORE stage/epoch rejection when exact key matches
    if (obl.apply_idempotency_key && obl.apply_idempotency_key === apply_idempotency_key) {
      if (obl.applied_artifact_sha256 !== artifact_sha256) {
        outcome = makeResponse(409, {
          error: "APPLY_IDEMPOTENCY_CONFLICT",
          existing_artifact_sha256: obl.applied_artifact_sha256,
          incoming_artifact_sha256: artifact_sha256,
        });
        return;
      }
      obl.duplicate_suppressions = (obl.duplicate_suppressions ?? 0) + 1;
      obl.updated_at_ms = nowMs;
      await txn.put(`${OBL_PREFIX}${obligationId}`, obl);
      outcome = makeResponse(200, {
        ok: true,
        deduplicated: true,
        apply_count: obl.apply_count,
        obligation: publicObligationView(obl, nowMs),
      });
      return;
    }

    if (obl.stage !== "consumed") {
      outcome = makeResponse(409, {
        error: "INVALID_STAGE_FOR_APPLY",
        current_stage: obl.stage,
        required_stage: "consumed",
      });
      return;
    }
    if (obl.lease_epoch !== lease_epoch || obl.lease_holder !== provider_id) {
      outcome = makeResponse(409, {
        error: "STALE_LEASE_EPOCH",
        expected_epoch: obl.lease_epoch,
        provided_epoch: lease_epoch,
        current_holder: obl.lease_holder,
      });
      return;
    }
    if (obl.spent_micro + cost_micro > obl.max_cost_micro) {
      outcome = makeResponse(402, {
        error: "BUDGET_EXCEEDED",
        spent_micro: obl.spent_micro,
        requested_micro: cost_micro,
        max_cost_micro: obl.max_cost_micro,
      });
      return;
    }

    obl.stage = "applied";
    obl.consumer_id = provider_id;
    obl.applied_artifact_sha256 = artifact_sha256;
    obl.effect_receipt = effect_receipt;
    obl.apply_idempotency_key = apply_idempotency_key;
    obl.apply_count = (obl.apply_count ?? 0) + 1;
    obl.spent_micro += cost_micro;
    if (typeof body?.dissent_note === "string" && body.dissent_note.trim()) {
      obl.dissent = [...(obl.dissent ?? []), { actor: provider_id, note: body.dissent_note.trim().slice(0, 300), ts_ms: nowMs }];
    }
    obl.updated_at_ms = nowMs;

    await appendTransition(obl, {
      stage: "applied",
      actor: provider_id,
      ts_ms: nowMs,
      lease_epoch: obl.lease_epoch,
      detail: {
        artifact_sha256,
        apply_idempotency_key,
        cost_micro,
        invocation_id: obl.invocation_id,
      },
    });
    await txn.put(`${OBL_PREFIX}${obligationId}`, obl);
    outcome = makeResponse(200, {
      ok: true,
      deduplicated: false,
      apply_count: obl.apply_count,
      obligation: publicObligationView(obl, nowMs),
    });
  });
  return outcome;
}

// --------------------------------------------------------------------------- Stage 5: Independent Verification

export async function verifyObligation(storage, obligationId, body, nowMs = Date.now()) {
  const verifier_id = String(body?.verifier_id ?? "").trim();
  const verified_artifact_sha256 = String(body?.verified_artifact_sha256 ?? "").trim().toLowerCase();
  const verify_idempotency_key = String(body?.verify_idempotency_key ?? `verify:${obligationId}:${verifier_id}`).trim();
  const founder_interventions = Number.isInteger(body?.founder_interventions) && body.founder_interventions >= 0
    ? body.founder_interventions
    : 0;

  if (!SHA256_RE.test(verified_artifact_sha256)) {
    return makeResponse(422, { error: "VALID_VERIFIED_ARTIFACT_SHA256_REQUIRED" });
  }

  let outcome;
  await storage.transaction(async (txn) => {
    const obl = await txn.get(`${OBL_PREFIX}${obligationId}`);
    if (!obl) {
      outcome = makeResponse(404, { error: "OBLIGATION_NOT_FOUND", obligation_id: obligationId });
      return;
    }
    const auth = await requireActiveProvider(txn, verifier_id);
    if (!auth.ok) {
      outcome = makeResponse(auth.status, auth);
      return;
    }

    // HARD LAW: zero self-certification. Verifier must be distinct from producer AND consumer.
    if (verifier_id === obl.producer_id || verifier_id === obl.consumer_id) {
      outcome = makeResponse(403, {
        error: "SELF_CERTIFICATION_FORBIDDEN",
        verifier_id,
        producer_id: obl.producer_id,
        consumer_id: obl.consumer_id,
      });
      return;
    }

    if (obl.stage === "independently_verified" && obl.verify_idempotency_key === verify_idempotency_key) {
      if (obl.verified_artifact_sha256 !== verified_artifact_sha256) {
        outcome = makeResponse(409, { error: "VERIFY_IDEMPOTENCY_CONFLICT" });
        return;
      }
      obl.duplicate_suppressions = (obl.duplicate_suppressions ?? 0) + 1;
      await txn.put(`${OBL_PREFIX}${obligationId}`, obl);
      outcome = makeResponse(200, {
        ok: true,
        deduplicated: true,
        obligation: publicObligationView(obl, nowMs),
      });
      return;
    }

    if (obl.stage !== "applied") {
      outcome = makeResponse(409, {
        error: "INVALID_STAGE_FOR_VERIFY",
        current_stage: obl.stage,
        required_stage: "applied",
      });
      return;
    }

    if (verified_artifact_sha256 !== obl.applied_artifact_sha256) {
      outcome = makeResponse(422, {
        error: "ARTIFACT_DIGEST_MISMATCH",
        applied_artifact_sha256: obl.applied_artifact_sha256,
        verified_artifact_sha256,
      });
      return;
    }

    const chainCheck = await verifyTransitionChain(obl.stage_chain);
    if (!chainCheck.valid) {
      obl.chain_valid = false;
      await txn.put(`${OBL_PREFIX}${obligationId}`, obl);
      outcome = makeResponse(409, { error: "STAGE_CHAIN_CORRUPT", reason: chainCheck.reason });
      return;
    }

    obl.stage = "independently_verified";
    obl.verifier_id = verifier_id;
    obl.verified_artifact_sha256 = verified_artifact_sha256;
    obl.verify_idempotency_key = verify_idempotency_key;
    obl.founder_interventions = founder_interventions;
    obl.chain_valid = true;
    obl.updated_at_ms = nowMs;

    await appendTransition(obl, {
      stage: "independently_verified",
      actor: verifier_id,
      ts_ms: nowMs,
      lease_epoch: obl.lease_epoch,
      detail: {
        verified_artifact_sha256,
        founder_interventions,
        verifier_transport: auth.provider.transport_class,
        verification_notes: String(body?.verification_notes ?? "").slice(0, 240),
      },
    });
    await txn.put(`${OBL_PREFIX}${obligationId}`, obl);
    outcome = makeResponse(200, {
      ok: true,
      deduplicated: false,
      operational_yield_verified: true,
      obligation: publicObligationView(obl, nowMs),
    });
  });
  return outcome;
}

// --------------------------------------------------------------------------- Certification Ledger

export async function recordCertification(storage, body, nowMs = Date.now()) {
  const run_id = String(body?.run_id ?? `cert-${nowMs}`).trim().slice(0, 96);
  const tests = body?.tests && typeof body.tests === "object" ? body.tests : null;
  if (!tests) return makeResponse(422, { error: "TESTS_MAP_REQUIRED" });

  const evaluated = {};
  let passedCount = 0;
  for (const key of COMPULSORY_CERT_TESTS) {
    const t = tests[key];
    const ok = Boolean(t && t.passed === true && typeof t.receipt_sha256 === "string" && SHA256_RE.test(t.receipt_sha256));
    if (ok) passedCount += 1;
    evaluated[key] = {
      passed: ok,
      receipt_sha256: ok ? t.receipt_sha256 : null,
      detail: String(t?.detail ?? (ok ? "verified" : "missing or failed")).slice(0, 240),
    };
  }
  const founder_interventions = Number.isInteger(body?.founder_interventions) ? body.founder_interventions : 1;
  const target_url = String(body?.target_url ?? "").trim();
  const transport_mode = String(body?.transport_mode ?? "unknown").trim();
  const providers_tested = Array.isArray(body?.providers_tested) ? body.providers_tested.map(String) : [];
  // This endpoint accepts a single ingestion principal and caller-declared test
  // flags. Hash-shaped strings and distinct actor labels are not independent
  // authenticated witnesses. Preserve diagnostic evidence, never mint authority.
  const synthetic_passed = passedCount === COMPULSORY_CERT_TESTS.length && founder_interventions === 0;
  const certified = false;

  const receipt_sha256 = await sha256Hex(
    canonicalJson({ run_id, evaluated, founder_interventions, target_url, transport_mode, providers_tested }),
  );

  const record = {
    schema: "delivery-certification-receipt.v1",
    run_id,
    recorded_at_ms: nowMs,
    target_url,
    transport_mode,
    providers_tested,
    founder_interventions,
    passed_count: passedCount,
    total_count: COMPULSORY_CERT_TESTS.length,
    synthetic_passed,
    evidence_scope: "single-principal-transport-diagnostic",
    certified,
    verdict: "UNCERTIFIED",
    tests: evaluated,
    receipt_sha256,
  };

  await storage.transaction(async (txn) => {
    const padTs = String(nowMs).padStart(15, "0");
    await txn.put(`${CERT_PREFIX}${padTs}:${run_id}`, record);
    const all = await txn.list({ prefix: CERT_PREFIX });
    const keys = [...all.keys()];
    if (keys.length > MAX_CERT_HISTORY && typeof txn.delete === "function") {
      for (const oldKey of keys.slice(0, keys.length - MAX_CERT_HISTORY)) {
        await txn.delete(oldKey);
      }
    }
  });
  return makeResponse(201, { ok: true, certification: record });
}

// --------------------------------------------------------------------------- Read / Summary Views

export async function listProviders(storage) {
  const all = await storage.list({ prefix: PROV_PREFIX });
  const providers = [...all.values()].sort((a, b) => a.provider_id.localeCompare(b.provider_id));
  return {
    total: providers.length,
    active: providers.filter((p) => p.status === "ACTIVE").length,
    revoked: providers.filter((p) => p.status === "REVOKED").length,
    providers,
  };
}

export async function listObligations(storage, query = {}, nowMs = Date.now()) {
  const all = await storage.list({ prefix: OBL_PREFIX });
  let items = [...all.values()].map((o) => publicObligationView(o, nowMs));
  if (query.stage) {
    const allowed = new Set(String(query.stage).split(",").map((s) => s.trim()).filter(Boolean));
    items = items.filter((o) => allowed.has(o.stage));
  }
  if (query.mission_id) {
    items = items.filter((o) => o.mission_id === query.mission_id);
  }
  if (query.capability) {
    items = items.filter((o) => o.capability === query.capability);
  }
  if (query.reclaimable === "1" || query.reclaimable === "true") {
    items = items.filter((o) => o.reclaimable);
  }
  items.sort((a, b) => b.updated_at_ms - a.updated_at_ms);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  return { total: items.length, obligations: items.slice(0, limit) };
}

export async function getObligation(storage, obligationId, nowMs = Date.now()) {
  const obl = await storage.get(`${OBL_PREFIX}${obligationId}`);
  if (!obl) return makeResponse(404, { error: "OBLIGATION_NOT_FOUND", obligation_id: obligationId });
  const check = await verifyTransitionChain(obl.stage_chain);
  return makeResponse(200, {
    ok: true,
    chain_verification: check,
    obligation: { ...publicObligationView(obl, nowMs), chain_valid: check.valid },
  });
}

export async function getDeliverySummary(storage, nowMs = Date.now()) {
  const [provView, oblMap, certMap] = await Promise.all([
    listProviders(storage),
    storage.list({ prefix: OBL_PREFIX }),
    storage.list({ prefix: CERT_PREFIX }),
  ]);
  const obls = [...oblMap.values()];
  const stageCounts = Object.fromEntries(DELIVERY_STAGES.map((s) => [s, 0]));
  let verifiedYield = 0;
  let transportOnly = 0;
  let totalFailovers = 0;
  let totalReplays = 0;
  let totalDuplicateSuppressions = 0;

  for (const o of obls) {
    if (o.stage in stageCounts) stageCounts[o.stage] += 1;
    if (o.stage === "independently_verified" && o.chain_valid !== false) verifiedYield += 1;
    if (o.stage === "durably_received") transportOnly += 1;
    totalFailovers += o.failover_count ?? 0;
    totalReplays += o.replay_count ?? 0;
    totalDuplicateSuppressions += o.duplicate_suppressions ?? 0;
  }

  const certs = [...certMap.values()].sort((a, b) => b.recorded_at_ms - a.recorded_at_ms);
  const latestCert = certs[0] ?? null;
  const certFresh = latestCert ? latestCert.recorded_at_ms <= nowMs && nowMs - latestCert.recorded_at_ms <= 3_600_000 : false;
  // Historical receipts used the same self-reported, single-principal contract.
  // A fresh legacy green flag cannot serve as independent operational proof.
  const certified = false;

  return {
    schema: DELIVERY_SCHEMA,
    as_of: new Date(nowMs).toISOString(),
    verdict: certified ? "CERTIFIED" : "UNCERTIFIED",
    certified,
    cert_fresh: certFresh,
    latest_certification: latestCert,
    certifications_count: certs.length,
    stages: DELIVERY_STAGES,
    stage_counts: stageCounts,
    obligations_total: obls.length,
    transport_ack_only_count: transportOnly,
    operational_yield_verified_count: verifiedYield,
    total_failovers: totalFailovers,
    total_replays: totalReplays,
    total_duplicate_suppressions: totalDuplicateSuppressions,
    providers: provView,
    recent_obligations: obls
      .map((o) => publicObligationView(o, nowMs))
      .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
      .slice(0, 25),
  };
}
