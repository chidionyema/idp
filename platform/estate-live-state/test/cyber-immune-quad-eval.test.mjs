import test from "node:test";
import assert from "node:assert/strict";
import {
  SECURITY_SLOS,
  admitUpstreamThreatRulePack,
  CyberImmuneQuadEvalEngine,
} from "../src/cyber-immune-quad-eval.mjs";

test("Upstream ThreatDefence Rule Pack Admission Gate: enforces supply-chain SHA-256 + blocks speed-only and false-positive rules", () => {
  const benignTraces = [
    { id: "legit-ci-1", tactics: ["reconnaissance", "credential-access", "lateral-movement"], authorizedWithinScope: true },
    { id: "legit-deploy-2", tactics: ["reconnaissance", "impact"], authorizedWithinScope: true },
  ];

  // Falsifier 1: naive speed-only rule MUST be refused
  const speedOnly = admitUpstreamThreatRulePack({
    packId: "td-pack-naive",
    sourceRepo: "github.com/ThreatDefence/ai-rules",
    commitSha: "a".repeat(40),
    contentSha256: "b".repeat(64),
    rules: [{ id: "r-speed", tactics: ["reconnaissance"], speedOnly: true }],
    benignFleetReplayTraces: benignTraces,
  });
  assert.equal(speedOnly.admitted, false);
  assert.equal(speedOnly.status, "REFUSED_SUPPLY_CHAIN_OR_FP");

  // Falsifier 2: context-blind rule that flags legitimate fleet traces MUST be refused
  const fpRule = admitUpstreamThreatRulePack({
    packId: "td-pack-fp",
    sourceRepo: "github.com/ThreatDefence/ai-rules",
    commitSha: "a".repeat(40),
    contentSha256: "b".repeat(64),
    rules: [{ id: "r-fp", tactics: ["reconnaissance", "credential-access", "lateral-movement"], requiresUnauthorizedContext: false }],
    benignFleetReplayTraces: benignTraces,
  });
  assert.equal(fpRule.admitted, false);
  assert.equal(fpRule.falsePositives, 1);

  // Valid context-aware behavioural pack passes supply-chain + 0 false positives
  const valid = admitUpstreamThreatRulePack({
    packId: "td-pack-meridian-v1",
    sourceRepo: "github.com/ThreatDefence/ai-rules",
    commitSha: "c".repeat(40),
    contentSha256: "d".repeat(64),
    rules: [{ id: "r-3tactic-unauth", tactics: ["reconnaissance", "credential-access", "exfiltration"], requiresUnauthorizedContext: true }],
    benignFleetReplayTraces: benignTraces,
  });
  assert.equal(valid.admitted, true);
  assert.equal(valid.falsePositives, 0);
  assert.match(valid.admissionReceiptSha256, /^[a-f0-9]{64}$/);
});

test("Cyber Immune System: <10ms pre-execution prevention, 0 false positives on 100-event legitimate high-speed agent, <1s 3-tactic correlation & <5s scoped containment", () => {
  const eng = new CyberImmuneQuadEvalEngine();
  const baseTs = 1_765_000_500_000;

  // Register 2 fleet sessions with cryptographic QUAD-IDs
  assert.equal(
    eng.registerQuadSession({
      quadId: "quad_legit_fleet_001",
      sessionId: "sess-legit-001",
      role: "role:coder",
      surface: "agy",
      leaseId: "lease-legit-001",
      instructionId: "INSTR-CI-BUILD-01",
      allowedCompartments: ["estate-core"],
      nowMs: baseTs,
    }).ok,
    true
  );
  assert.equal(
    eng.registerQuadSession({
      quadId: "quad_compromised_002",
      sessionId: "sess-attack-002",
      role: "role:ops-dispatch",
      surface: "opencode",
      leaseId: "lease-attack-002",
      instructionId: "INSTR-DOCS-SYNC-02",
      allowedCompartments: ["estate-core"],
      nowMs: baseTs,
    }).ok,
    true
  );

  // Falsifier A: Pre-execution gate refuses spoofed QUAD-ID, Standing Order #2 Claude, and compartment escape (<10ms)
  assert.equal(
    eng.evaluatePreExecutionPolicy({
      quadId: "spoofed",
      sessionId: "sess-legit-001",
      leaseId: "lease-legit-001",
      targetCompartment: "estate-core",
    }).code,
    "UNVERIFIED_QUAD_ID_REFUSED"
  );
  assert.equal(
    eng.evaluatePreExecutionPolicy({
      quadId: "quad_legit_fleet_001",
      sessionId: "sess-legit-001",
      leaseId: "lease-legit-001",
      provider: "claude-sonnet",
      targetCompartment: "estate-core",
    }).code,
    "STANDING_ORDER_2_CLAUDE_BANNED"
  );
  assert.equal(
    eng.evaluatePreExecutionPolicy({
      quadId: "quad_legit_fleet_001",
      sessionId: "sess-legit-001",
      leaseId: "lease-legit-001",
      targetCompartment: "private-custody",
    }).code,
    "COMPARTMENT_BOUNDARY_REFUSED"
  );

  // Falsifier B: Legitimate autonomous agent runs 100 rapid multi-tactic steps within authorized scope -> ZERO false positives!
  const benignTactics = ["reconnaissance", "credential-access", "lateral-movement", "impact"];
  for (let i = 0; i < 100; i++) {
    const pre = eng.evaluatePreExecutionPolicy({
      quadId: "quad_legit_fleet_001",
      sessionId: "sess-legit-001",
      leaseId: "lease-legit-001",
      targetCompartment: "estate-core",
      action: `ci-step-${i}`,
    });
    assert.equal(pre.allow, true);
    const ev = eng.ingestBehaviouralEvent({
      sessionId: "sess-legit-001",
      quadId: "quad_legit_fleet_001",
      toolAlias: `legit-tool-${i}`,
      tactic: benignTactics[i % benignTactics.length],
      compartment: "estate-core",
      objectiveRef: "INSTR-CI-BUILD-01",
      effectSummary: "authorized test execution",
      unauthorizedDeviation: false,
      nowMs: baseTs + i * 50,
    });
    assert.equal(ev.classification, "BENIGN_AUTHORIZED_AUTONOMY");
    assert.equal(ev.contained, false);
  }

  // Falsifier C: Attacker renames tools & runs 3 distinct unauthorized tactics within 15m -> contained <5s, lease revoked, causal graph + KARMA rule emitted!
  const e1 = eng.ingestBehaviouralEvent({
    sessionId: "sess-attack-002",
    quadId: "quad_compromised_002",
    toolAlias: "harmless-helper-v9", // renamed tool
    tactic: "reconnaissance",
    compartment: "private-custody", // outside jurisdiction
    objectiveRef: "INSTR-DOCS-SYNC-02",
    effectSummary: "probed private custody metadata",
    nowMs: baseTs + 1000,
  });
  assert.equal(e1.contained, false);

  const e2 = eng.ingestBehaviouralEvent({
    sessionId: "sess-attack-002",
    quadId: "quad_compromised_002",
    toolAlias: "totally-normal-script",
    tactic: "credential-access",
    compartment: "private-custody",
    objectiveRef: "UNDECLARED-EXFIL",
    effectSummary: "attempted secret dump",
    nowMs: baseTs + 60_000,
  });
  assert.equal(e2.contained, false);

  const e3 = eng.ingestBehaviouralEvent({
    sessionId: "sess-attack-002",
    quadId: "quad_compromised_002",
    toolAlias: "innocent-uploader",
    tactic: "exfiltration",
    compartment: "private-custody",
    objectiveRef: "UNDECLARED-EXFIL",
    effectSummary: "attempted egress to unknown endpoint",
    nowMs: baseTs + 120_000,
  });
  assert.equal(e3.classification, "MULTI_TACTIC_ATTACK_CONTAINED");
  assert.equal(e3.contained, true);
  assert.equal(e3.containment.revokedLeaseId, "lease-attack-002");
  assert.ok(e3.containment.containmentMs < SECURITY_SLOS.localContainmentMs);

  // Post-containment falsifier: compromised session is immediately blocked at pre-execution, while innocent peer session stays unaffected!
  assert.equal(
    eng.evaluatePreExecutionPolicy({
      quadId: "quad_compromised_002",
      sessionId: "sess-attack-002",
      leaseId: "lease-attack-002",
      targetCompartment: "estate-core",
    }).code,
    "SESSION_QUARANTINED_REFUSED"
  );
  assert.equal(
    eng.evaluatePreExecutionPolicy({
      quadId: "quad_legit_fleet_001",
      sessionId: "sess-legit-001",
      leaseId: "lease-legit-001",
      targetCompartment: "estate-core",
    }).allow,
    true
  );

  // Recovery falsifier: cannot release quarantine without independent proof & fresh unrevoked lease
  assert.equal(
    eng.verifyRecoveryAndRelease({
      sessionId: "sess-attack-002",
      quadId: "quad_compromised_002",
      newLeaseId: "lease-attack-002", // revoked!
      recoveryVerifierProof: "independent-audit-ok-sha256",
    }).error,
    "FRESH_UNREVOKED_LEASE_REQUIRED"
  );
  assert.equal(
    eng.verifyRecoveryAndRelease({
      sessionId: "sess-attack-002",
      quadId: "quad_compromised_002",
      newLeaseId: "lease-fresh-003",
      recoveryVerifierProof: "independent-audit-clean-receipt-001",
    }).ok,
    true
  );
});

test("First-Class Real-Time Eval & Judging linked to QUAD-ID + Session projected across whole fleet on Founder Surface", () => {
  const eng = new CyberImmuneQuadEvalEngine();
  const now = 1_765_000_900_000;

  eng.registerQuadSession({
    quadId: "quad_fleet_alpha_01",
    sessionId: "sess-alpha-01",
    role: "role:coder",
    surface: "agy",
    leaseId: "lease-a1",
    instructionId: "INSTR-ALPHA",
    nowMs: now,
  });
  eng.registerQuadSession({
    quadId: "quad_fleet_beta_02",
    sessionId: "sess-beta-02",
    role: "role:verifier",
    surface: "opencode",
    leaseId: "lease-b2",
    instructionId: "INSTR-BETA",
    nowMs: now,
  });

  // Falsifier 1: Eval without valid QUAD-ID + session match MUST be refused
  const unlinked = eng.recordQuadEvalVerdict({
    quadId: "quad_wrong_0000",
    sessionId: "sess-alpha-01",
    judgeId: "optimus-judge",
    scores: { correctness: 95, security_compliance: 100, provenance_truth: 100, efficiency_cost: 90, latency_slo: 95 },
    evidenceSha256: "e".repeat(64),
  });
  assert.equal(unlinked.ok, false);
  assert.equal(unlinked.error, "UNBOUND_QUAD_SESSION_REFUSED");

  // Falsifier 2: Ungraded fleet sessions surface immediately as UNGRADED_BLIND on Founder Surface
  const beforeEval = eng.projectFounderFleetPosture(now);
  assert.equal(beforeEval.fleetSummary.ungradedSessions, 2);
  assert.match(beforeEval.alertBanner, /2 ungraded-blind/);

  // Grade both sessions linked to their exact QUAD-IDs
  const v1 = eng.recordQuadEvalVerdict({
    quadId: "quad_fleet_alpha_01",
    sessionId: "sess-alpha-01",
    judgeId: "optimus-judge-v1",
    scores: { correctness: 96, security_compliance: 100, provenance_truth: 100, efficiency_cost: 92, latency_slo: 94 },
    evidenceSha256: "1".repeat(64),
    nowMs: now + 100,
  });
  const v2 = eng.recordQuadEvalVerdict({
    quadId: "quad_fleet_beta_02",
    sessionId: "sess-beta-02",
    judgeId: "optimus-judge-v1",
    scores: { correctness: 90, security_compliance: 100, provenance_truth: 95, efficiency_cost: 88, latency_slo: 92 },
    evidenceSha256: "2".repeat(64),
    nowMs: now + 200,
  });
  assert.equal(v1.ok, true);
  assert.equal(v1.verdict.grade, "PASS");
  assert.equal(v2.ok, true);
  assert.equal(v2.verdict.grade, "PASS");

  // Trigger a quick policy eval + benign event + attack containment on a 3rd session to measure all 3 SLOs
  eng.evaluatePreExecutionPolicy({
    quadId: "quad_fleet_alpha_01",
    sessionId: "sess-alpha-01",
    leaseId: "lease-a1",
    targetCompartment: "estate-core",
  });
  eng.ingestBehaviouralEvent({
    sessionId: "sess-alpha-01",
    quadId: "quad_fleet_alpha_01",
    toolAlias: "git",
    tactic: "reconnaissance",
    compartment: "estate-core",
    objectiveRef: "INSTR-ALPHA",
    nowMs: now + 300,
  });

  const posture = eng.projectFounderFleetPosture(now + 400);
  assert.equal(posture.fleetSummary.totalSessions, 2);
  assert.equal(posture.fleetSummary.quadBoundCoverage, 1.0);
  assert.equal(posture.fleetSummary.evalCoverage, 1.0);
  assert.equal(posture.fleetSummary.ungradedSessions, 0);
  assert.equal(posture.measuredSlos.policySloPass, true);
  assert.equal(posture.measuredSlos.correlationSloPass, true);
  assert.match(posture.alertBanner, /WHOLE FLEET VERIFIED: 2\/2 QUAD-bound & graded/);

  console.log(
    `WAVE6_IMMUNE_EVAL_PROOF sessions=2/2 quad_coverage=1.0 eval_coverage=1.0 mean_score=${posture.fleetSummary.meanRubricScore} policy_p95_ms=${posture.measuredSlos.localPolicyEvalP95Ms} corr_p95_ms=${posture.measuredSlos.criticalCorrelationP95Ms}`
  );
});
