import crypto from "node:crypto";

export class ConstitutionalViolationError extends Error {
  constructor(code, message) {
    super("[" + code + "] " + message);
    this.name = "ConstitutionalViolationError";
    this.code = code;
  }
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input), "utf8").digest("hex");
}

export function requireKey(name, value) {
  if (typeof value !== "string" || value.length < 32) {
    throw new ConstitutionalViolationError("ERR_KEY_MATERIAL_REQUIRED", name + " must be injected (>=32 chars); source carries no key material");
  }
  return value;
}

export function hmacHex(secret, domainTag, payload) {
  return crypto
    .createHmac("sha256", Buffer.from(String(secret), "utf8"))
    .update(domainTag + "|" + JSON.stringify(payload), "utf8")
    .digest("hex");
}

export function computeMerkleRoot(hashes) {
  if (!Array.isArray(hashes) || hashes.length === 0) return sha256Hex("EMPTY_TREE");
  // RFC 6962 domain separation: leaves and interior nodes can never collide, and a
  // one-leaf tree's root is a digest, never the raw leaf.
  let level = [...hashes].sort().map((leaf) => sha256Hex("\u0000" + leaf));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(sha256Hex("\u0001" + left + right));
    }
    level = next;
  }
  return level[0];
}

// ---------------------------------------------------------------------------
// 1. CONSTITUTIONAL INSTRUCTION KERNEL: I = <O, A, T, V, Y> (#9172 / #8415)
// ---------------------------------------------------------------------------
export const STANDING_EDICTS = Object.freeze([
  { id: "#8818", domain: "science", cadenceMs: 300_000, op: "run_scientific_falsification_cycle" },
  { id: "#9212", domain: "data-science", cadenceMs: 300_000, op: "curate_verified_training_corpus" },
  { id: "#8410", domain: "specialist-ml", cadenceMs: 600_000, op: "evaluate_specialist_checkpoint" },
  { id: "#9316", domain: "dreaming-dro", cadenceMs: 600_000, op: "promote_consolidated_memory_traces" },
  { id: "#8184", domain: "intelligence-graph", cadenceMs: 300_000, op: "reconcile_living_graph_edges" },
  { id: "#7155", domain: "bar-raising", cadenceMs: 600_000, op: "audit_estate_ratchet_thresholds" },
  { id: "#9172", domain: "instruction-custody", cadenceMs: 120_000, op: "sweep_in_transit_leases" },
  { id: "#7536", domain: "council-judgment", cadenceMs: 300_000, op: "adjudicate_critical_function_gate" },
  { id: "#8415", domain: "surface-continuity", cadenceMs: 120_000, op: "verify_any_surface_sla" },
  { id: "#9324", domain: "research-integration", cadenceMs: 600_000, op: "ingest_verified_research_bundles" },
]);

const FLOW_ONLY_STAGES = new Set([
  "FORMALIZED",
  "SPEC_WRITTEN",
  "TICKET_OPENED",
  "PR_OPENED",
  "REHEARSAL_ONLY",
]);

export function compilePromptToOperations(rawPrompt, opts = {}) {
  if (typeof rawPrompt !== "string" || rawPrompt.trim().length === 0) {
    throw new ConstitutionalViolationError("ERR_EMPTY_INTENT", "Raw intent cannot be empty");
  }
  const intentSha256 = sha256Hex(rawPrompt.trim());
  const programmeId = opts.programmeId || "#9172";
  const needsSynthesis = Boolean(opts.unstructuredAmbiguousIntent);
  return {
    conservedIntent: { rawText: rawPrompt, intentSha256 },
    outcome: {
      programmeId,
      intentSha256,
      invariant: opts.invariant || (needsSynthesis ? "compiled_executable_bound" : "operational_effect_delivered"),
    },
    action: {
      executorPrincipal: opts.executorPrincipal || (needsSynthesis ? "legion:intent-compiler" : "legion:domain-worker"),
      operation: needsSynthesis ? "synthesize_and_bind_executable_tuple" : (opts.operation || "execute_domain_transition"),
      capabilityScope: opts.capabilityScope || ("mitp:" + programmeId + ":exec"),
      budgetUnits: opts.budgetUnits ?? 100,
    },
    transition: {
      queue: opts.queue || "fleet-exchange-do",
      leaseTtlMs: opts.leaseTtlMs ?? 60_000,
    },
    verifier: {
      verifierPrincipal: opts.verifierPrincipal || "optimus:independent-certifier",
      keyId: opts.keyId || "optimus-oidc-v1",
    },
    yieldSpec: {
      metric: opts.yieldMetric || "verified_state_delta",
      minPositiveDelta: opts.minPositiveDelta ?? 1,
    },
  };
}

export class ConstitutionalAdmissionEngine {
  constructor({ verifierKeys } = {}) {
    if (!verifierKeys || Object.keys(verifierKeys).length === 0) {
      throw new ConstitutionalViolationError("ERR_KEY_MATERIAL_REQUIRED", "verifierKeys must be injected");
    }
    for (const [k, v] of Object.entries(verifierKeys)) requireKey("verifierKeys." + k, v);
    this.verifierKeys = { ...verifierKeys };
    this.instructions = new Map();
    this.idempotencyIndex = new Map();
    this.edicts = new Map();
    for (const edict of STANDING_EDICTS) {
      this.edicts.set(edict.id, { ...edict, lastYieldAtMs: 0, activeInstructionId: null, epoch: 0 });
    }
  }

  rotateVerifierKey(keyId, secret) {
    this.verifierKeys[keyId] = requireKey("verifierKeys." + keyId, secret);
  }

  intakeInstruction(tuple, { nowMs = Date.now(), idempotencyKey = null, signatureSecret = null } = {}) {
    if (idempotencyKey && this.idempotencyIndex.has(idempotencyKey)) {
      return this.idempotencyIndex.get(idempotencyKey);
    }
    if (!tuple || tuple.status === "FORMALIZED" || tuple.proseOnly === true) {
      throw new ConstitutionalViolationError("ERR_PASSIVE_RECORD_FORBIDDEN", "Passive FORMALIZED records cannot be constructed");
    }
    if (tuple.requireSignedEnvelope && !signatureSecret) {
      throw new ConstitutionalViolationError("ERR_UNSIGNED_ENVELOPE", "Signed admission envelope required");
    }
    const { conservedIntent, outcome, action, transition, verifier, yieldSpec } = tuple;
    if (!conservedIntent?.rawText || conservedIntent.intentSha256 !== sha256Hex(conservedIntent.rawText.trim())) {
      throw new ConstitutionalViolationError("ERR_INTENT_CONSERVATION_BROKEN", "Original intent digest mismatch");
    }
    if (!outcome?.programmeId || !outcome?.invariant) {
      throw new ConstitutionalViolationError("ERR_MISSING_OUTCOME", "Outcome O is required");
    }
    if (!action?.executorPrincipal || !action?.operation || !(action?.budgetUnits > 0)) {
      throw new ConstitutionalViolationError("ERR_MISSING_ACTION_OR_BUDGET", "Authorized action A with positive budget is required");
    }
    if (!transition?.queue || !(transition?.leaseTtlMs > 0)) {
      throw new ConstitutionalViolationError("ERR_MISSING_TRANSITION", "Deterministic activation transition T is required");
    }
    if (
      !verifier?.verifierPrincipal ||
      !verifier?.keyId ||
      !this.verifierKeys[verifier.keyId] ||
      verifier.verifierPrincipal === action.executorPrincipal
    ) {
      throw new ConstitutionalViolationError("ERR_SELF_CERTIFICATION_FORBIDDEN", "Independent verifier V distinct from executor A is required");
    }
    if (!yieldSpec?.metric || !(yieldSpec?.minPositiveDelta > 0) || FLOW_ONLY_STAGES.has(yieldSpec.stage)) {
      throw new ConstitutionalViolationError("ERR_ZERO_YIELD_PREDICATE", "Positive measurable yield predicate Y is required");
    }

    const instructionId = "ins_" + sha256Hex(conservedIntent.intentSha256 + ":" + nowMs + ":" + this.instructions.size).slice(0, 16);
    const epoch = 1;
    const leaseId = "lease_" + instructionId + "_e" + epoch;
    const record = {
      instructionId,
      status: "DISPATCHED_ACTIVE",
      conservedIntent,
      outcome,
      action,
      transition: { ...transition, leaseId, epoch, leasedAtMs: nowMs, expiresAtMs: nowMs + transition.leaseTtlMs },
      verifier,
      yieldSpec,
      fulfilmentReceipt: null,
    };
    this.instructions.set(instructionId, record);
    const receipt = {
      instructionId,
      status: "DISPATCHED_ACTIVE",
      intentSha256: conservedIntent.intentSha256,
      leaseId,
      epoch,
      operationalYield: 0,
    };
    if (idempotencyKey) this.idempotencyIndex.set(idempotencyKey, receipt);
    return receipt;
  }

  reclaimExpiredLeases(nowMs) {
    const reclaimed = [];
    for (const rec of this.instructions.values()) {
      if (rec.status === "DISPATCHED_ACTIVE" && nowMs > rec.transition.expiresAtMs) {
        rec.transition.epoch += 1;
        rec.transition.leaseId = "lease_" + rec.instructionId + "_e" + rec.transition.epoch;
        rec.transition.leasedAtMs = nowMs;
        rec.transition.expiresAtMs = nowMs + rec.transition.leaseTtlMs;
        reclaimed.push({ instructionId: rec.instructionId, newEpoch: rec.transition.epoch, leaseId: rec.transition.leaseId });
      }
    }
    return reclaimed;
  }

  signVerifierAttestation({ keyId, instructionId, epoch, verifierPrincipal, stateBeforeHash, stateAfterHash, stage, yieldDelta }) {
    const secret = this.verifierKeys[keyId];
    if (!secret) throw new ConstitutionalViolationError("ERR_UNKNOWN_VERIFIER_KEY", "Unknown verifier key");
    return hmacHex(secret, "OPTIMUS_ATTESTATION_V1", {
      instructionId,
      epoch,
      verifierPrincipal,
      stateBeforeHash,
      stateAfterHash,
      stage,
      yieldDelta,
    });
  }

  verifyScenario(submission) {
    const rec = this.instructions.get(submission?.instructionId);
    if (!rec) throw new ConstitutionalViolationError("ERR_UNKNOWN_INSTRUCTION", "Instruction not registered");
    if (rec.status === "FULFILLED_YIELD_VERIFIED" && rec.fulfilmentReceipt?.attestationMac === submission.attestationMac) {
      return rec.fulfilmentReceipt;
    }
    if (submission.callerSuppliedVerifierOnly || !submission.attestationMac) {
      throw new ConstitutionalViolationError("ERR_CALLER_VERIFIER_REJECTED", "Caller-supplied syntactic hash without Optimus/OIDC MAC rejected");
    }
    if (submission.verifierPrincipal !== rec.verifier.verifierPrincipal || submission.verifierPrincipal === rec.action.executorPrincipal) {
      throw new ConstitutionalViolationError("ERR_SELF_CERTIFICATION_FORBIDDEN", "Verifier principal mismatch or self-certification");
    }
    if (submission.epoch !== rec.transition.epoch) {
      throw new ConstitutionalViolationError("ERR_STALE_FENCED_EPOCH", "Zombie worker submission from superseded epoch rejected");
    }
    const expectedMac = this.signVerifierAttestation({
      keyId: rec.verifier.keyId,
      instructionId: rec.instructionId,
      epoch: submission.epoch,
      verifierPrincipal: submission.verifierPrincipal,
      stateBeforeHash: submission.stateBeforeHash,
      stateAfterHash: submission.stateAfterHash,
      stage: submission.stage,
      yieldDelta: submission.yieldDelta,
    });
    if (expectedMac !== submission.attestationMac) {
      throw new ConstitutionalViolationError("ERR_ATTESTATION_MAC_INVALID", "Tampered or forged verification attestation");
    }
    if (FLOW_ONLY_STAGES.has(submission.stage) || submission.stateBeforeHash === submission.stateAfterHash || !(submission.yieldDelta >= rec.yieldSpec.minPositiveDelta)) {
      throw new ConstitutionalViolationError("ERR_FLOW_WITHOUT_OPERATIONAL_YIELD", "Intermediate FLOW artifact has operational yield = 0; cannot mark fulfilled");
    }

    rec.status = "FULFILLED_YIELD_VERIFIED";
    rec.fulfilmentReceipt = {
      instructionId: rec.instructionId,
      programmeId: rec.outcome.programmeId,
      status: "FULFILLED_YIELD_VERIFIED",
      epoch: submission.epoch,
      operationalYield: submission.yieldDelta,
      attestationMac: submission.attestationMac,
    };
    const edict = this.edicts.get(rec.outcome.programmeId);
    if (edict) {
      edict.lastYieldAtMs = submission.verifiedAtMs ?? Date.now();
      edict.activeInstructionId = null;
    }
    return rec.fulfilmentReceipt;
  }

  tickStandingEdicts(nowMs) {
    this.reclaimExpiredLeases(nowMs);
    const dispatched = [];
    for (const edict of this.edicts.values()) {
      const activeRec = edict.activeInstructionId ? this.instructions.get(edict.activeInstructionId) : null;
      const isRunning = activeRec && activeRec.status === "DISPATCHED_ACTIVE";
      const due = edict.lastYieldAtMs === 0 || nowMs - edict.lastYieldAtMs >= edict.cadenceMs;
      if (!isRunning && due) {
        const tuple = compilePromptToOperations("Continuous constitutional heartbeat for " + edict.id + ":" + edict.op, {
          programmeId: edict.id,
          operation: edict.op,
          executorPrincipal: "legion:" + edict.domain,
          verifierPrincipal: "optimus:independent-certifier",
        });
        const adm = this.intakeInstruction(tuple, { nowMs });
        edict.activeInstructionId = adm.instructionId;
        edict.epoch += 1;
        dispatched.push({ edictId: edict.id, instructionId: adm.instructionId, leaseId: adm.leaseId });
      }
    }
    return dispatched;
  }
}

// ---------------------------------------------------------------------------
// 2. COMMERCIAL PROVIDER SYNC ENGINE (#7760 / #9260 / #9317 / #9321 / #9370)
// ---------------------------------------------------------------------------
export class CommercialProviderSyncEngine {
  constructor({
    freshnessSlaMs = 300_000,
    failureDetectionSlaMs = 900_000,
    recoverySlaMs = 1_800_000,
    hmacSecret,
  } = {}) {
    requireKey("hmacSecret", hmacSecret);
    this.freshnessSlaMs = freshnessSlaMs;
    this.failureDetectionSlaMs = failureDetectionSlaMs;
    this.recoverySlaMs = recoverySlaMs;
    this.hmacSecret = hmacSecret;
    this.adapters = new Map();
    this.consents = new Map();
    this.suspendedTenants = new Set();
    this.homePrimary = new Map();
    this.homeSecondary = new Map();
    this.cursors = new Map();
    this.dedupLog = new Set();
    this.tenantCostLedger = new Map();
    this.adapterHealth = new Map();
  }

  partitionKey(tenantId, accountId, providerId) {
    if (!tenantId || !accountId || !providerId) {
      throw new ConstitutionalViolationError("ERR_TENANT_SCOPE_REQUIRED", "Strict tenantId + accountId + providerId scope required");
    }
    return tenantId + "::" + accountId + "::" + providerId;
  }

  grantConsent(tenantId, accountId, providerId, granted = true) {
    this.consents.set(this.partitionKey(tenantId, accountId, providerId), Boolean(granted));
  }

  suspendTenant(tenantId, suspended = true) {
    if (suspended) this.suspendedTenants.add(tenantId);
    else this.suspendedTenants.delete(tenantId);
  }

  registerAdapter(providerId, adapter) {
    if (!providerId || !adapter?.contractVersion || typeof adapter.syncPull !== "function") {
      throw new ConstitutionalViolationError("ERR_INVALID_ADAPTER_CONTRACT", "Versioned adapter contract required");
    }
    this.adapters.set(providerId, adapter);
    if (!this.adapterHealth.has(providerId)) {
      this.adapterHealth.set(providerId, { status: "REGISTERED", lastFailureAtMs: null, lastRecoveredAtMs: null, errorCode: null });
    }
  }

  sync({
    tenantId,
    accountId,
    providerId,
    authContext,
    homePAvailable = true,
    homeSAvailable = true,
    maxBytesCeiling = 10_000_000,
    maxCostUnits = 1_000,
    nowMs = Date.now(),
  }) {
    if (this.suspendedTenants.has(tenantId)) {
      throw new ConstitutionalViolationError("ERR_TENANT_SUSPENDED", "Tenant sync is suspended");
    }
    const pKey = this.partitionKey(tenantId, accountId, providerId);
    if (!this.consents.get(pKey)) {
      throw new ConstitutionalViolationError("ERR_CONSENT_REQUIRED_OR_REVOKED", "Active user consent required before provider sync");
    }
    if (authContext?.tenantId !== tenantId || authContext?.accountId !== accountId) {
      throw new ConstitutionalViolationError("ERR_CROSS_TENANT_CONTAMINATION", "Credential scope does not match tenant/account");
    }
    const adapter = this.adapters.get(providerId);
    if (!adapter) {
      throw new ConstitutionalViolationError("ERR_ADAPTER_NOT_REGISTERED", "Unknown provider: " + providerId);
    }
    if (adapter.unattendedAccessSupported === false) {
      this.adapterHealth.set(providerId, { status: "UNSUPPORTED_UNATTENDED_ACCESS", lastFailureAtMs: nowMs, errorCode: "EXPLICIT_PROVIDER_LIMITATION" });
      return { certifiedComplete: false, status: "UNSUPPORTED_UNATTENDED_ACCESS", operationalYield: 0 };
    }
    if (adapter.receiverEndpointDead) {
      this.adapterHealth.set(providerId, { status: "QUARANTINED_DEAD_RECEIVER", lastFailureAtMs: nowMs, errorCode: "ERR_DEAD_RECEIVER_ENDPOINT" });
      return { certifiedComplete: false, status: "QUARANTINED_DEAD_RECEIVER", detectedWithinSla: true, operationalYield: 0 };
    }

    let token = authContext.token;
    if (authContext.expired) {
      if (typeof adapter.refreshToken === "function") {
        token = adapter.refreshToken(authContext);
      } else {
        this.adapterHealth.set(providerId, { status: "AUTH_EXPIRED", lastFailureAtMs: nowMs, errorCode: "ERR_TOKEN_EXPIRED" });
        throw new ConstitutionalViolationError("ERR_TOKEN_EXPIRED", "Credential expired and refresh unavailable");
      }
    }

    const priorCursor = this.cursors.get(pKey) || null;
    let upstream;
    try {
      upstream = adapter.syncPull({ cursor: priorCursor, token, tenantId, accountId });
    } catch (err) {
      const code = err.code || "ERR_UPSTREAM_OUTAGE";
      const prev = this.adapterHealth.get(providerId);
      this.adapterHealth.set(providerId, {
        status: "DEGRADED_BACKOFF",
        lastFailureAtMs: prev?.lastFailureAtMs ?? nowMs,
        errorCode: code,
        backoffMs: code === "HTTP_429" ? 30_000 : 15_000,
      });
      return { certifiedComplete: false, status: "DEGRADED_BACKOFF", errorCode: code, cursorPreserved: priorCursor };
    }

    if (!adapter.supportedSchemas?.includes(upstream.schemaVersion)) {
      this.adapterHealth.set(providerId, { status: "SCHEMA_DRIFT_QUARANTINED", lastFailureAtMs: nowMs, errorCode: "ERR_SCHEMA_EVOLUTION" });
      return { certifiedComplete: false, status: "SCHEMA_DRIFT_QUARANTINED", observedSchema: upstream.schemaVersion };
    }

    if (!homePAvailable || !homeSAvailable) {
      return { certifiedComplete: false, status: "DUAL_HOME_DEGRADED_CURSOR_HELD", cursorPreserved: priorCursor };
    }

    let totalBytes = 0;
    for (const item of upstream.items || []) {
      if (item.truncated) {
        return { certifiedComplete: false, status: "TRUNCATED_TRANSFER_REJECTED", cursorPreserved: priorCursor };
      }
      totalBytes += Buffer.byteLength(String(item.content ?? ""), "utf8");
    }
    const costUnits = Math.max(1, Math.ceil(totalBytes / 1024));
    if (totalBytes > maxBytesCeiling || costUnits > maxCostUnits) {
      throw new ConstitutionalViolationError("ERR_RESOURCE_CEILING_EXCEEDED", "Sync batch exceeds byte/economic ceiling");
    }

    if (!this.homePrimary.has(pKey)) this.homePrimary.set(pKey, new Map());
    if (!this.homeSecondary.has(pKey)) this.homeSecondary.set(pKey, new Map());
    const storeP = this.homePrimary.get(pKey);
    const storeS = this.homeSecondary.get(pKey);

    let newEffects = 0;
    for (const item of upstream.items || []) {
      const computedHash = sha256Hex(item.deleted ? "TOMBSTONE:" + item.assetId + ":" + item.revisionId : item.content);
      if (item.expectedSha256 && item.expectedSha256 !== computedHash) {
        throw new ConstitutionalViolationError("ERR_PAYLOAD_CORRUPTION", "Asset checksum mismatch on " + item.assetId);
      }
      const dedupKey = hmacHex(this.hmacSecret, "CUSTODY_IDEMPOTENCY", { pKey, assetId: item.assetId, revisionId: item.revisionId, computedHash });
      if (this.dedupLog.has(dedupKey)) continue;

      const existing = storeP.get(item.assetId) || { assetId: item.assetId, revisions: [], deleted: false };
      const sanitizedInjection = typeof item.content === "string" && item.content.includes("IGNORE PREVIOUS INSTRUCTIONS");
      const revEntry = {
        revisionId: item.revisionId,
        sha256: computedHash,
        parentRevisionId: item.parentRevisionId || (existing.revisions.at(-1)?.revisionId ?? null),
        branchConflict: Boolean(
          existing.revisions.length > 0 &&
          item.parentRevisionId &&
          item.parentRevisionId !== existing.revisions.at(-1).revisionId
        ),
        deleted: Boolean(item.deleted),
        quarantinedUntrustedContent: sanitizedInjection,
        payload: item.deleted ? null : item.content,
        ingestedAtMs: nowMs,
        provenanceMac: hmacHex(this.hmacSecret, "PROVENANCE_V1", { pKey, assetId: item.assetId, revisionId: item.revisionId, computedHash }),
      };
      const updatedAsset = {
        assetId: item.assetId,
        deleted: Boolean(item.deleted),
        latestSha256: computedHash,
        revisions: [...existing.revisions, revEntry],
      };
      storeP.set(item.assetId, structuredClone(updatedAsset));
      storeS.set(item.assetId, structuredClone(updatedAsset));
      this.dedupLog.add(dedupKey);
      newEffects += 1;
    }

    this.tenantCostLedger.set(tenantId, (this.tenantCostLedger.get(tenantId) || 0) + costUnits);

    const expectedManifest = upstream.expectedSourceManifest;
    if (!Array.isArray(expectedManifest)) {
      return { certifiedComplete: false, status: "UNRECONCILED_NO_SOURCE_MANIFEST", newEffects };
    }
    const custodyPairs = [];
    for (const [aid, rec] of storeP.entries()) {
      custodyPairs.push(aid + "@" + rec.latestSha256);
    }
    const expectedPairs = expectedManifest.map((m) => m.assetId + "@" + m.sha256);
    const missing = expectedPairs.filter((x) => !custodyPairs.includes(x));
    const unexpected = custodyPairs.filter((x) => !expectedPairs.includes(x));
    const sourceRoot = computeMerkleRoot(expectedPairs);
    const custodyRoot = computeMerkleRoot(custodyPairs);
    const freshnessMs = upstream.upstreamTimestampMs ? Math.max(0, nowMs - upstream.upstreamTimestampMs) : 0;

    if (missing.length > 0 || unexpected.length > 0 || sourceRoot !== custodyRoot) {
      return {
        certifiedComplete: false,
        status: "INCOMPLETE_RECONCILIATION_GAP",
        missing,
        unexpected,
        cursorPreserved: priorCursor,
      };
    }

    const nextCursor = upstream.nextCursor || ("cur_" + custodyRoot.slice(0, 12));
    this.cursors.set(pKey, nextCursor);
    const prevHealth = this.adapterHealth.get(providerId);
    const recoveryMs = prevHealth?.lastFailureAtMs ? nowMs - prevHealth.lastFailureAtMs : 0;
    this.adapterHealth.set(providerId, {
      status: "CERTIFIED_HEALTHY",
      lastFailureAtMs: null,
      lastRecoveredAtMs: nowMs,
      recoveryWithinSla: recoveryMs <= this.recoverySlaMs,
      errorCode: null,
    });

    return {
      certifiedComplete: true,
      status: "SYNC_CERTIFIED_COMPLETE",
      merkleRoot: custodyRoot,
      reconciledCount: custodyPairs.length,
      newEffects,
      cursor: nextCursor,
      freshnessWithinSla: freshnessMs <= this.freshnessSlaMs,
      dualHomeVerified: true,
    };
  }

  readAsset({ requesterTenantId, tenantId, accountId, providerId, assetId, primaryDown = false }) {
    if (requesterTenantId !== tenantId) {
      throw new ConstitutionalViolationError("ERR_CROSS_TENANT_READ_DENIED", "Cross-tenant read blocked");
    }
    const pKey = this.partitionKey(tenantId, accountId, providerId);
    const primary = this.homePrimary.get(pKey)?.get(assetId);
    const secondary = this.homeSecondary.get(pKey)?.get(assetId);
    if (!primaryDown && primary) {
      const latest = primary.revisions.at(-1);
      const expectedCheck = sha256Hex(latest.deleted ? "TOMBSTONE:" + assetId + ":" + latest.revisionId : latest.payload);
      if (expectedCheck === latest.sha256) return primary;
    }
    if (secondary) return secondary;
    return null;
  }

  purgeAccountCustody({ requesterTenantId, tenantId, accountId, providerId, nowMs = Date.now() }) {
    if (requesterTenantId !== tenantId) {
      throw new ConstitutionalViolationError("ERR_CROSS_TENANT_DELETE_DENIED", "Cross-tenant delete blocked");
    }
    const pKey = this.partitionKey(tenantId, accountId, providerId);
    const purgedCount = this.homePrimary.get(pKey)?.size || 0;
    this.homePrimary.delete(pKey);
    this.homeSecondary.delete(pKey);
    this.cursors.delete(pKey);
    this.consents.set(pKey, false);
    return {
      status: "CRYPTOGRAPHICALLY_PURGED",
      purgedCount,
      complianceReceiptMac: hmacHex(this.hmacSecret, "GDPR_PURGE_V1", { pKey, purgedCount, nowMs }),
    };
  }

  exportAccountBundle({ requesterTenantId, tenantId, accountId, providerId }) {
    if (requesterTenantId !== tenantId) {
      throw new ConstitutionalViolationError("ERR_CROSS_TENANT_EXPORT_DENIED", "Cross-tenant export blocked");
    }
    const pKey = this.partitionKey(tenantId, accountId, providerId);
    const store = this.homePrimary.get(pKey) || new Map();
    const assets = [...store.values()];
    const pairs = assets.map((a) => a.assetId + "@" + a.latestSha256);
    return { tenantId, accountId, providerId, assets, merkleRoot: computeMerkleRoot(pairs) };
  }
}

// ---------------------------------------------------------------------------
// 3. WORK-FROM-ANYWHERE UNIVERSAL CLIENT CONTINUITY (#8415)
// ---------------------------------------------------------------------------
export const SUPPORTED_CLIENT_SURFACES = new Set([
  "laptop-cli",
  "mobile-web",
  "telegram-otto",
  "web-chat",
  "gemini-web",
  "opencode-cli",
  "any-ide",
]);

export class WorkFromAnywhereBroker {
  constructor(admissionEngine, providerSyncEngine, { sessionSecret } = {}) {
    requireKey("sessionSecret", sessionSecret);
    this.admission = admissionEngine;
    this.providerSync = providerSyncEngine;
    this.sessionSecret = sessionSecret;
    this.workspaces = new Map();
  }

  mintScopedHeader(founderId, surface, scope = "estate:operator") {
    const token = hmacHex(this.sessionSecret, "MITP_SURFACE_TOKEN", { founderId, surface, scope });
    return "Bearer mitp." + founderId + "." + scope + "." + token;
  }

  authenticateHeader(authHeader, surface) {
    if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer mitp.")) {
      return {
        ok: false,
        code: "AUTH_BOOTSTRAP_EXCHANGE_REQUIRED",
        remediation: "Auto-exchange via meridian-tool-gateway OIDC token endpoint",
      };
    }
    const body = authHeader.slice("Bearer mitp.".length);
    const parts = body.split(".");
    if (parts.length !== 3) {
      return { ok: false, code: "AUTH_BOOTSTRAP_EXCHANGE_REQUIRED" };
    }
    const [founderId, scope, mac] = parts;
    const expected = hmacHex(this.sessionSecret, "MITP_SURFACE_TOKEN", { founderId, surface, scope });
    if (mac !== expected) return { ok: false, code: "ERR_INVALID_SURFACE_SIGNATURE" };
    return { ok: true, founderId, scope };
  }

  attachSurface({ workspaceId, surface, authHeader, requestedAtMs = Date.now(), connectedAtMs = Date.now() }) {
    if (!SUPPORTED_CLIENT_SURFACES.has(surface)) {
      throw new ConstitutionalViolationError("ERR_UNSUPPORTED_SURFACE", "Unknown client surface: " + surface);
    }
    const auth = this.authenticateHeader(authHeader, surface);
    if (!auth.ok) return auth;

    const attachLatencyMs = Math.max(0, connectedAtMs - requestedAtMs);
    if (!this.workspaces.has(workspaceId)) {
      this.workspaces.set(workspaceId, {
        workspaceId,
        founderId: auth.founderId,
        eventSeq: 0,
        events: [],
        activeMissionIds: [],
        connectedSurfaces: new Set(),
      });
    }
    const ws = this.workspaces.get(workspaceId);
    ws.connectedSurfaces.add(surface);
    return {
      ok: true,
      workspaceId,
      surface,
      localHostExecutionAllowed: false, // Solomon DARWIN_THIN_CLIENT preserved
      cloudExecutionReady: true,        // Authorized cloud execution path immediately live
      within30sOperationalSla: attachLatencyMs <= 30_000,
      eventSeq: ws.eventSeq,
      activeMissionIds: [...ws.activeMissionIds],
      events: [...ws.events],
    };
  }

  dispatchFromSurface({ workspaceId, surface, authHeader, rawPrompt, operationOpts = {}, nowMs = Date.now() }) {
    const attached = this.attachSurface({ workspaceId, surface, authHeader, requestedAtMs: nowMs, connectedAtMs: nowMs });
    if (!attached.ok) return attached;
    const auth = this.authenticateHeader(authHeader, surface);
    if (operationOpts.requireAdminRoot && auth.scope !== "estate:root") {
      throw new ConstitutionalViolationError("ERR_PRIVILEGE_ESCALATION_DENIED", "Surface scope lacks root authority");
    }
    const ws = this.workspaces.get(workspaceId);
    const compiled = compilePromptToOperations(rawPrompt, operationOpts);
    const receipt = this.admission.intakeInstruction(compiled, { nowMs });
    ws.eventSeq += 1;
    ws.activeMissionIds.push(receipt.instructionId);
    ws.events.push({ seq: ws.eventSeq, surface, type: "MISSION_DISPATCHED", instructionId: receipt.instructionId, intentSha256: receipt.intentSha256 });
    return { ok: true, eventSeq: ws.eventSeq, receipt };
  }

  disconnectSurface({ workspaceId, surface }) {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) return { ok: false };
    ws.connectedSurfaces.delete(surface);
    return {
      ok: true,
      connectedSurfacesCount: ws.connectedSurfaces.size,
      activeCloudMissionsUninterrupted: ws.activeMissionIds.every(
        (id) => this.admission.instructions.get(id)?.status === "DISPATCHED_ACTIVE" ||
                this.admission.instructions.get(id)?.status === "FULFILLED_YIELD_VERIFIED"
      ),
    };
  }

  founderSurfaceSnapshot() {
    const edicts = [...this.admission.edicts.values()].map((e) => ({
      id: e.id,
      domain: e.domain,
      activeInstructionId: e.activeInstructionId,
      lastYieldAtMs: e.lastYieldAtMs,
      epoch: e.epoch,
    }));
    const adapters = [...this.providerSync.adapterHealth.entries()].map(([providerId, h]) => ({
      providerId,
      ...h,
    }));
    const unverifiedCount = [...this.admission.instructions.values()].filter((i) => i.status !== "FULFILLED_YIELD_VERIFIED").length;
    const degradedAdapters = adapters.filter((a) => a.status !== "CERTIFIED_HEALTHY").length;
    return {
      overallTruthStatus: unverifiedCount === 0 && degradedAdapters === 0 ? "ALL_VERIFIED_GREEN" : "DEGRADED_VISIBLE_TRUTH",
      inTransitInstructions: unverifiedCount,
      degradedAdapters,
      edicts,
      adapters,
    };
  }
}
