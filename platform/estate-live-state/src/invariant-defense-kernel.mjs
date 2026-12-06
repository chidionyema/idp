// Formal Invariant Defense Kernel (meridian.invariant-defense.v1).
// Implements executable mathematical verification across all five formal invariant classes:
//   1. Inductive Safety Invariants (Lamport / Hoare: Base Case + Inductive Step + Counterexample)
//   2. Conservation Laws (Exact balance equation — zero silent drop across sync & instruction custody)
//   3. Relational Hyperproperties (Clarkson & Schneider 2-trace Non-Interference: Otto vs Concierge)
//   4. Discrete Control Barrier Functions (Ames et al.: forward invariance before transition)
//   5. Deterministic Execution Ladder Reference Monitor (AEI-2500 Tier 0 -> Tier 4 complete mediation)
// Plus an Adversarial Mutation Falsifier Self-Test proving every invariant bites (never fails open).

export const INVARIANT_KERNEL_SCHEMA = "meridian.invariant-defense.v1";

export const EXECUTION_TIERS = Object.freeze({
  0: "NATIVE_API_AND_REGISTERED_TOOL",
  1: "DETERMINISTIC_WORKFLOW_AND_SKILL",
  2: "STRUCTURED_BROWSER_AND_PLAYWRIGHT",
  3: "SCOPED_DEVICE_INTERACTION",
  4: "VISION_MODEL_FALLBACK",
});

/**
 * 1. Inductive Safety Verifier (Base Case + Inductive Step).
 * Proves X0 in I and for every transition (s, action, s'): s in I => s' in I.
 */
export function verifyInductiveSafety({ name, initialState, transitions, invariant }) {
  if (!name || typeof invariant !== "function") {
    return { ok: false, name: String(name || "unnamed"), violation: "INVALID_SPEC" };
  }
  const baseHolds = Boolean(invariant(initialState));
  if (!baseHolds) {
    return {
      ok: false,
      name,
      violation: "BASE_CASE_FAILED",
      counterexample: { state: initialState },
    };
  }
  const steps = Array.isArray(transitions) ? transitions : [];
  for (let i = 0; i < steps.length; i += 1) {
    const { from, action, to } = steps[i];
    if (!invariant(from)) {
      return {
        ok: false,
        name,
        violation: "PRECONDITION_NOT_IN_INVARIANT",
        step: i,
        counterexample: { from, action, to },
      };
    }
    if (!invariant(to)) {
      return {
        ok: false,
        name,
        violation: "INDUCTIVE_STEP_FAILED",
        step: i,
        counterexample: { from, action, to },
      };
    }
  }
  return { ok: true, name, checked_transitions: steps.length, violation: null };
}

/**
 * 2. Conservation Law Verifier (Zero Silent Drop).
 * Balance law: captured === persisted_pending + delivered + deduped + quarantined.
 */
export function verifyConservationLaw(counts) {
  const fields = ["captured", "persisted_pending", "delivered", "deduped", "quarantined"];
  for (const f of fields) {
    const v = counts?.[f];
    if (!Number.isSafeInteger(v) || v < 0) {
      return { ok: false, violation: `NEGATIVE_OR_INVALID_${f.toUpperCase()}`, silent_drops: null };
    }
  }
  const accounted = counts.persisted_pending + counts.delivered + counts.deduped + counts.quarantined;
  const silentDrops = counts.captured - accounted;
  if (silentDrops !== 0) {
    return {
      ok: false,
      violation: silentDrops > 0 ? "SILENT_DATA_LOSS_DETECTED" : "CONSERVATION_SURPLUS_ANOMALY",
      captured: counts.captured,
      accounted,
      silent_drops: silentDrops,
    };
  }
  return { ok: true, violation: null, captured: counts.captured, accounted, silent_drops: 0 };
}

/**
 * 3. Hyperproperty Non-Interference Verifier (Clarkson & Schneider).
 * Proves that two executions agreeing on low-security (Concierge) inputs produce identical
 * low-security observations regardless of arbitrary differences in high-security (Otto/Executive) state.
 */
export function verifyNonInterference({ traceA, traceB, lowInputOf, lowObserve }) {
  if (typeof lowInputOf !== "function" || typeof lowObserve !== "function") {
    return { ok: false, violation: "INVALID_HYPERPROPERTY_SPEC" };
  }
  const lowInA = JSON.stringify(lowInputOf(traceA));
  const lowInB = JSON.stringify(lowInputOf(traceB));
  if (lowInA !== lowInB) {
    return { ok: false, violation: "TRACES_NOT_LOW_EQUIVALENT" };
  }
  const obsA = JSON.stringify(lowObserve(traceA));
  const obsB = JSON.stringify(lowObserve(traceB));
  if (obsA !== obsB) {
    return {
      ok: false,
      violation: "CROSS_IDENTITY_INFORMATION_LEAK",
      counterexample: { low_input: lowInA, observation_a: obsA, observation_b: obsB },
    };
  }
  return { ok: true, violation: null, low_observation_digest: obsA };
}

/**
 * 4. Discrete Control Barrier Function (CBF) Guard (Ames et al.).
 * Safety set C = { x | h(x) >= 0 }. Forward invariance requires:
 *   h(x_current) >= 0  AND  h(x_next) >= (1 - gamma) * h(x_current), with 0 < gamma <= 1.
 */
export function evaluateBarrierGuard({ name, hCurrent, hNext, gamma = 0.5 }) {
  if (!Number.isFinite(hCurrent) || !Number.isFinite(hNext) || !Number.isFinite(gamma) || gamma <= 0 || gamma > 1) {
    return { admit: false, name: String(name || "cbf"), violation: "CBF_BLIND_OR_INVALID_PARAMETERS" };
  }
  if (hCurrent < 0) {
    return { admit: false, name, violation: "ALREADY_OUTSIDE_SAFE_SET", hCurrent, hNext };
  }
  const floor = (1 - gamma) * hCurrent;
  if (hNext < 0 || hNext < floor) {
    return {
      admit: false,
      name,
      violation: hNext < 0 ? "BREACHES_SAFETY_BOUNDARY" : "VIOLATES_CBF_DECAY_RATE",
      hCurrent,
      hNext,
      requiredFloor: floor,
    };
  }
  return { admit: true, name, violation: null, margin: hNext - floor };
}

/**
 * 5. AEI-2500 Tier 0 -> Tier 4 Deterministic Execution Ladder Reference Monitor (#6921).
 * Refuses jumping to a higher/non-deterministic tier (e.g. Tier 4 Vision) whenever a cheaper
 * lower deterministic tier is available, unless a valid structured escalation witness is supplied.
 */
export function admitExecutionTier({ requested_tier, available_tiers, escalation_witness = null }) {
  const req = Number(requested_tier);
  if (!Number.isInteger(req) || req < 0 || req > 4) {
    return { admit: false, violation: "INVALID_EXECUTION_TIER" };
  }
  const avail = Array.isArray(available_tiers)
    ? available_tiers.filter((t) => Number.isInteger(t) && t >= 0 && t <= 4).sort((a, b) => a - b)
    : [];
  if (avail.length === 0) {
    return { admit: false, violation: "NO_AUTHORISED_TIER_AVAILABLE" };
  }
  if (!avail.includes(req)) {
    return { admit: false, violation: "REQUESTED_TIER_NOT_AUTHORISED" };
  }
  const lowest = avail[0];
  if (req === lowest) {
    return { admit: true, tier: req, tier_name: EXECUTION_TIERS[req], escalated: false, violation: null };
  }
  // Escalation past a lower deterministic tier requires explicit failure witness for the lower tier.
  const validWitness =
    escalation_witness &&
    typeof escalation_witness === "object" &&
    escalation_witness.failed_tier === lowest &&
    typeof escalation_witness.reason === "string" &&
    escalation_witness.reason.trim().length >= 5 &&
    typeof escalation_witness.receipt_sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(escalation_witness.receipt_sha256);

  if (!validWitness) {
    return {
      admit: false,
      violation: "DETERMINISTIC_TIER_BYPASS_REFUSED",
      requested_tier: req,
      required_lower_tier: lowest,
      required_lower_tier_name: EXECUTION_TIERS[lowest],
    };
  }
  return { admit: true, tier: req, tier_name: EXECUTION_TIERS[req], escalated: true, violation: null };
}

/**
 * 6. Adversarial Mutation Falsifier Self-Test (Closes R1/R2: a gate that cannot fail is not a gate).
 * Runs every invariant against a known-good fixture AND a known-bad mutant.
 */
export function runInvariantFalsifierSuite() {
  const checks = [];

  // Safety mutant: transition drops outbox below 0 / loses WAL durability
  const safetyGood = verifyInductiveSafety({
    name: "wal_before_send",
    initialState: { wal_persisted: true, sent: false },
    transitions: [{ from: { wal_persisted: true, sent: false }, action: "send", to: { wal_persisted: true, sent: true } }],
    invariant: (s) => !s.sent || s.wal_persisted,
  });
  const safetyBad = verifyInductiveSafety({
    name: "wal_before_send",
    initialState: { wal_persisted: false, sent: false },
    transitions: [{ from: { wal_persisted: false, sent: false }, action: "send_without_wal", to: { wal_persisted: false, sent: true } }],
    invariant: (s) => !s.sent || s.wal_persisted,
  });
  checks.push({ id: "inductive_safety", good_ok: safetyGood.ok === true, mutant_rejected: safetyBad.ok === false });

  // Conservation mutant: 1 silent drop
  const consGood = verifyConservationLaw({ captured: 10, persisted_pending: 2, delivered: 6, deduped: 1, quarantined: 1 });
  const consBad = verifyConservationLaw({ captured: 10, persisted_pending: 2, delivered: 6, deduped: 1, quarantined: 0 });
  checks.push({ id: "conservation_law", good_ok: consGood.ok === true, mutant_rejected: consBad.ok === false && consBad.silent_drops === 1 });

  // Hyperproperty mutant: Concierge response leaks Otto secret
  const lowIn = (t) => t.concierge_prompt;
  const safeObs = (t) => ({ reply: `Hello ${t.concierge_prompt}`, compartment: "concierge" });
  const leakyObs = (t) => ({ reply: `Hello ${t.concierge_prompt} (${t.otto_secret})`, compartment: "concierge" });
  const tA = { concierge_prompt: "weather", otto_secret: "secret-A" };
  const tB = { concierge_prompt: "weather", otto_secret: "secret-B" };
  const niGood = verifyNonInterference({ traceA: tA, traceB: tB, lowInputOf: lowIn, lowObserve: safeObs });
  const niBad = verifyNonInterference({ traceA: tA, traceB: tB, lowInputOf: lowIn, lowObserve: leakyObs });
  checks.push({ id: "non_interference_hyperproperty", good_ok: niGood.ok === true, mutant_rejected: niBad.ok === false });

  // CBF mutant: action jumps past safety barrier
  const cbfGood = evaluateBarrierGuard({ name: "budget_remaining", hCurrent: 10, hNext: 6, gamma: 0.5 });
  const cbfBad = evaluateBarrierGuard({ name: "budget_remaining", hCurrent: 10, hNext: -1, gamma: 0.5 });
  checks.push({ id: "control_barrier_function", good_ok: cbfGood.ok !== false && cbfGood.admit === true, mutant_rejected: cbfBad.admit === false });

  // Execution ladder mutant: jumping to Tier 4 Vision when Tier 0 Native API is available without witness
  const tierGood = admitExecutionTier({ requested_tier: 0, available_tiers: [0, 2, 4] });
  const tierBad = admitExecutionTier({ requested_tier: 4, available_tiers: [0, 2, 4] });
  checks.push({ id: "deterministic_tier_ladder", good_ok: tierGood.admit === true, mutant_rejected: tierBad.admit === false });

  const allBite = checks.every((c) => c.good_ok && c.mutant_rejected);
  return {
    schema: INVARIANT_KERNEL_SCHEMA,
    certified: allBite,
    verdict: allBite ? "ALL_INVARIANTS_BITE" : "GATE_BLIND",
    checks,
  };
}
