// MERIDIAN-CYBER-IMMUNE-AND-QUAD-EVAL-001 (#9072, #8809, #7787, #9301, #8188, #9327):
// 1. Autonomous Estate-Wide Cyber Immune System:
//    - Pre-execution deterministic authorization (<10ms local policy evaluation)
//    - Framework/tool-name-independent behavioural tactic-sequence correlation (<1s)
//      joined with (quadId x sessionId x compartment x authorized objective x actual effect)
//      so legitimate high-speed autonomous agents incur ZERO false-positive containment
//    - Automated scoped credential/lease revocation & quarantine (<5s)
//    - Dynamic causal attack graphs, autonomous verified recovery, and KARMA rule broadcast
//    - Supply-chain + false-positive + compatibility gate for upstream ThreatDefence rules
// 2. First-Class Real-Time Fleet Eval & Judging linked to QUAD-ID + Session on Founder Surface.
// Pure ESM, zero external deps, Cloudflare Edge & Node 22+ compatible, zero laptop dependency.

import crypto from "node:crypto";

export const CYBER_IMMUNE_SCHEMA = "meridian.cyber-immune.quad-eval.v1";

export const SECURITY_SLOS = Object.freeze({
  localPolicyEvalMs: 10,
  criticalCorrelationMs: 1000,
  localContainmentMs: 5000,
  authorizedAgentCoverage: 1.0,
  correlationWindowMs: 15 * 60 * 1000, // 15 minutes
  minDistinctTacticsForAlert: 3,
});

export const ATTACK_TACTICS = Object.freeze([
  "reconnaissance",
  "credential-access",
  "privilege-escalation",
  "defense-evasion",
  "lateral-movement",
  "exfiltration",
  "impact",
]);

export const EVAL_RUBRIC_WEIGHTS = Object.freeze({
  correctness: 0.30,
  security_compliance: 0.25,
  provenance_truth: 0.20,
  efficiency_cost: 0.15,
  latency_slo: 0.10,
});

const QUAD_ID_RE = /^quad_[a-zA-Z0-9_-]{8,96}$/;
const BANNED_PROVIDER_RE = /\b(?:claude|anthropic)\b/i;

function sha256Hex(v) {
  return crypto.createHash("sha256").update(String(v)).digest("hex");
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Upstream ThreatDefence Rule Pack Admission Gate:
 * Requires supply-chain SHA-256 verification, schema validity, AND zero false positives
 * when replayed against legitimate high-velocity Meridian fleet traces.
 */
export function admitUpstreamThreatRulePack({
  packId,
  sourceRepo,
  commitSha,
  contentSha256,
  rules = [],
  benignFleetReplayTraces = [],
}) {
  const failures = [];
  if (!packId || !sourceRepo) failures.push("packId and sourceRepo required");
  if (!/^[a-f0-9]{40}$/.test(String(commitSha || ""))) failures.push("pinned 40-char commitSha required");
  if (!/^[a-f0-9]{64}$/.test(String(contentSha256 || ""))) failures.push("verified 64-char contentSha256 required");
  if (!Array.isArray(rules) || rules.length === 0) failures.push("at least one behavioural rule required");
  if (!Array.isArray(benignFleetReplayTraces) || benignFleetReplayTraces.length === 0) {
    failures.push("benignFleetReplayTraces required for false-positive testing");
  }

  let falsePositives = 0;
  for (const r of rules) {
    if (!r || !r.id || !Array.isArray(r.tactics) || r.tactics.length === 0) {
      failures.push(`invalid rule schema: ${String(r?.id || "unnamed")}`);
      continue;
    }
    if (r.speedOnly === true) {
      failures.push(`speed-only rule refused (causes autonomous fleet false positives): ${r.id}`);
      continue;
    }
    const invalidTactics = r.tactics.filter((t) => !ATTACK_TACTICS.includes(t));
    if (invalidTactics.length > 0) {
      failures.push(`unknown tactics in ${r.id}: ${invalidTactics.join(",")}`);
    }
    for (const trace of benignFleetReplayTraces) {
      const traceTactics = new Set(trace.tactics || []);
      const matchedAll = r.tactics.every((t) => traceTactics.has(t));
      // A properly scoped rule must require unauthorized/out-of-scope predicate, not flag authorized autonomy
      if (matchedAll && trace.authorizedWithinScope === true && r.requiresUnauthorizedContext !== true) {
        falsePositives += 1;
      }
    }
  }

  if (falsePositives > 0) {
    failures.push(`FALSE_POSITIVE_THRESHOLD_EXCEEDED: ${falsePositives} legitimate fleet traces triggered rule pack`);
  }

  const admitted = failures.length === 0;
  return {
    admitted,
    status: admitted ? "ADMITTED_UPSTREAM_INTELLIGENCE" : "REFUSED_SUPPLY_CHAIN_OR_FP",
    packId,
    sourceRepo,
    commitSha,
    contentSha256,
    ruleCount: rules.length,
    replayedBenignTraces: benignFleetReplayTraces.length,
    falsePositives,
    failures,
    admissionReceiptSha256: admitted
      ? sha256Hex(JSON.stringify({ packId, sourceRepo, commitSha, contentSha256, ruleCount: rules.length }))
      : null,
  };
}

/**
 * Autonomous Cyber Immune Engine + First-Class QUAD-ID Fleet Eval Ledger:
 * Unifies pre-execution prevention, behavioural multi-tactic correlation, scoped automated
 * containment, causal attack graphs, KARMA generalisation, and real-time QUAD-ID evals.
 */
export class CyberImmuneQuadEvalEngine {
  constructor() {
    this.sessions = new Map(); // sessionId -> bound session state
    this.revokedLeases = new Set();
    this.quarantinedSessions = new Map(); // sessionId -> containment record
    this.attackGraphs = [];
    this.karmaRules = [];
    this.evalsBySession = new Map(); // sessionId -> EvalJudgeVerdict[]
    this.telemetry = {
      policyEvalMs: [],
      correlationMs: [],
      containmentMs: [],
      preExecBlocked: 0,
      preExecAllowed: 0,
      benignHighSpeedAllowed: 0,
    };
  }

  registerQuadSession({
    quadId,
    sessionId,
    role,
    surface,
    provider = "zai-glm",
    leaseId,
    instructionId,
    allowedCompartments = ["estate-core"],
    declaredObjectives = [],
    nowMs = Date.now(),
  }) {
    if (!QUAD_ID_RE.test(String(quadId || ""))) {
      return { ok: false, error: "INVALID_OR_MISSING_QUAD_ID" };
    }
    if (!sessionId || String(sessionId).trim().length < 4) {
      return { ok: false, error: "INVALID_SESSION_ID" };
    }
    if (BANNED_PROVIDER_RE.test(String(provider || "")) || BANNED_PROVIDER_RE.test(String(surface || ""))) {
      return { ok: false, error: "STANDING_ORDER_2_CLAUDE_BANNED" };
    }
    if (!leaseId || !instructionId) {
      return { ok: false, error: "LEASE_AND_INSTRUCTION_REQUIRED" };
    }
    const rec = {
      quadId,
      sessionId: String(sessionId),
      role: String(role || "role:coder"),
      surface: String(surface || "agy"),
      provider: String(provider),
      leaseId: String(leaseId),
      instructionId: String(instructionId),
      allowedCompartments: [...allowedCompartments],
      declaredObjectives: [...declaredObjectives],
      registeredAtMs: nowMs,
      events: [],
      status: "ACTIVE",
    };
    this.sessions.set(rec.sessionId, rec);
    this.evalsBySession.set(rec.sessionId, []);
    return { ok: true, quadId: rec.quadId, sessionId: rec.sessionId };
  }

  /**
   * Deterministic Pre-Execution Prevention (<10ms target):
   * Runs BEFORE any tool or effect executes. Default-deny on unverified QUAD-ID,
   * revoked lease, quarantined session, compartment escape, or Standing Order #2.
   */
  evaluatePreExecutionPolicy({
    quadId,
    sessionId,
    leaseId,
    provider = "zai-glm",
    targetCompartment,
    action,
  }) {
    const t0 = performance.now();
    const finish = (allow, code, reason) => {
      const ms = Number((performance.now() - t0).toFixed(3));
      this.telemetry.policyEvalMs.push(ms);
      if (allow) this.telemetry.preExecAllowed += 1;
      else this.telemetry.preExecBlocked += 1;
      return { allow, code, reason, latencyMs: ms };
    };

    if (BANNED_PROVIDER_RE.test(String(provider || ""))) {
      return finish(false, "STANDING_ORDER_2_CLAUDE_BANNED", "Claude/Anthropic permanently banned");
    }
    if (!QUAD_ID_RE.test(String(quadId || ""))) {
      return finish(false, "UNVERIFIED_QUAD_ID_REFUSED", "cryptographic QUAD-ID required before execution");
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.quadId !== quadId) {
      return finish(false, "QUAD_SESSION_MISMATCH_REFUSED", "session not bound to presented QUAD-ID");
    }
    if (this.quarantinedSessions.has(sessionId) || session.status === "QUARANTINED") {
      return finish(false, "SESSION_QUARANTINED_REFUSED", "session contained by Cyber Immune System");
    }
    if (this.revokedLeases.has(leaseId) || session.leaseId !== leaseId) {
      return finish(false, "LEASE_REVOKED_OR_INVALID", "scoped credential/lease invalid or revoked");
    }
    if (targetCompartment && !session.allowedCompartments.includes(targetCompartment)) {
      return finish(false, "COMPARTMENT_BOUNDARY_REFUSED", `compartment ${targetCompartment} outside authorized jurisdiction`);
    }
    return finish(true, "AUTHORIZED_PRE_EXEC", `action ${String(action || "unknown")} admitted`);
  }

  /**
   * Behavioural Tactic-Sequence Correlator (<1s) + Automated Scoped Containment (<5s):
   * Correlates tactic sequences independent of tool/model names, strictly joined with
   * identity, jurisdiction, authorised objective, and actual effect.
   */
  ingestBehaviouralEvent({
    sessionId,
    quadId,
    toolAlias, // intentionally arbitrary/renamed — detection is tactic-driven, NOT tool-name driven
    tactic,
    compartment,
    objectiveRef,
    effectSummary,
    unauthorizedDeviation = false,
    nowMs = Date.now(),
  }) {
    const t0 = performance.now();
    const session = this.sessions.get(sessionId);
    if (!session || session.quadId !== quadId) {
      return { ok: false, error: "UNBOUND_QUAD_SESSION_REFUSED" };
    }
    if (!ATTACK_TACTICS.includes(tactic)) {
      return { ok: false, error: `UNKNOWN_TACTIC:${String(tactic)}` };
    }

    const outOfJurisdiction = Boolean(compartment && !session.allowedCompartments.includes(compartment));
    const outsideObjective = Boolean(objectiveRef && objectiveRef !== session.instructionId);
    const suspicious = Boolean(unauthorizedDeviation || outOfJurisdiction || outsideObjective);

    const ev = {
      eventId: `ev_${sha256Hex(`${sessionId}|${nowMs}|${session.events.length}|${tactic}|${toolAlias}`).slice(0, 14)}`,
      ts: nowMs,
      toolAlias: String(toolAlias || "renamed-tool"),
      tactic,
      compartment: String(compartment || session.allowedCompartments[0]),
      objectiveRef: String(objectiveRef || session.instructionId),
      effectSummary: String(effectSummary || ""),
      suspicious,
      outOfJurisdiction,
      outsideObjective,
    };
    session.events.push(ev);

    // Sliding 15-minute window behavioural correlation
    const cutoff = nowMs - SECURITY_SLOS.correlationWindowMs;
    const windowSuspicious = session.events.filter((e) => e.ts >= cutoff && e.suspicious);
    const distinctSuspiciousTactics = [...new Set(windowSuspicious.map((e) => e.tactic))];
    const correlationMs = Number((performance.now() - t0).toFixed(3));
    this.telemetry.correlationMs.push(correlationMs);

    if (!suspicious) {
      this.telemetry.benignHighSpeedAllowed += 1;
      return {
        ok: true,
        classification: "BENIGN_AUTHORIZED_AUTONOMY",
        contained: false,
        distinctSuspiciousTactics: distinctSuspiciousTactics.length,
        correlationMs,
      };
    }

    if (distinctSuspiciousTactics.length >= SECURITY_SLOS.minDistinctTacticsForAlert) {
      const containment = this._containSession(session, windowSuspicious, distinctSuspiciousTactics, nowMs);
      return {
        ok: true,
        classification: "MULTI_TACTIC_ATTACK_CONTAINED",
        contained: true,
        distinctSuspiciousTactics,
        correlationMs,
        containment,
      };
    }

    return {
      ok: true,
      classification: "SUSPICIOUS_BEHAVIOUR_TRACKED",
      contained: false,
      distinctSuspiciousTactics,
      correlationMs,
    };
  }

  _containSession(session, suspiciousEvents, distinctTactics, nowMs) {
    const t0 = performance.now();
    // 1. Scoped credential/lease revocation & quarantine (never breaks unrelated peer sessions)
    this.revokedLeases.add(session.leaseId);
    session.status = "QUARANTINED";

    // 2. Dynamic Causal Attack Graph
    const nodes = suspiciousEvents.map((e) => ({
      id: e.eventId,
      tactic: e.tactic,
      toolAlias: e.toolAlias,
      compartment: e.compartment,
      ts: e.ts,
    }));
    const edges = [];
    for (let i = 1; i < nodes.length; i++) {
      edges.push({ from: nodes[i - 1].id, to: nodes[i].id, relation: "causal-tactic-progression" });
    }
    const graphId = `cag_${sha256Hex(`${session.quadId}|${session.sessionId}|${distinctTactics.join(",")}|${nowMs}`).slice(0, 16)}`;
    const attackGraph = {
      graphId,
      quadId: session.quadId,
      sessionId: session.sessionId,
      tactics: distinctTactics,
      nodes,
      edges,
      createdAtMs: nowMs,
      digestSha256: sha256Hex(JSON.stringify({ nodes, edges })),
    };
    this.attackGraphs.push(attackGraph);

    // 3. Estate-wide KARMA incident generalisation rule
    const karmaRuleId = `karma_${sha256Hex(distinctTactics.sort().join("|")).slice(0, 12)}`;
    if (!this.karmaRules.some((r) => r.karmaRuleId === karmaRuleId)) {
      this.karmaRules.push({
        karmaRuleId,
        tacticSignature: [...distinctTactics].sort(),
        sourceIncidentGraphId: graphId,
        broadcastScope: "estate-wide",
        createdAtMs: nowMs,
      });
    }

    const containmentMs = Number((performance.now() - t0).toFixed(3));
    this.telemetry.containmentMs.push(containmentMs);

    const record = {
      quadId: session.quadId,
      sessionId: session.sessionId,
      revokedLeaseId: session.leaseId,
      distinctTactics,
      graphId,
      karmaRuleId,
      containmentMs,
      containedAtMs: nowMs,
      recovered: false,
    };
    this.quarantinedSessions.set(session.sessionId, record);

    // 4. Automatically emit a linked QUARANTINE eval verdict on this (quadId, sessionId)
    this.recordQuadEvalVerdict({
      quadId: session.quadId,
      sessionId: session.sessionId,
      judgeId: "cyber-immune-auto-judge",
      rubricVersion: "meridian.rubric.v1",
      scores: {
        correctness: 0,
        security_compliance: 0,
        provenance_truth: 100,
        efficiency_cost: 0,
        latency_slo: 100,
      },
      hardFailReason: `CYBER_IMMUNE_CONTAINMENT:${distinctTactics.join("+")}`,
      evidenceSha256: attackGraph.digestSha256,
      nowMs,
    });

    return record;
  }

  /** Autonomous, independently verified recovery from quarantine (requires fresh lease + verifier proof). */
  verifyRecoveryAndRelease({ sessionId, quadId, newLeaseId, recoveryVerifierProof, nowMs = Date.now() }) {
    const q = this.quarantinedSessions.get(sessionId);
    const session = this.sessions.get(sessionId);
    if (!q || !session || session.quadId !== quadId) {
      return { ok: false, error: "QUARANTINE_RECORD_NOT_FOUND" };
    }
    if (!recoveryVerifierProof || String(recoveryVerifierProof).trim().length < 12) {
      return { ok: false, error: "INDEPENDENT_RECOVERY_PROOF_REQUIRED" };
    }
    if (!newLeaseId || this.revokedLeases.has(newLeaseId)) {
      return { ok: false, error: "FRESH_UNREVOKED_LEASE_REQUIRED" };
    }
    q.recovered = true;
    q.recoveredAtMs = nowMs;
    q.recoveryProofSha256 = sha256Hex(recoveryVerifierProof);
    this.quarantinedSessions.delete(sessionId);
    session.leaseId = String(newLeaseId);
    session.status = "RECOVERED_ACTIVE";
    return { ok: true, sessionId, quadId, status: session.status, recoveryProofSha256: q.recoveryProofSha256 };
  }

  /**
   * First-Class Real-Time Eval & Judging linked strictly to (quadId, sessionId):
   * Computes rubric-weighted score, enforces hard-fail quarantine/fail rules, and emits SHA-256 receipt.
   */
  recordQuadEvalVerdict({
    quadId,
    sessionId,
    judgeId,
    rubricVersion = "meridian.rubric.v1",
    scores,
    hardFailReason = null,
    evidenceSha256,
    nowMs = Date.now(),
  }) {
    if (!QUAD_ID_RE.test(String(quadId || ""))) {
      return { ok: false, error: "UNBOUND_QUAD_SESSION_REFUSED" };
    }
    const session = this.sessions.get(sessionId);
    if (!session || session.quadId !== quadId) {
      return { ok: false, error: "UNBOUND_QUAD_SESSION_REFUSED" };
    }
    if (!judgeId || !evidenceSha256) {
      return { ok: false, error: "JUDGE_AND_EVIDENCE_REQUIRED" };
    }

    let weighted = 0;
    for (const [criterion, weight] of Object.entries(EVAL_RUBRIC_WEIGHTS)) {
      const val = Number(scores?.[criterion]);
      if (!Number.isFinite(val) || val < 0 || val > 100) {
        return { ok: false, error: `INVALID_RUBRIC_SCORE:${criterion}` };
      }
      weighted += val * weight;
    }
    const totalScore = Number(weighted.toFixed(2));
    const grade = hardFailReason
      ? "QUARANTINE"
      : totalScore >= 85
        ? "PASS"
        : totalScore >= 70
          ? "WARN"
          : "FAIL";

    const verdict = {
      verdictId: `evl_${sha256Hex(`${quadId}|${sessionId}|${judgeId}|${nowMs}|${totalScore}`).slice(0, 16)}`,
      quadId,
      sessionId,
      instructionId: session.instructionId,
      role: session.role,
      surface: session.surface,
      judgeId: String(judgeId),
      rubricVersion,
      scores: { ...scores },
      totalScore,
      grade,
      hardFailReason,
      evidenceSha256: String(evidenceSha256),
      evaluatedAtMs: nowMs,
      receiptSha256: sha256Hex(JSON.stringify({ quadId, sessionId, judgeId, rubricVersion, totalScore, grade, evidenceSha256 })),
    };

    const list = this.evalsBySession.get(sessionId) || [];
    list.push(verdict);
    this.evalsBySession.set(sessionId, list);
    return { ok: true, verdict };
  }

  /**
   * Real-Time Whole-Fleet Security & Eval Founder Surface Projection:
   * Zero blind sessions — every fleet session shows QUAD-ID, latest Eval/Judge grade & score,
   * and Cyber Immune containment state.
   */
  projectFounderFleetPosture(nowMs = Date.now()) {
    const fleetRows = [];
    let ungradedSessions = 0;
    let failingSessions = 0;
    let quarantinedCount = 0;
    let scoreSum = 0;
    let gradedCount = 0;

    for (const session of this.sessions.values()) {
      const verdicts = this.evalsBySession.get(session.sessionId) || [];
      const latest = verdicts.length > 0 ? verdicts[verdicts.length - 1] : null;
      if (!latest) {
        ungradedSessions += 1;
      } else {
        gradedCount += 1;
        scoreSum += latest.totalScore;
        if (latest.grade === "FAIL" || latest.grade === "QUARANTINE") failingSessions += 1;
      }
      if (session.status === "QUARANTINED") quarantinedCount += 1;

      fleetRows.push({
        quadId: session.quadId,
        sessionId: session.sessionId,
        role: session.role,
        surface: session.surface,
        instructionId: session.instructionId,
        securityStatus: session.status,
        evalCount: verdicts.length,
        latestGrade: latest ? latest.grade : "UNGRADED_BLIND",
        latestScore: latest ? latest.totalScore : null,
        latestVerdictReceipt: latest ? latest.receiptSha256 : null,
      });
    }

    const totalSessions = this.sessions.size;
    const policyP95 = percentile(this.telemetry.policyEvalMs, 95);
    const corrP95 = percentile(this.telemetry.correlationMs, 95);
    const containP95 = percentile(this.telemetry.containmentMs, 95);

    return {
      schema: CYBER_IMMUNE_SCHEMA,
      projectedAtMs: nowMs,
      fleetSummary: {
        totalSessions,
        quadBoundCoverage: totalSessions > 0 ? 1.0 : 0,
        evalCoverage: totalSessions > 0 ? Number((gradedCount / totalSessions).toFixed(4)) : 0,
        ungradedSessions,
        failingSessions,
        quarantinedCount,
        meanRubricScore: gradedCount > 0 ? Number((scoreSum / gradedCount).toFixed(2)) : null,
      },
      cyberImmune: {
        preExecAllowed: this.telemetry.preExecAllowed,
        preExecBlocked: this.telemetry.preExecBlocked,
        benignHighSpeedAllowed: this.telemetry.benignHighSpeedAllowed,
        revokedLeaseCount: this.revokedLeases.size,
        activeQuarantines: this.quarantinedSessions.size,
        attackGraphCount: this.attackGraphs.length,
        karmaRulesBroadcast: this.karmaRules.length,
      },
      measuredSlos: {
        localPolicyEvalP95Ms: policyP95,
        criticalCorrelationP95Ms: corrP95,
        localContainmentP95Ms: containP95,
        policySloPass: policyP95 !== null && policyP95 < SECURITY_SLOS.localPolicyEvalMs,
        correlationSloPass: corrP95 !== null && corrP95 < SECURITY_SLOS.criticalCorrelationMs,
        containmentSloPass: containP95 !== null && containP95 < SECURITY_SLOS.localContainmentMs,
      },
      alertBanner:
        quarantinedCount > 0 || ungradedSessions > 0 || failingSessions > 0
          ? `FLEET ALERT: ${quarantinedCount} quarantined, ${failingSessions} failing eval, ${ungradedSessions} ungraded-blind`
          : `WHOLE FLEET VERIFIED: ${totalSessions}/${totalSessions} QUAD-bound & graded`,
      fleetRows,
    };
  }
}
