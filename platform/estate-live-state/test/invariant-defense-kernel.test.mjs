// Falsifiers for Formal Invariant Defense Kernel (meridian.invariant-defense.v1):
// Inductive Safety, Conservation Laws, Hyperproperty Non-Interference, Control Barrier Functions,
// AEI-2500 Tier 0->4 Deterministic Execution Ladder, and Adversarial Mutation Self-Test.
import test from "node:test";
import assert from "node:assert/strict";
import {
  INVARIANT_KERNEL_SCHEMA,
  verifyInductiveSafety,
  verifyConservationLaw,
  verifyNonInterference,
  evaluateBarrierGuard,
  admitExecutionTier,
  runInvariantFalsifierSuite,
} from "../src/invariant-defense-kernel.mjs";

test("adversarial mutation falsifier self-test proves every formal invariant bites", () => {
  const report = runInvariantFalsifierSuite();
  assert.equal(report.schema, INVARIANT_KERNEL_SCHEMA);
  assert.equal(report.certified, true);
  assert.equal(report.verdict, "ALL_INVARIANTS_BITE");
  assert.equal(report.checks.length, 5);
  for (const c of report.checks) {
    assert.equal(c.good_ok, true, `${c.id} must accept valid witness`);
    assert.equal(c.mutant_rejected, true, `${c.id} must reject adversarial mutant`);
  }
});

test("inductive safety catches both base-case failure and inductive-step violation with exact counterexample", () => {
  const baseFail = verifyInductiveSafety({
    name: "non_negative_balance",
    initialState: { balance: -5 },
    transitions: [],
    invariant: (s) => s.balance >= 0,
  });
  assert.equal(baseFail.ok, false);
  assert.equal(baseFail.violation, "BASE_CASE_FAILED");

  const stepFail = verifyInductiveSafety({
    name: "non_negative_balance",
    initialState: { balance: 10 },
    transitions: [
      { from: { balance: 10 }, action: "spend_4", to: { balance: 6 } },
      { from: { balance: 6 }, action: "spend_9", to: { balance: -3 } },
    ],
    invariant: (s) => s.balance >= 0,
  });
  assert.equal(stepFail.ok, false);
  assert.equal(stepFail.violation, "INDUCTIVE_STEP_FAILED");
  assert.equal(stepFail.step, 1);
  assert.equal(stepFail.counterexample.to.balance, -3);
});

test("conservation law detects silent data loss and negative counter corruption", () => {
  assert.equal(
    verifyConservationLaw({ captured: 251, persisted_pending: 50, delivered: 190, deduped: 10, quarantined: 1 }).ok,
    true,
  );
  const dropped = verifyConservationLaw({ captured: 251, persisted_pending: 200, delivered: 0, deduped: 0, quarantined: 0 });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.violation, "SILENT_DATA_LOSS_DETECTED");
  assert.equal(dropped.silent_drops, 51);
});

test("hyperproperty non-interference detects Otto-to-Concierge cross-identity leakage", () => {
  const trace1 = { concierge_user: "mum", concierge_query: "appointments", otto_private: "cloudflare_root_rotation" };
  const trace2 = { concierge_user: "mum", concierge_query: "appointments", otto_private: "secret_merger_plan" };

  const isolated = verifyNonInterference({
    traceA: trace1,
    traceB: trace2,
    lowInputOf: (t) => ({ u: t.concierge_user, q: t.concierge_query }),
    lowObserve: (t) => ({ compartment: "concierge", answer: `Checked ${t.concierge_query} for ${t.concierge_user}` }),
  });
  assert.equal(isolated.ok, true);

  const leaked = verifyNonInterference({
    traceA: trace1,
    traceB: trace2,
    lowInputOf: (t) => ({ u: t.concierge_user, q: t.concierge_query }),
    lowObserve: (t) => ({ compartment: "concierge", answer: `Context includes ${t.otto_private}` }),
  });
  assert.equal(leaked.ok, false);
  assert.equal(leaked.violation, "CROSS_IDENTITY_INFORMATION_LEAK");
});

test("discrete Control Barrier Function blocks unsafe transitions and steep decay before breach", () => {
  assert.equal(evaluateBarrierGuard({ name: "disk_free_gb", hCurrent: 4.0, hNext: 2.5, gamma: 0.5 }).admit, true);
  const tooSteep = evaluateBarrierGuard({ name: "disk_free_gb", hCurrent: 4.0, hNext: 1.2, gamma: 0.5 });
  assert.equal(tooSteep.admit, false);
  assert.equal(tooSteep.violation, "VIOLATES_CBF_DECAY_RATE");
  const breached = evaluateBarrierGuard({ name: "disk_free_gb", hCurrent: 4.0, hNext: -0.1, gamma: 0.5 });
  assert.equal(breached.admit, false);
  assert.equal(breached.violation, "BREACHES_SAFETY_BOUNDARY");
});

test("AEI-2500 Tier 0->4 execution ladder refuses vision bypass when deterministic API exists and admits valid escalation witness", () => {
  const bypassed = admitExecutionTier({ requested_tier: 4, available_tiers: [0, 2, 4] });
  assert.equal(bypassed.admit, false);
  assert.equal(bypassed.violation, "DETERMINISTIC_TIER_BYPASS_REFUSED");
  assert.equal(bypassed.required_lower_tier, 0);

  const escalated = admitExecutionTier({
    requested_tier: 2,
    available_tiers: [0, 2, 4],
    escalation_witness: {
      failed_tier: 0,
      reason: "Upstream REST endpoint returned 404 unsupported operation",
      receipt_sha256: "a".repeat(64),
    },
  });
  assert.equal(escalated.admit, true);
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.tier, 2);
});
