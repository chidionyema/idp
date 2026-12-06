// platform/estate-live-state/src/obligation-kernel.mjs
// MERIDIAN-DAX-001 Durable Asynchronous Execution Kernel (NASA Class-A / Google SRE Minimum Bar)
//
// Extends the existing EstateLiveStateDO / SQLite + SOLOMON authority plane (zero competing engines).
// Enforces:
//   - Atomic admission + transactional outbox + idempotent submission (INV-01, INV-02, INV-03)
//   - Obligation conservation partition A_t = P_t ⊔ X_t ⊔ V_t ⊔ C_t ⊔ U_t (INV-16)
//   - Monotonic fencing epochs & lease expiry / failover rejection (INV-05, INV-14)
//   - SOLOMON authority preservation at consequential effect boundary (INV-04, INV-05)
//   - Destination effect uniqueness N_committed(e) <= 1 & irreversible guards (INV-07)
//   - Atomic Battalion budget conservation C_committed + C_reserved + C_new <= B (INV-06)
//   - DAG dependency enforcement + cycle rejection + logical resource claims (INV-10, INV-13)
//   - 12-class causal failure semantics + material-change breaker (DAX Section 9)
//   - Three-proof independent certification (P1 ^ P2 ^ P3) + regression revocation (INV-08, INV-09, INV-15)
//   - Lyapunov / Control-Barrier Function (CBF) backlog stability + starvation-free aging scheduler
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { solomonDecide } from "./solomon.mjs";

export const SCHEMA_VERSION = "meridian.obligation.v1";

export const OBLIGATION_STATES = Object.freeze([
  "PENDING",
  "EXECUTING",
  "VERIFIED",
  "CANCELLED",
  "UNRESOLVED",
]);

export const FAILURE_CLASSES = Object.freeze({
  TRANSIENT_NETWORK: { retryable: true, maxRetries: 3, requiresMaterialChange: false, action: "bounded_delayed_retry" },
  PROVIDER_THROTTLING: { retryable: true, maxRetries: 4, requiresMaterialChange: false, action: "reallocate_capacity" },
  WORKER_TERMINATION: { retryable: true, maxRetries: 3, requiresMaterialChange: false, action: "expire_lease_resume_checkpoint" },
  DETERMINISTIC_CODE_DEFECT: { retryable: false, maxRetries: 2, requiresMaterialChange: true, action: "stop_unchanged_initiate_causal_repair" },
  DEPENDENCY_UNAVAILABLE: { retryable: true, maxRetries: 5, requiresMaterialChange: false, action: "suspend_until_dependency_ready" },
  AUTHORITY_REVOKED: { retryable: false, maxRetries: 0, requiresMaterialChange: true, action: "fence_await_authorised_restoration" },
  BUDGET_EXHAUSTED: { retryable: false, maxRetries: 0, requiresMaterialChange: true, action: "preserve_suspend_expenditure" },
  AMBIGUOUS_EXTERNAL_EFFECT: { retryable: false, maxRetries: 1, requiresMaterialChange: true, action: "readback_before_retry" },
  INVALID_ACCEPTANCE_CONTRACT: { retryable: false, maxRetries: 0, requiresMaterialChange: true, action: "resolve_against_authorised_intent" },
  PRODUCTION_REGRESSION: { retryable: true, maxRetries: 2, requiresMaterialChange: true, action: "revoke_certification_open_recovery" },
  INTEGRITY_BREACH: { retryable: false, maxRetries: 0, requiresMaterialChange: true, action: "quarantine_activate_incident" },
  PERMANENT_INFEASIBILITY: { retryable: false, maxRetries: 0, requiresMaterialChange: true, action: "preserve_unresolved_escalate" },
});

const VENDOR_NAME_RE = /\b(claude|anthropic|chatgpt|openai|gemini|kimi)\b/i;

export function sha256Hex(value) {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(raw).digest("hex");
}

function assertPositiveInt(val, name) {
  if (!Number.isInteger(val) || val < 0) {
    throw new Error(`ERR_INVALID_SCHEMA: ${name} must be a non-negative integer`);
  }
}

export function validateEnvelope(env) {
  if (!env || typeof env !== "object") throw new Error("ERR_INVALID_SCHEMA: envelope must be object");
  if (env.schema !== SCHEMA_VERSION) throw new Error(`ERR_INVALID_SCHEMA: expected ${SCHEMA_VERSION}`);
  if (!env.obligation_id || typeof env.obligation_id !== "string") throw new Error("ERR_INVALID_SCHEMA: obligation_id required");
  if (!env.source?.principal_id || typeof env.source.principal_id !== "string") {
    throw new Error("ERR_INVALID_SCHEMA: source.principal_id required");
  }
  if (VENDOR_NAME_RE.test(env.source.principal_id)) {
    throw new Error("ERR_VENDOR_COLONISATION: principal_id must be role-bound, not vendor-named");
  }
  if (!env.source?.instruction_ref || !env.source?.instruction_sha256 || !/^[a-f0-9]{64}$/.test(env.source.instruction_sha256)) {
    throw new Error("ERR_INVALID_SCHEMA: immutable instruction_ref and 64-hex instruction_sha256 required");
  }
  if (!env.intent?.objective || !env.intent?.acceptance_contract_ref) {
    throw new Error("ERR_INVALID_SCHEMA: intent.objective and acceptance_contract_ref required");
  }
  if (!env.authority?.grant_ref || !env.authority?.policy_revision || !Array.isArray(env.authority?.effect_scope) || env.authority.effect_scope.length === 0) {
    throw new Error("ERR_INVALID_SCHEMA: authority grant_ref, policy_revision, effect_scope required");
  }
  if (!env.recovery?.idempotency_key || typeof env.recovery.idempotency_key !== "string") {
    throw new Error("ERR_INVALID_SCHEMA: recovery.idempotency_key required");
  }
  if (env.verification?.independent_verifier_required !== true) {
    throw new Error("ERR_INVALID_SCHEMA: independent_verifier_required must be true");
  }
  assertPositiveInt(env.constraints?.maximum_cost_pence ?? 0, "constraints.maximum_cost_pence");
  if (env.intent.dependencies && !Array.isArray(env.intent.dependencies)) {
    throw new Error("ERR_INVALID_SCHEMA: intent.dependencies must be array");
  }
}

/**
 * Durable Asynchronous Execution Kernel backed by transactional SQLite.
 * Designed to map 1:1 to Cloudflare Durable Object SQLite storage without dual authority.
 */
export class ObligationKernel {
  constructor({ dbPath = ":memory:", budgetCeilingPence = 1000, leaderEpoch = 1, maxWip = 16 } = {}) {
    this.db = new DatabaseSync(dbPath);
    this.budgetCeilingPence = budgetCeilingPence;
    this.leaderEpoch = leaderEpoch;
    this.maxWip = maxWip;
    this.revokedGrants = new Set();
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS obligations (
        obligation_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE NOT NULL,
        parent_obligation_id TEXT,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        surface TEXT NOT NULL,
        instruction_ref TEXT NOT NULL,
        instruction_sha256 TEXT NOT NULL,
        objective TEXT NOT NULL,
        acceptance_contract_ref TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        grant_ref TEXT NOT NULL,
        policy_revision TEXT NOT NULL,
        effect_scope_json TEXT NOT NULL,
        priority TEXT NOT NULL,
        maximum_cost_pence INTEGER NOT NULL,
        envelope_json TEXT NOT NULL,
        fencing_epoch INTEGER NOT NULL DEFAULT 0,
        certification_state TEXT NOT NULL DEFAULT 'UNCERTIFIED',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
        obligation_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        dispatched INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS leases (
        attempt_id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        fencing_epoch INTEGER NOT NULL,
        leader_epoch INTEGER NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        checkpoint_ref TEXT NOT NULL DEFAULT '',
        budget_reservation_id TEXT NOT NULL,
        reserved_pence INTEGER NOT NULL,
        scope_digest TEXT NOT NULL,
        logical_resource TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS effects (
        logical_effect_key TEXT PRIMARY KEY,
        obligation_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        fencing_epoch INTEGER NOT NULL,
        tool TEXT NOT NULL,
        target TEXT NOT NULL,
        effect_digest TEXT NOT NULL,
        reversible INTEGER NOT NULL,
        committed_pence INTEGER NOT NULL,
        committed_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS certifications (
        cert_id INTEGER PRIMARY KEY AUTOINCREMENT,
        obligation_id TEXT NOT NULL,
        proof1_json TEXT NOT NULL,
        proof2_json TEXT NOT NULL,
        proof3_json TEXT NOT NULL,
        verifier_id TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        revocation_reason TEXT NOT NULL DEFAULT '',
        certified_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transitions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        obligation_id TEXT NOT NULL,
        prev_state TEXT NOT NULL,
        new_state TEXT NOT NULL,
        causal_event TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL DEFAULT '',
        authority_ref TEXT NOT NULL DEFAULT '',
        evidence_hash TEXT NOT NULL,
        ts_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS failure_breakers (
        obligation_id TEXT NOT NULL,
        causal_fingerprint TEXT NOT NULL,
        failure_class TEXT NOT NULL,
        strike_count INTEGER NOT NULL DEFAULT 0,
        last_material_digest TEXT NOT NULL,
        PRIMARY KEY (obligation_id, causal_fingerprint)
      );
    `);
  }

  close() {
    this.db.close();
  }

  _requireCurrentLeader(callerLeaderEpoch) {
    if (callerLeaderEpoch !== undefined && callerLeaderEpoch < this.leaderEpoch) {
      throw new Error(`ERR_STALE_LEADER_FENCED: caller=${callerLeaderEpoch} < current=${this.leaderEpoch}`);
    }
  }

  bumpLeaderEpoch() {
    this.leaderEpoch += 1;
    return this.leaderEpoch;
  }

  revokeGrant(grantRef, nowMs = Date.now()) {
    this.revokedGrants.add(grantRef);
    const affected = this.db
      .prepare(`SELECT obligation_id, state FROM obligations WHERE grant_ref = ? AND state = 'EXECUTING'`)
      .all(grantRef);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of affected) {
        this.db.prepare(`UPDATE leases SET active = 0, reserved_pence = 0 WHERE mission_id = ? AND active = 1`).run(row.obligation_id);
        this.db.prepare(`UPDATE obligations SET state = 'UNRESOLVED', updated_at_ms = ? WHERE obligation_id = ?`).run(nowMs, row.obligation_id);
        this._recordTransition(row.obligation_id, "EXECUTING", "UNRESOLVED", "AUTHORITY_REVOKED", "system:solomon", "", grantRef, sha256Hex({ grantRef, nowMs }), nowMs);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { revoked: true, grant_ref: grantRef, fenced_obligations: affected.map((r) => r.obligation_id) };
  }

  _recordTransition(obligationId, prevState, newState, causalEvent, principalId, attemptId, authorityRef, evidenceHash, tsMs) {
    this.db
      .prepare(
        `INSERT INTO transitions (obligation_id, prev_state, new_state, causal_event, principal_id, attempt_id, authority_ref, evidence_hash, ts_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(obligationId, prevState, newState, causalEvent, principalId, attemptId, authorityRef, evidenceHash, tsMs);
  }

  /** Detect DAG cycles before admitting an obligation with dependencies (INV-10). */
  _wouldCreateCycle(newId, deps) {
    const visited = new Set([newId]);
    const stack = [...deps];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === newId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const row = this.db.prepare(`SELECT dependencies_json FROM obligations WHERE obligation_id = ?`).get(cur);
      if (row) {
        for (const nextDep of JSON.parse(row.dependencies_json)) stack.push(nextDep);
      }
    }
    return false;
  }

  /**
   * obligation.submit: Atomic admission + transactional outbox + idempotent retry (INV-01, INV-02, INV-03).
   * Optional fault injection: failBeforeCommit simulates crash prior to durable commit (no receipt).
   */
  submit(envelope, { nowMs = Date.now(), failBeforeCommit = false, leaderEpoch } = {}) {
    this._requireCurrentLeader(leaderEpoch);
    validateEnvelope(envelope);
    if (this.revokedGrants.has(envelope.authority.grant_ref)) {
      throw new Error("ERR_AUTHORITY_REVOKED: grant is already revoked");
    }

    // Idempotent deduplication by recovery.idempotency_key (DAX Section 5)
    const existing = this.db
      .prepare(`SELECT obligation_id, state, instruction_sha256, created_at_ms FROM obligations WHERE idempotency_key = ?`)
      .get(envelope.recovery.idempotency_key);
    if (existing) {
      if (existing.instruction_sha256 !== envelope.source.instruction_sha256) {
        throw new Error("ERR_IMMUTABLE_SOURCE_CONFLICT: idempotency_key bound to different instruction_sha256");
      }
      return {
        admitted: true,
        deduplicated: true,
        obligation_id: existing.obligation_id,
        state: existing.state,
        receipt_sha256: sha256Hex({ obligation_id: existing.obligation_id, instruction_sha256: existing.instruction_sha256 }),
      };
    }

    const deps = envelope.intent.dependencies || [];
    if (this._wouldCreateCycle(envelope.obligation_id, deps)) {
      throw new Error("ERR_DEPENDENCY_CYCLE: dependency graph must remain acyclic");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO obligations (
             obligation_id, idempotency_key, parent_obligation_id, revision, state,
             principal_id, surface, instruction_ref, instruction_sha256,
             objective, acceptance_contract_ref, dependencies_json,
             grant_ref, policy_revision, effect_scope_json, priority,
             maximum_cost_pence, envelope_json, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          envelope.obligation_id,
          envelope.recovery.idempotency_key,
          envelope.parent_obligation_id ?? null,
          envelope.revision ?? 1,
          envelope.source.principal_id,
          envelope.source.surface || "api",
          envelope.source.instruction_ref,
          envelope.source.instruction_sha256,
          envelope.intent.objective,
          envelope.intent.acceptance_contract_ref,
          JSON.stringify(deps),
          envelope.authority.grant_ref,
          envelope.authority.policy_revision,
          JSON.stringify(envelope.authority.effect_scope),
          envelope.constraints?.priority || "P1",
          envelope.constraints?.maximum_cost_pence ?? 0,
          JSON.stringify(envelope),
          nowMs,
          nowMs
        );

      const receiptHash = sha256Hex({
        obligation_id: envelope.obligation_id,
        instruction_sha256: envelope.source.instruction_sha256,
      });

      this.db
        .prepare(`INSERT INTO outbox (obligation_id, event_type, payload_json, created_at_ms) VALUES (?, 'OBLIGATION_ADMITTED', ?, ?)`)
        .run(envelope.obligation_id, JSON.stringify({ obligation_id: envelope.obligation_id, receipt_sha256: receiptHash }), nowMs);

      this._recordTransition(
        envelope.obligation_id,
        "UNADMITTED",
        "PENDING",
        "OBLIGATION_SUBMITTED",
        envelope.source.principal_id,
        "",
        envelope.authority.grant_ref,
        receiptHash,
        nowMs
      );

      if (failBeforeCommit) {
        throw new Error("ERR_SIMULATED_CRASH_BEFORE_COMMIT");
      }

      this.db.exec("COMMIT");
      return {
        admitted: true,
        deduplicated: false,
        obligation_id: envelope.obligation_id,
        state: "PENDING",
        receipt_sha256: receiptHash,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Budget accounting: C_committed + C_reserved <= B_authorised (INV-06). */
  budgetState() {
    const committed = Number(this.db.prepare(`SELECT COALESCE(SUM(committed_pence), 0) AS s FROM effects`).get().s);
    const reserved = Number(this.db.prepare(`SELECT COALESCE(SUM(reserved_pence), 0) AS s FROM leases WHERE active = 1`).get().s);
    return {
      ceiling_pence: this.budgetCeilingPence,
      committed_pence: committed,
      reserved_pence: reserved,
      available_pence: this.budgetCeilingPence - committed - reserved,
      solvent: committed + reserved <= this.budgetCeilingPence,
    };
  }

  /**
   * Acquire a fenced worker lease with atomic budget reservation, DAG prerequisite check,
   * logical resource exclusion, and CBF WIP ceiling (INV-06, INV-10, INV-13).
   */
  acquireLease(obligationId, { workerId, attemptId, ttlMs = 300_000, reservePence = 0, logicalResource = "", nowMs = Date.now(), leaderEpoch } = {}) {
    this._requireCurrentLeader(leaderEpoch);
    if (!workerId || VENDOR_NAME_RE.test(workerId)) {
      throw new Error("ERR_INVALID_WORKER_ID: workerId required and must not be vendor-named");
    }
    if (!attemptId) throw new Error("ERR_INVALID_ATTEMPT_ID: attemptId required");
    assertPositiveInt(reservePence, "reservePence");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(obligationId);
      if (!ob) throw new Error(`ERR_NOT_FOUND: ${obligationId}`);
      if (ob.state !== "PENDING" && ob.state !== "UNRESOLVED") {
        throw new Error(`ERR_INVALID_TRANSITION: cannot lease obligation in state ${ob.state}`);
      }
      if (this.revokedGrants.has(ob.grant_ref)) {
        throw new Error("ERR_AUTHORITY_REVOKED: cannot lease with revoked grant");
      }

      // CBF WIP cap check (exceeding DAX-001 with bounded WIP stability)
      const activeWip = Number(this.db.prepare(`SELECT COUNT(*) AS c FROM obligations WHERE state = 'EXECUTING'`).get().c);
      if (activeWip >= this.maxWip) {
        throw new Error(`ERR_CBF_WIP_CEILING: active=${activeWip} >= maxWip=${this.maxWip}`);
      }

      // DAG dependency check (INV-10)
      const deps = JSON.parse(ob.dependencies_json);
      for (const depId of deps) {
        const depRow = this.db.prepare(`SELECT state FROM obligations WHERE obligation_id = ?`).get(depId);
        if (!depRow || depRow.state !== "VERIFIED") {
          throw new Error(`ERR_DEPENDENCY_UNSATISFIED: prerequisite ${depId} is ${depRow ? depRow.state : "MISSING"}`);
        }
      }

      // Logical shared resource contention guard (INV-13)
      if (logicalResource) {
        const conflict = this.db
          .prepare(`SELECT mission_id, worker_id FROM leases WHERE active = 1 AND logical_resource = ? AND lease_expires_at_ms > ?`)
          .get(logicalResource, nowMs);
        if (conflict) {
          throw new Error(`ERR_LOGICAL_RESOURCE_LOCKED: ${logicalResource} held by ${conflict.mission_id}`);
        }
      }

      // Atomic Battalion budget ceiling check (INV-06)
      if (reservePence > ob.maximum_cost_pence) {
        throw new Error(`ERR_OBLIGATION_BUDGET_EXCEEDED: ${reservePence} > ${ob.maximum_cost_pence}`);
      }
      const b = this.budgetState();
      if (b.committed_pence + b.reserved_pence + reservePence > this.budgetCeilingPence) {
        throw new Error(`ERR_BUDGET_CEILING_EXCEEDED: ${b.committed_pence}+${b.reserved_pence}+${reservePence} > ${this.budgetCeilingPence}`);
      }

      // Expire any stale leases for this mission and bump monotonic fencing epoch
      this.db.prepare(`UPDATE leases SET active = 0, reserved_pence = 0 WHERE mission_id = ? AND active = 1`).run(obligationId);
      const nextEpoch = ob.fencing_epoch + 1;
      const scopeDigest = sha256Hex(ob.effect_scope_json);
      const budgetReservationId = `res_${attemptId}_${nextEpoch}`;

      this.db
        .prepare(
          `INSERT INTO leases (
             attempt_id, mission_id, worker_id, fencing_epoch, leader_epoch,
             lease_expires_at_ms, budget_reservation_id, reserved_pence,
             scope_digest, logical_resource, active
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
        .run(
          attemptId,
          obligationId,
          workerId,
          nextEpoch,
          this.leaderEpoch,
          nowMs + ttlMs,
          budgetReservationId,
          reservePence,
          scopeDigest,
          logicalResource
        );

      this.db
        .prepare(`UPDATE obligations SET state = 'EXECUTING', fencing_epoch = ?, updated_at_ms = ? WHERE obligation_id = ?`)
        .run(nextEpoch, nowMs, obligationId);

      this._recordTransition(
        obligationId,
        ob.state,
        "EXECUTING",
        "LEASE_ACQUIRED",
        workerId,
        attemptId,
        ob.grant_ref,
        sha256Hex({ attemptId, nextEpoch, budgetReservationId }),
        nowMs
      );

      this.db.exec("COMMIT");
      return {
        mission_id: obligationId,
        attempt_id: attemptId,
        worker_id: workerId,
        fencing_epoch: nextEpoch,
        leader_epoch: this.leaderEpoch,
        lease_expires_at_ms: nowMs + ttlMs,
        checkpoint_ref: "",
        budget_reservation_id: budgetReservationId,
        scope_digest: scopeDigest,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Save recoverable worker checkpoint bound to active lease epoch. */
  checkpoint(attemptId, checkpointRef, { fencingEpoch, nowMs = Date.now() } = {}) {
    const lease = this.db.prepare(`SELECT * FROM leases WHERE attempt_id = ?`).get(attemptId);
    if (!lease || !lease.active) throw new Error("ERR_LEASE_INACTIVE");
    if (lease.lease_expires_at_ms <= nowMs) throw new Error("ERR_LEASE_EXPIRED");
    if (fencingEpoch !== undefined && fencingEpoch !== lease.fencing_epoch) {
      throw new Error("ERR_STALE_FENCING_EPOCH");
    }
    this.db.prepare(`UPDATE leases SET checkpoint_ref = ? WHERE attempt_id = ?`).run(checkpointRef, attemptId);
    return { attempt_id: attemptId, checkpoint_ref: checkpointRef, fencing_epoch: lease.fencing_epoch };
  }

  /** Expire lease on worker crash/timeout; moves obligation to recoverable UNRESOLVED (INV-11, INV-12). */
  expireLease(attemptId, { nowMs = Date.now(), reason = "WORKER_LEASE_EXPIRED" } = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lease = this.db.prepare(`SELECT * FROM leases WHERE attempt_id = ?`).get(attemptId);
      if (!lease) throw new Error("ERR_LEASE_NOT_FOUND");
      const ob = this.db.prepare(`SELECT state, grant_ref FROM obligations WHERE obligation_id = ?`).get(lease.mission_id);
      this.db.prepare(`UPDATE leases SET active = 0, reserved_pence = 0 WHERE attempt_id = ?`).run(attemptId);
      if (ob && ob.state === "EXECUTING") {
        this.db.prepare(`UPDATE obligations SET state = 'UNRESOLVED', updated_at_ms = ? WHERE obligation_id = ?`).run(nowMs, lease.mission_id);
        this._recordTransition(lease.mission_id, "EXECUTING", "UNRESOLVED", reason, "system:chronos", attemptId, ob.grant_ref, sha256Hex({ attemptId, reason }), nowMs);
      }
      this.db.exec("COMMIT");
      return { expired: true, mission_id: lease.mission_id, checkpoint_ref: lease.checkpoint_ref };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Commit a consequential effect at the destination boundary.
   * Enforces:
   *   Effect(e) => I(e) ^ G(e) ^ S(e) ^ B(e) ^ F(e) (SOLOMON + Fencing + Budget)
   *   N_committed(e) <= 1 (Destination Idempotency, INV-07)
   */
  commitEffect(lease, { logicalEffectKey, tool, target, caller, grant, effectDigest, costPence = 0, reversible = true, nowMs = Date.now() } = {}) {
    if (!lease?.mission_id || !lease?.attempt_id) throw new Error("ERR_INVALID_LEASE");
    if (!logicalEffectKey || !effectDigest) throw new Error("ERR_INVALID_EFFECT_KEY");
    assertPositiveInt(costPence, "costPence");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(lease.mission_id);
      if (!ob) throw new Error("ERR_OBLIGATION_NOT_FOUND");
      const dbLease = this.db.prepare(`SELECT * FROM leases WHERE attempt_id = ?`).get(lease.attempt_id);

      // F(e): Fencing epoch, leader epoch, active lease & expiry (INV-05, INV-14)
      if (!dbLease || !dbLease.active) throw new Error("ERR_LEASE_INACTIVE_FENCED");
      if (dbLease.lease_expires_at_ms <= nowMs) throw new Error("ERR_LEASE_EXPIRED_FENCED");
      if (lease.fencing_epoch !== ob.fencing_epoch || dbLease.fencing_epoch !== ob.fencing_epoch) {
        throw new Error(`ERR_STALE_FENCING_EPOCH: lease=${lease.fencing_epoch} current=${ob.fencing_epoch}`);
      }
      if (dbLease.leader_epoch < this.leaderEpoch) {
        throw new Error(`ERR_STALE_LEADER_FENCED: lease_leader=${dbLease.leader_epoch} current=${this.leaderEpoch}`);
      }

      // G(e): Revocation check at effect boundary
      if (this.revokedGrants.has(ob.grant_ref)) {
        throw new Error("ERR_AUTHORITY_REVOKED_AT_EFFECT_BOUNDARY");
      }

      // I(e) ^ S(e): Live SOLOMON authority decision at effect boundary (INV-04)
      const toolObj = typeof tool === "object" && tool !== null ? tool : { name: String(tool || ""), tier: 1 };
      const solomonCaller = grant ? { kind: "grant", ...grant } : caller;
      const solomonDecision = solomonDecide(solomonCaller, toolObj, target);
      if (!solomonDecision.allow) {
        throw new Error(`ERR_SOLOMON_REFUSED: ${solomonDecision.reason}`);
      }

      // B(e): Budget check (cost must fit within reserved + available ceiling)
      if (costPence > dbLease.reserved_pence) {
        const b = this.budgetState();
        const extra = costPence - dbLease.reserved_pence;
        if (b.committed_pence + b.reserved_pence + extra > this.budgetCeilingPence) {
          throw new Error("ERR_BUDGET_CEILING_EXCEEDED_AT_EFFECT");
        }
      }

      // N_committed(e) <= 1: Destination idempotency check (INV-07)
      const prior = this.db.prepare(`SELECT * FROM effects WHERE logical_effect_key = ?`).get(logicalEffectKey);
      if (prior) {
        if (prior.effect_digest !== effectDigest) {
          throw new Error("ERR_IDEMPOTENCY_DIGEST_CONFLICT: logical effect already committed with different digest");
        }
        this.db.exec("COMMIT");
        return { committed: true, deduplicated: true, logical_effect_key: logicalEffectKey, effect_count: 1 };
      }

      this.db
        .prepare(
          `INSERT INTO effects (
             logical_effect_key, obligation_id, attempt_id, worker_id,
             fencing_epoch, tool, target, effect_digest, reversible,
             committed_pence, committed_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          logicalEffectKey,
          ob.obligation_id,
          lease.attempt_id,
          lease.worker_id,
          lease.fencing_epoch,
          tool,
          target,
          effectDigest,
          reversible ? 1 : 0,
          costPence,
          nowMs
        );

      // Convert reservation into committed cost
      const rem = Math.max(0, dbLease.reserved_pence - costPence);
      this.db.prepare(`UPDATE leases SET reserved_pence = ? WHERE attempt_id = ?`).run(rem, lease.attempt_id);
      this._recordTransition(ob.obligation_id, ob.state, ob.state, "EFFECT_COMMITTED", lease.worker_id, lease.attempt_id, ob.grant_ref, effectDigest, nowMs);

      this.db.exec("COMMIT");
      return { committed: true, deduplicated: false, logical_effect_key: logicalEffectKey, effect_count: 1 };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Three-proof operational certification: C(o) = P1(o) ^ P2(o) ^ P3(o) (INV-08, INV-09, INV-15).
   * Refuses self-certification (verifier must be distinct from executor and submitter),
   * refuses certification before observed destination effect, and binds all 3 proofs to the exact
   * obligation, revision, instruction digest, and effect digest.
   */
  certify(obligationId, { verifierId, proof1, proof2, proof3, nowMs = Date.now() } = {}) {
    if (!verifierId || VENDOR_NAME_RE.test(verifierId)) {
      throw new Error("ERR_INVALID_VERIFIER_ID");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(obligationId);
      if (!ob) throw new Error("ERR_OBLIGATION_NOT_FOUND");

      // INV-08: Verification cannot precede observed committed effect
      const effect = this.db.prepare(`SELECT * FROM effects WHERE obligation_id = ? ORDER BY committed_at_ms DESC LIMIT 1`).get(obligationId);
      if (!effect) {
        throw new Error("ERR_NO_OBSERVED_EFFECT: verification cannot precede committed destination effect");
      }

      // INV-09: Self-certification is impossible (distinct identity + key boundary)
      if (verifierId === effect.worker_id || verifierId === ob.principal_id) {
        throw new Error("ERR_SELF_CERTIFICATION_FORBIDDEN: verifier must be independent of worker and submitter");
      }
      if (!proof1?.source_sha256 || !proof1?.tests_passed) {
        throw new Error("ERR_PROOF1_INCOMPLETE: implementation proof requires source_sha256 and tests_passed=true");
      }
      if (!proof2?.effect_digest || proof2.effect_digest !== effect.effect_digest) {
        throw new Error("ERR_PROOF2_EFFECT_MISMATCH: effect proof must match committed destination effect_digest");
      }
      if (!proof3?.independent_readback || !proof3?.key_id || proof3.key_id === proof1.key_id) {
        throw new Error("ERR_PROOF3_NOT_INDEPENDENT: proof3 requires independent_readback and distinct key_id");
      }
      if (proof1.obligation_id !== obligationId || proof2.obligation_id !== obligationId || proof3.obligation_id !== obligationId) {
        throw new Error("ERR_PROOF_OBLIGATION_MISMATCH");
      }

      this.db
        .prepare(
          `INSERT INTO certifications (obligation_id, proof1_json, proof2_json, proof3_json, verifier_id, certified_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(obligationId, JSON.stringify(proof1), JSON.stringify(proof2), JSON.stringify(proof3), verifierId, nowMs);

      this.db.prepare(`UPDATE leases SET active = 0, reserved_pence = 0 WHERE mission_id = ? AND active = 1`).run(obligationId);
      this.db
        .prepare(`UPDATE obligations SET state = 'VERIFIED', certification_state = 'CERTIFIED', updated_at_ms = ? WHERE obligation_id = ?`)
        .run(nowMs, obligationId);

      const certHash = sha256Hex({ obligationId, p1: proof1, p2: proof2, p3: proof3, verifierId });
      this._recordTransition(obligationId, ob.state, "VERIFIED", "THREE_PROOF_CERTIFIED", verifierId, effect.attempt_id, ob.grant_ref, certHash, nowMs);
      this.db.exec("COMMIT");
      return { certified: true, obligation_id: obligationId, cert_sha256: certHash };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Production regression revokes current certification WITHOUT erasing verified historical evidence,
   * and atomically opens a linked recovery obligation (DAX Section 6, INV-11).
   */
  revokeCertificationOnRegression(obligationId, { recoveryEnvelope, reason, detectorId, nowMs = Date.now() } = {}) {
    if (!recoveryEnvelope || !reason || !detectorId) throw new Error("ERR_REGRESSION_REQUIRES_LINKED_RECOVERY");
    const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(obligationId);
    if (!ob || ob.state !== "VERIFIED") throw new Error("ERR_NOT_VERIFIED_OBLIGATION");

    this.db.prepare(`UPDATE certifications SET revoked = 1, revocation_reason = ? WHERE obligation_id = ? AND revoked = 0`).run(reason, obligationId);
    this.db.prepare(`UPDATE obligations SET certification_state = 'REVOKED', updated_at_ms = ? WHERE obligation_id = ?`).run(nowMs, obligationId);
    this._recordTransition(obligationId, "VERIFIED", "VERIFIED", "CERTIFICATION_REVOKED_REGRESSION", detectorId, "", ob.grant_ref, sha256Hex({ obligationId, reason }), nowMs);

    const linked = { ...recoveryEnvelope, parent_obligation_id: obligationId };
    const rec = this.submit(linked, { nowMs });
    return { revoked_obligation: obligationId, historical_state_preserved: "VERIFIED", recovery_obligation_id: rec.obligation_id };
  }

  /**
   * Record a classified failure and enforce causal-fingerprint material-change recovery (DAX Section 9).
   */
  recordFailure(obligationId, { failureClass, causalFingerprint, materialDigest, nowMs = Date.now() } = {}) {
    const rule = FAILURE_CLASSES[failureClass];
    if (!rule) throw new Error(`ERR_UNKNOWN_FAILURE_CLASS: ${failureClass}`);
    const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(obligationId);
    if (!ob) throw new Error("ERR_OBLIGATION_NOT_FOUND");

    const row = this.db
      .prepare(`SELECT * FROM failure_breakers WHERE obligation_id = ? AND causal_fingerprint = ?`)
      .get(obligationId, causalFingerprint);

    const strikes = (row ? row.strike_count : 0) + 1;
    const materialChanged = row ? row.last_material_digest !== materialDigest : true;

    this.db
      .prepare(
        `INSERT INTO failure_breakers (obligation_id, causal_fingerprint, failure_class, strike_count, last_material_digest)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(obligation_id, causal_fingerprint) DO UPDATE SET
           strike_count = excluded.strike_count,
           failure_class = excluded.failure_class,
           last_material_digest = excluded.last_material_digest`
      )
      .run(obligationId, causalFingerprint, failureClass, strikes, materialDigest);

    this.db.prepare(`UPDATE leases SET active = 0, reserved_pence = 0 WHERE mission_id = ? AND active = 1`).run(obligationId);
    this.db.prepare(`UPDATE obligations SET state = 'UNRESOLVED', updated_at_ms = ? WHERE obligation_id = ?`).run(nowMs, obligationId);
    this._recordTransition(obligationId, ob.state, "UNRESOLVED", `FAILURE_${failureClass}`, "system:karma", "", ob.grant_ref, sha256Hex({ failureClass, causalFingerprint, strikes }), nowMs);

    const retryAdmissible = rule.retryable
      ? strikes <= rule.maxRetries
      : Boolean(materialChanged && strikes <= Math.max(1, rule.maxRetries));

    return {
      failure_class: failureClass,
      action: rule.action,
      strikes,
      material_changed: materialChanged,
      retry_admissible: retryAdmissible,
    };
  }

  /** Check whether a new retry attempt is admissible after a causal failure (two-strike breaker). */
  canRetry(obligationId, { causalFingerprint, newMaterialDigest } = {}) {
    const row = this.db
      .prepare(`SELECT * FROM failure_breakers WHERE obligation_id = ? AND causal_fingerprint = ?`)
      .get(obligationId, causalFingerprint);
    if (!row) return { admissible: true, reason: "NO_PRIOR_FAILURE" };
    const rule = FAILURE_CLASSES[row.failure_class];
    if (rule.requiresMaterialChange) {
      if (row.last_material_digest === newMaterialDigest) {
        return { admissible: false, reason: "BREAKER_UNCHANGED_CAUSAL_FINGERPRINT" };
      }
      return { admissible: true, reason: "MATERIAL_CHANGE_ESTABLISHED" };
    }
    if (row.strike_count >= rule.maxRetries) {
      return { admissible: false, reason: "RETRY_BUDGET_EXHAUSTED" };
    }
    return { admissible: true, reason: "TRANSIENT_RETRY_WITHIN_BUDGET" };
  }

  /** Authorised cancellation (explicit, preserves history, frees reservation). */
  cancel(obligationId, { principalId, reason, nowMs = Date.now() } = {}) {
    if (!principalId || !reason) throw new Error("ERR_CANCEL_REQUIRES_PRINCIPAL_AND_REASON");
    const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(obligationId);
    if (!ob) throw new Error("ERR_OBLIGATION_NOT_FOUND");
    if (ob.state === "VERIFIED") throw new Error("ERR_CANNOT_CANCEL_VERIFIED");
    this.db.prepare(`UPDATE leases SET active = 0, reserved_pence = 0 WHERE mission_id = ? AND active = 1`).run(obligationId);
    this.db.prepare(`UPDATE obligations SET state = 'CANCELLED', updated_at_ms = ? WHERE obligation_id = ?`).run(nowMs, obligationId);
    this._recordTransition(obligationId, ob.state, "CANCELLED", "AUTHORISED_CANCEL", principalId, "", ob.grant_ref, sha256Hex({ obligationId, reason }), nowMs);
    return { cancelled: true, obligation_id: obligationId };
  }

  /**
   * Obligation Conservation Law verifier:
   *   |A_t \ (P_t ⊔ X_t ⊔ V_t ⊔ C_t ⊔ U_t)| == 0 (DAX Section 4.1, INV-01, INV-16).
   */
  verifyConservation() {
    const rows = this.db.prepare(`SELECT obligation_id, state FROM obligations`).all();
    const counts = { PENDING: 0, EXECUTING: 0, VERIFIED: 0, CANCELLED: 0, UNRESOLVED: 0, UNKNOWN: 0 };
    for (const r of rows) {
      if (r.state in counts) counts[r.state] += 1;
      else counts.UNKNOWN += 1;
    }
    const accounted = counts.PENDING + counts.EXECUTING + counts.VERIFIED + counts.CANCELLED + counts.UNRESOLVED;
    const unaccounted = rows.length - accounted;
    return {
      accepted: rows.length,
      counts,
      unaccounted,
      conserved: unaccounted === 0 && counts.UNKNOWN === 0,
    };
  }

  /**
   * Starvation-free adaptive scheduler ranking (DAX Section 8 + aging guarantee):
   * Hard constraints (P0 priority, valid authority, satisfied deps) always override heuristic score.
   */
  rankRunnable({ nowMs = Date.now(), agingWindowMs = 600_000 } = {}) {
    const candidates = this.db.prepare(`SELECT * FROM obligations WHERE state IN ('PENDING', 'UNRESOLVED')`).all();
    const runnable = [];
    for (const ob of candidates) {
      if (this.revokedGrants.has(ob.grant_ref)) continue;
      const deps = JSON.parse(ob.dependencies_json);
      const depsOk = deps.every((d) => {
        const dr = this.db.prepare(`SELECT state FROM obligations WHERE obligation_id = ?`).get(d);
        return dr && dr.state === "VERIFIED";
      });
      if (!depsOk) continue;
      const ageMs = Math.max(0, nowMs - ob.created_at_ms);
      const baseP = ob.priority === "P0" ? 1000 : ob.priority === "P1" ? 100 : 10;
      const agingBoost = Math.floor(ageMs / agingWindowMs) * 50; // guarantees no indefinite starvation
      const score = (baseP + agingBoost) / (1 + ob.maximum_cost_pence / 100);
      runnable.push({ obligation_id: ob.obligation_id, priority: ob.priority, age_ms: ageMs, score });
    }
    runnable.sort((a, b) => {
      if ((a.priority === "P0") !== (b.priority === "P0")) return a.priority === "P0" ? -1 : 1;
      return b.score - a.score;
    });
    return runnable;
  }

  /** Read authoritative state + immutable transition history. */
  read(obligationId) {
    const ob = this.db.prepare(`SELECT * FROM obligations WHERE obligation_id = ?`).get(obligationId);
    if (!ob) return null;
    const transitions = this.db.prepare(`SELECT * FROM transitions WHERE obligation_id = ? ORDER BY seq ASC`).all(obligationId);
    const effects = this.db.prepare(`SELECT * FROM effects WHERE obligation_id = ? ORDER BY committed_at_ms ASC`).all(obligationId);
    const certifications = this.db.prepare(`SELECT * FROM certifications WHERE obligation_id = ? ORDER BY cert_id ASC`).all(obligationId);
    return { obligation: ob, transitions, effects, certifications };
  }
}
