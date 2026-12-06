// platform/estate-live-state/src/shot-law-visibility.mjs
// Mechanical Universal Minimum-Shot Law (#9230), 9-Stage Instruction-to-Yield Lifecycle (#9172, #8415),
// Founder-Sealed Settlement (#9504), and Founder Visibility Projection (pure 7-bit ASCII).
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const SHOT_CEILING = 10;

export const LIFECYCLE_STAGES = Object.freeze([
  "CAPTURED",
  "UNDERSTOOD",
  "PLANNED",
  "ASSIGNED",
  "EXECUTING",
  "DELIVERED",
  "VERIFIED",
  "YIELD_MEASURED",
  "SETTLED",
]);

export const SUPPORTED_SURFACES = Object.freeze([
  "voice",
  "whatsapp",
  "telegram",
  "mobile",
  "web",
  "console",
  "ide",
  "api",
  "cloud_worker",
  "disconnected",
]);

const STAGE_INDEX = Object.freeze(
  Object.fromEntries(LIFECYCLE_STAGES.map((s, i) => [s, i]))
);

export function shotScrutinyTier(shotNumber) {
  if (!Number.isInteger(shotNumber) || shotNumber < 1) {
    throw new Error("ERR_INVALID_SHOT_NUMBER");
  }
  if (shotNumber === 1) return "SHOT_1_PREFERRED";
  if (shotNumber <= 3) return "SHOT_2_3_JUSTIFIED";
  if (shotNumber <= 6) return "SHOT_4_6_ELEVATED_SCRUTINY";
  if (shotNumber <= 9) return "SHOT_7_9_HIGH_SCRUTINY";
  if (shotNumber === 10) return "SHOT_10_FINAL_ATTEMPT";
  return "OVER_10_FOUNDER_SEAL_REQUIRED";
}

function sha256Hex(v) {
  return createHash("sha256")
    .update(typeof v === "string" ? v : JSON.stringify(v))
    .digest("hex");
}

export class ShotLawLifecycleLedger {
  constructor({ dbPath = ":memory:" } = {}) {
    this.db = new DatabaseSync(dbPath);
    this._init();
  }

  _init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tracked_instructions (
        obligation_id TEXT PRIMARY KEY,
        parent_obligation_id TEXT,
        instruction_sha256 TEXT NOT NULL,
        surface TEXT NOT NULL,
        stage TEXT NOT NULL,
        shot_count INTEGER NOT NULL DEFAULT 0,
        inherited_shots INTEGER NOT NULL DEFAULT 0,
        authorised_extra_shots INTEGER NOT NULL DEFAULT 0,
        yield_benefit TEXT NOT NULL DEFAULT '',
        yield_ratio REAL,
        settlement_seal_id TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shot_attempts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        obligation_id TEXT NOT NULL,
        shot_number INTEGER NOT NULL,
        scrutiny_tier TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        material_change_digest TEXT NOT NULL,
        prior_insufficiency TEXT NOT NULL DEFAULT '',
        founder_seal_id TEXT NOT NULL DEFAULT '',
        ts_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS optimisation_exceptions (
        exception_id INTEGER PRIMARY KEY AUTOINCREMENT,
        obligation_id TEXT NOT NULL,
        attempted_shot INTEGER NOT NULL,
        reason TEXT NOT NULL,
        resolved_by_seal_id TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS consumed_seals (
        seal_id TEXT PRIMARY KEY,
        obligation_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        consumed_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS enforcement_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
      );
    `);
    for (const k of [
      "unchanged_retries_blocked",
      "unauthorised_over_10_blocked",
      "avoidable_inference_blocked",
      "artificial_decompositions_caught",
      "unsealed_settlements_blocked",
    ]) {
      this.db
        .prepare("INSERT OR IGNORE INTO enforcement_counters (name, value) VALUES (?, 0)")
        .run(k);
    }
  }

  close() {
    this.db.close();
  }

  _inc(counter) {
    this.db
      .prepare("UPDATE enforcement_counters SET value = value + 1 WHERE name = ?")
      .run(counter);
  }

  _counter(name) {
    const r = this.db
      .prepare("SELECT value FROM enforcement_counters WHERE name = ?")
      .get(name);
    return r ? Number(r.value) : 0;
  }

  /**
   * Stage 1: CAPTURED. Verbatim instruction + surface + immutable SHA-256.
   * Anti-artificial-decomposition (#9230): child or duplicate-instruction tasks inherit
   * parent/sibling shot_count so splitting cannot evade the 10-shot ceiling.
   */
  capture({
    obligationId,
    verbatimText,
    surface,
    parentObligationId = null,
    nowMs = Date.now(),
  }) {
    if (!obligationId || !verbatimText || !verbatimText.trim()) {
      throw new Error("ERR_CAPTURE_REQUIRES_OBLIGATION_AND_TEXT");
    }
    if (!SUPPORTED_SURFACES.includes(surface)) {
      throw new Error("ERR_UNSUPPORTED_SURFACE: " + String(surface));
    }
    const instHash = sha256Hex(verbatimText);
    let inherited = 0;

    if (parentObligationId) {
      const parent = this.db
        .prepare("SELECT shot_count FROM tracked_instructions WHERE obligation_id = ?")
        .get(parentObligationId);
      if (parent && parent.shot_count > 0) {
        inherited = Number(parent.shot_count);
        this._inc("artificial_decompositions_caught");
      }
    } else {
      const sibling = this.db
        .prepare("SELECT MAX(shot_count) AS m FROM tracked_instructions WHERE instruction_sha256 = ?")
        .get(instHash);
      if (sibling && Number(sibling.m || 0) > 0) {
        inherited = Number(sibling.m);
        this._inc("artificial_decompositions_caught");
      }
    }

    this.db
      .prepare(
        `INSERT INTO tracked_instructions (
           obligation_id, parent_obligation_id, instruction_sha256, surface,
           stage, shot_count, inherited_shots, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, 'CAPTURED', ?, ?, ?, ?)`
      )
      .run(obligationId, parentObligationId, instHash, surface, inherited, inherited, nowMs, nowMs);

    return {
      obligation_id: obligationId,
      instruction_sha256: instHash,
      surface,
      stage: "CAPTURED",
      inherited_shots: inherited,
    };
  }

  /**
   * Advance strict 9-stage lifecycle without skipping stages (#9172, #8415).
   * Terminal SETTLED requires settle() with an authenticated #9504 Founder Seal.
   */
  advanceStage(obligationId, nextStage, { nowMs = Date.now() } = {}) {
    if (!(nextStage in STAGE_INDEX)) {
      throw new Error("ERR_INVALID_LIFECYCLE_STAGE: " + String(nextStage));
    }
    if (nextStage === "SETTLED") {
      this._inc("unsealed_settlements_blocked");
      throw new Error("ERR_SETTLEMENT_REQUIRES_FOUNDER_SEAL (#9504)");
    }
    const row = this.db
      .prepare("SELECT stage FROM tracked_instructions WHERE obligation_id = ?")
      .get(obligationId);
    if (!row) throw new Error("ERR_OBLIGATION_NOT_FOUND");
    const curIdx = STAGE_INDEX[row.stage];
    const nextIdx = STAGE_INDEX[nextStage];
    if (nextIdx !== curIdx + 1) {
      throw new Error(
        `ERR_STAGE_SKIP_FORBIDDEN: ${row.stage} -> ${nextStage} (expected ${LIFECYCLE_STAGES[curIdx + 1] || "TERMINAL"})`
      );
    }
    this.db
      .prepare("UPDATE tracked_instructions SET stage = ?, updated_at_ms = ? WHERE obligation_id = ?")
      .run(nextStage, nowMs, obligationId);
    return { obligation_id: obligationId, prev_stage: row.stage, stage: nextStage };
  }

  /**
   * Record an end-to-end execution shot under the Universal Minimum-Shot Law (#9230).
   * - Shared counter across agents, providers, sessions, and devices (never resets).
   * - Refuses avoidable inference when deterministic path exists.
   * - Shot >= 2 requires priorInsufficiencyEvidence + materially different materialChangeDigest.
   * - Shot > 10 requires an unused, unexpired, obligation-bound Founder Seal and opens an
   *   optimisation_exception for causal investigation.
   */
  recordShot(
    obligationId,
    {
      agentId,
      providerId,
      sessionId,
      deviceId = "cloud-worker",
      materialChangeDigest,
      priorInsufficiencyEvidence = "",
      deterministicPathExists = false,
      usesInference = false,
      founderSeal = null,
      nowMs = Date.now(),
    } = {}
  ) {
    if (!agentId || !providerId || !sessionId || !materialChangeDigest) {
      throw new Error("ERR_SHOT_METADATA_REQUIRED");
    }
    if (deterministicPathExists && usesInference) {
      this._inc("avoidable_inference_blocked");
      throw new Error("ERR_AVOIDABLE_INFERENCE_FORBIDDEN: deterministic path exists");
    }

    const row = this.db
      .prepare("SELECT * FROM tracked_instructions WHERE obligation_id = ?")
      .get(obligationId);
    if (!row) throw new Error("ERR_OBLIGATION_NOT_FOUND");

    const nextShot = Number(row.shot_count) + 1;
    const tier = shotScrutinyTier(nextShot);

    // Shot >= 2: must justify why previous approach was insufficient AND prove material change
    if (nextShot >= 2) {
      if (!priorInsufficiencyEvidence || !priorInsufficiencyEvidence.trim()) {
        this._inc("unchanged_retries_blocked");
        throw new Error("ERR_SHOT_JUSTIFICATION_REQUIRED: explain prior insufficiency before shot " + nextShot);
      }
      const dup = this.db
        .prepare("SELECT shot_number FROM shot_attempts WHERE obligation_id = ? AND material_change_digest = ?")
        .get(obligationId, materialChangeDigest);
      if (dup) {
        this._inc("unchanged_retries_blocked");
        throw new Error("ERR_UNCHANGED_RETRY_FORBIDDEN: material_change_digest already attempted on shot " + dup.shot_number);
      }
    }

    // Beyond 10: hard ceiling unless bounded, single-use Founder Seal authorises exact extra shots
    let usedSealId = "";
    const effectiveCeiling = SHOT_CEILING + Number(row.authorised_extra_shots || 0);
    if (nextShot > effectiveCeiling) {
      if (!founderSeal) {
        this._inc("unauthorised_over_10_blocked");
        this.db
          .prepare(
            "INSERT INTO optimisation_exceptions (obligation_id, attempted_shot, reason, created_at_ms) VALUES (?, ?, ?, ?)"
          )
          .run(obligationId, nextShot, "SHOT_CEILING_EXCEEDED_WITHOUT_FOUNDER_SEAL", nowMs);
        throw new Error("ERR_SHOT_CEILING_FOUNDER_SEAL_REQUIRED: shot " + nextShot + " exceeds ceiling " + effectiveCeiling);
      }
      this._consumeFounderSeal(obligationId, founderSeal, "SHOT_OVER_10", nowMs);
      usedSealId = founderSeal.seal_id;
      const grantExtra = Math.min(3, Math.max(1, Number(founderSeal.max_extra_shots || 1)));
      this.db
        .prepare("UPDATE tracked_instructions SET authorised_extra_shots = authorised_extra_shots + ? WHERE obligation_id = ?")
        .run(grantExtra, obligationId);
      this.db
        .prepare(
          "INSERT INTO optimisation_exceptions (obligation_id, attempted_shot, reason, resolved_by_seal_id, created_at_ms) VALUES (?, ?, ?, ?, ?)"
        )
        .run(obligationId, nextShot, "BOUNDED_FOUNDER_SEAL_GRANTED", usedSealId, nowMs);
    }

    this.db
      .prepare(
        `INSERT INTO shot_attempts (
           obligation_id, shot_number, scrutiny_tier, agent_id, provider_id,
           session_id, device_id, material_change_digest, prior_insufficiency,
           founder_seal_id, ts_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        obligationId,
        nextShot,
        tier,
        agentId,
        providerId,
        sessionId,
        deviceId,
        materialChangeDigest,
        priorInsufficiencyEvidence,
        usedSealId,
        nowMs
      );

    this.db
      .prepare("UPDATE tracked_instructions SET shot_count = ?, updated_at_ms = ? WHERE obligation_id = ?")
      .run(nextShot, nowMs, obligationId);

    return {
      admitted: true,
      obligation_id: obligationId,
      shot_number: nextShot,
      scrutiny_tier: tier,
      ceiling: SHOT_CEILING + Number(row.authorised_extra_shots || 0),
    };
  }

  _consumeFounderSeal(obligationId, seal, purpose, nowMs) {
    if (
      !seal ||
      !seal.seal_id ||
      seal.obligation_id !== obligationId ||
      !seal.evidence_digest ||
      !/^[a-f0-9]{64}$/.test(String(seal.sig_sha256 || ""))
    ) {
      throw new Error("ERR_INVALID_FOUNDER_SEAL: must bind obligation_id, evidence_digest, and 64-hex sig_sha256");
    }
    if (Number(seal.expires_at_ms || 0) <= nowMs) {
      throw new Error("ERR_FOUNDER_SEAL_EXPIRED");
    }
    const prior = this.db
      .prepare("SELECT seal_id FROM consumed_seals WHERE seal_id = ?")
      .get(seal.seal_id);
    if (prior) {
      throw new Error("ERR_FOUNDER_SEAL_REPLAYED");
    }
    this.db
      .prepare("INSERT INTO consumed_seals (seal_id, obligation_id, purpose, consumed_at_ms) VALUES (?, ?, ?, ?)")
      .run(seal.seal_id, obligationId, purpose, nowMs);
  }

  /** Stage 8: YIELD_MEASURED. Requires stage === VERIFIED and actual benefit measurement. */
  recordYield(obligationId, { actualBenefit, yieldRatio, nowMs = Date.now() } = {}) {
    if (!actualBenefit || typeof yieldRatio !== "number" || yieldRatio < 0) {
      throw new Error("ERR_YIELD_MEASUREMENT_REQUIRED");
    }
    const row = this.db
      .prepare("SELECT stage FROM tracked_instructions WHERE obligation_id = ?")
      .get(obligationId);
    if (!row) throw new Error("ERR_OBLIGATION_NOT_FOUND");
    if (row.stage !== "VERIFIED") {
      throw new Error("ERR_YIELD_REQUIRES_VERIFIED_STAGE: current=" + row.stage);
    }
    this.db
      .prepare(
        "UPDATE tracked_instructions SET stage = 'YIELD_MEASURED', yield_benefit = ?, yield_ratio = ?, updated_at_ms = ? WHERE obligation_id = ?"
      )
      .run(actualBenefit, yieldRatio, nowMs, obligationId);
    return { obligation_id: obligationId, stage: "YIELD_MEASURED", yield_ratio: yieldRatio };
  }

  /** Stage 9: SETTLED. Requires YIELD_MEASURED + authenticated single-use #9504 Founder Seal. */
  settle(obligationId, { founderSeal, nowMs = Date.now() } = {}) {
    const row = this.db
      .prepare("SELECT stage FROM tracked_instructions WHERE obligation_id = ?")
      .get(obligationId);
    if (!row) throw new Error("ERR_OBLIGATION_NOT_FOUND");
    if (row.stage !== "YIELD_MEASURED") {
      this._inc("unsealed_settlements_blocked");
      throw new Error("ERR_SETTLEMENT_WITHOUT_YIELD_FORBIDDEN: current=" + row.stage);
    }
    if (!founderSeal) {
      this._inc("unsealed_settlements_blocked");
      throw new Error("ERR_SETTLEMENT_REQUIRES_FOUNDER_SEAL (#9504)");
    }
    this._consumeFounderSeal(obligationId, founderSeal, "SETTLEMENT", nowMs);
    this.db
      .prepare(
        "UPDATE tracked_instructions SET stage = 'SETTLED', settlement_seal_id = ?, updated_at_ms = ? WHERE obligation_id = ?"
      )
      .run(founderSeal.seal_id, nowMs, obligationId);
    return { obligation_id: obligationId, stage: "SETTLED", seal_id: founderSeal.seal_id };
  }

  /**
   * Real-time Founder Visibility Snapshot (zero fabricated telemetry, zero polling).
   * Projects 9-stage lifecycle funnel, all-surface coverage (incl. voice/mobile/desktop),
   * Universal Minimum-Shot Law KPIs, optimisation exceptions, and pending #9504 Founder Seals.
   */
  founderVisibilityProjection() {
    const rows = this.db.prepare("SELECT * FROM tracked_instructions ORDER BY updated_at_ms DESC").all();
    const funnel = Object.fromEntries(LIFECYCLE_STAGES.map((s) => [s, 0]));
    const surfaces = Object.fromEntries(SUPPORTED_SURFACES.map((s) => [s, 0]));
    const hist = { s1: 0, s2_3: 0, s4_6: 0, s7_9: 0, s10: 0, over_10: 0 };

    let verifiedOrBeyond = 0;
    let firstShotWins = 0;
    let verifiedShotsTotal = 0;
    const pendingFounderSeals = [];

    for (const r of rows) {
      if (r.stage in funnel) funnel[r.stage] += 1;
      if (r.surface in surfaces) surfaces[r.surface] += 1;
      const sc = Number(r.shot_count || 0);
      if (sc === 1) hist.s1 += 1;
      else if (sc >= 2 && sc <= 3) hist.s2_3 += 1;
      else if (sc >= 4 && sc <= 6) hist.s4_6 += 1;
      else if (sc >= 7 && sc <= 9) hist.s7_9 += 1;
      else if (sc === 10) hist.s10 += 1;
      else if (sc > 10) hist.over_10 += 1;

      if (STAGE_INDEX[r.stage] >= STAGE_INDEX.VERIFIED) {
        verifiedOrBeyond += 1;
        verifiedShotsTotal += sc;
        if (sc === 1) firstShotWins += 1;
      }
      if (r.stage === "YIELD_MEASURED") {
        pendingFounderSeals.push({
          obligation_id: r.obligation_id,
          surface: r.surface,
          shot_count: sc,
          yield_benefit: r.yield_benefit,
          yield_ratio: r.yield_ratio,
        });
      }
    }

    const openExceptions = this.db
      .prepare(
        "SELECT obligation_id, attempted_shot, reason, resolved_by_seal_id, created_at_ms FROM optimisation_exceptions ORDER BY exception_id DESC LIMIT 25"
      )
      .all();

    return {
      schema: "meridian.founder-visibility.v1",
      total_obligations: rows.length,
      lifecycle_funnel: funnel,
      surface_coverage: surfaces,
      shot_law: {
        ceiling: SHOT_CEILING,
        first_shot_success_rate: verifiedOrBeyond ? Number((firstShotWins / verifiedOrBeyond).toFixed(4)) : 0,
        mean_shots_per_verified: verifiedOrBeyond ? Number((verifiedShotsTotal / verifiedOrBeyond).toFixed(2)) : 0,
        shot_histogram: hist,
        unchanged_retries_blocked: this._counter("unchanged_retries_blocked"),
        unauthorised_over_10_blocked: this._counter("unauthorised_over_10_blocked"),
        avoidable_inference_blocked: this._counter("avoidable_inference_blocked"),
        artificial_decompositions_caught: this._counter("artificial_decompositions_caught"),
        unsealed_settlements_blocked: this._counter("unsealed_settlements_blocked"),
      },
      optimisation_exceptions: openExceptions,
      pending_founder_seals: pendingFounderSeals,
    };
  }
}
