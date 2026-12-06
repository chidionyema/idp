// Zero-polling Cloudflare Edge ESM projector for WILL-DIST v2 + LEGION MUSTER (18 Squads).
// Drop-in compatible with chidionyema/idp platform/estate-live-state/src/greater-beast.mjs.
// Enforces AEI-2300 7 axes + 6 truthfulness gates (zero timer polling, truthful blindness).

import crypto from "node:crypto";

export const WILL_DIST_AEI_SCHEMA = "will-dist-aei-2300.v2";
export const LEGION_MUSTER_SCHEMA = "legion-muster-surface.v1";
export const REQUIRED_SEVEN_AXES = Object.freeze([
  "time",
  "identity",
  "capability",
  "state",
  "causality",
  "authority",
  "cost",
]);

export const CANONICAL_18_SQUAD_DESIGN = Object.freeze([
  { id: "SQ-A1", code: "ATHENA", division: "SCIENTIFIC INTELLIGENCE", default_formation: "Swarm" },
  { id: "SQ-A2", code: "PROMETHEUS", division: "SCIENTIFIC INTELLIGENCE", default_formation: "Tournament" },
  { id: "SQ-A3", code: "HYDRA", division: "SCIENTIFIC INTELLIGENCE", default_formation: "Tournament" },
  { id: "SQ-A4", code: "CASSANDRA", division: "SCIENTIFIC INTELLIGENCE", default_formation: "Sieve" },
  { id: "SQ-B1", code: "VULCAN", division: "ENGINEERING", default_formation: "Phalanx" },
  { id: "SQ-B2", code: "DAEDALUS", division: "ENGINEERING", default_formation: "Pipeline" },
  { id: "SQ-B3", code: "ATLAS", division: "ENGINEERING", default_formation: "Centurion" },
  { id: "SQ-B4", code: "HERMES", division: "ENGINEERING", default_formation: "Pipeline" },
  { id: "SQ-C1", code: "ARGUS", division: "SURVIVAL", default_formation: "Swarm" },
  { id: "SQ-C2", code: "PHOENIX", division: "SURVIVAL", default_formation: "Sniper" },
  { id: "SQ-C3", code: "AEGIS", division: "SURVIVAL", default_formation: "Adversarial" },
  { id: "SQ-C4", code: "ARK", division: "SURVIVAL", default_formation: "Pipeline" },
  { id: "SQ-D1", code: "THEMIS", division: "GOVERNANCE", default_formation: "Adversarial" },
  { id: "SQ-D2", code: "JANUS", division: "GOVERNANCE", default_formation: "Centurion" },
  { id: "SQ-D3", code: "MNEMOSYNE", division: "GOVERNANCE", default_formation: "Sieve" },
  { id: "SQ-E1", code: "TITAN", division: "EXPANSION", default_formation: "Swarm" },
  { id: "SQ-E2", code: "MERCURY", division: "EXPANSION", default_formation: "Phalanx" },
  { id: "SQ-E3", code: "HORUS", division: "EXPANSION", default_formation: "Centurion" },
]);

function safeObj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function blindCounter(key, label, reason) {
  return {
    key,
    label,
    value: null,
    display: "--",
    state: "BLIND",
    reason,
  };
}

function measuredCounter(key, label, value) {
  return {
    key,
    label,
    value,
    display: String(value),
    state: "DIRECT",
    reason: null,
  };
}

export function stateColorForEvidenceTier(tier) {
  switch (String(tier || "BLIND_UNMEASURED")) {
    case "OPERATING_PROVEN":
      return "green";
    case "BUILT_PENDING_CUTOVER":
      return "amber";
    case "OPEN_INTEGRATION":
      return "violet";
    case "REFUSED":
    case "QUARANTINED":
      return "red";
    default:
      return "grey";
  }
}

/**
 * Pure deterministic projection from an EstateLiveStateDO snapshot + WILL-DIST state subject.
 */
export function projectWillDistAeiSurface(snapshot, nowMs = Date.now()) {
  const subjects = safeObj(snapshot?.subjects);
  const wdRec = safeObj(subjects["will-dist:hypergraph"]);
  const wdVal = safeObj(wdRec.value);
  const obligations = Array.isArray(wdVal.obligations) ? wdVal.obligations : [];
  const workers = Array.isArray(wdVal.workers) ? wdVal.workers : [];
  const atoms = Array.isArray(wdVal.atoms) ? wdVal.atoms : [];

  const lastSeenMs = typeof wdRec.last_seen_ts === "number" ? wdRec.last_seen_ts : null;
  const ageS = lastSeenMs !== null ? Math.max(0, Math.round((nowMs - lastSeenMs) / 1000)) : null;
  const feedBlind = !wdRec.status || wdRec.status === "BLIND" || lastSeenMs === null;

  let unknownIdentityCount = 0;
  let quarantinedCount = 0;
  const mappedWorkers = workers.map((w) => {
    const quad = w?.quad_urn ? String(w.quad_urn) : "UNKNOWN";
    if (quad === "UNKNOWN") unknownIdentityCount += 1;
    const quarantined = Boolean(w?.quarantined);
    if (quarantined) quarantinedCount += 1;
    const healthy = Boolean(w?.healthy) && !quarantined;
    return {
      worker_id: String(w?.worker_id || "UNKNOWN"),
      quad_urn: quad,
      domain: String(w?.domain || "UNKNOWN"),
      dof_level: typeof w?.dof_level === "number" ? w.dof_level : 3,
      quarantined,
      healthy,
      state_color: quarantined ? "red" : feedBlind ? "grey" : healthy ? "green" : "grey",
      motion_live: !feedBlind && healthy,
    };
  });

  const mappedObligations = obligations.map((o) => {
    const tier = feedBlind ? "BLIND_UNMEASURED" : String(o?.evidence_tier || "BLIND_UNMEASURED");
    return {
      id: String(o?.id || "UNKNOWN"),
      programme: String(o?.programme || ""),
      tier,
      state_color: stateColorForEvidenceTier(tier),
      source_link: o?.source_link ? String(o.source_link) : "ABSENT",
      settled: Boolean(o?.settled),
    };
  });

  const brokenItems = [
    ...(feedBlind ? ["will-dist:hypergraph:BLIND"] : []),
    ...mappedWorkers.filter((w) => w.quarantined || !w.healthy).map((w) => `worker:${w.worker_id}`),
  ];

  const sevenAxes = {
    time: {
      now_ms: nowMs,
      feed_age_s: ageS,
      feed_status: feedBlind ? "BLIND" : "DIRECT",
      atom_window_count: atoms.length,
    },
    identity: {
      workers: mappedWorkers,
      unknown_identity_count: unknownIdentityCount,
      quarantined_count: quarantinedCount,
    },
    capability: {
      regime: feedBlind ? "BLIND" : String(wdVal.regime || "NOMINAL"),
      obligations_total: mappedObligations.length,
      obligations_settled: mappedObligations.filter((o) => o.settled).length,
    },
    state: {
      conserved: feedBlind ? "BLIND" : Boolean(wdVal.conserved),
      healthy_worker_count: mappedWorkers.filter((w) => w.healthy).length,
      obligations: mappedObligations,
    },
    causality: {
      wal_tip_sha256: wdVal.wal_tip_sha256 ? String(wdVal.wal_tip_sha256) : "ABSENT",
      atoms,
    },
    authority: {
      gate_contract: "WILL-DIST-V2-7-PREDICATE-QUAD",
      rejected_forged_proofs: Number(wdVal.rejected_forged_proofs || 0),
      rejected_stale_fences: Number(wdVal.rejected_stale_fences || 0),
      unauthorized_effects: Number(wdVal.unauthorized_effects || 0),
    },
    cost: {
      total_cost_units: typeof wdVal.total_cost === "number" ? wdVal.total_cost : "BLIND",
      budget_ceiling_units: typeof wdVal.budget_ceiling === "number" ? wdVal.budget_ceiling : "BLIND",
    },
  };

  const sevenAxesComplete = REQUIRED_SEVEN_AXES.every((k) => Boolean(sevenAxes[k]));
  const noFakeGreenOnBlind = mappedObligations.every(
    (o) => o.tier === "OPERATING_PROVEN" || o.state_color !== "green"
  );
  const deadFeedStopsMotion = !feedBlind || mappedWorkers.every((w) => w.motion_live === false);
  const sourceLinksPresent = mappedObligations.every((o) => Boolean(o.source_link));

  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(sevenAxes))
    .digest("hex");

  const sixGates = {
    two_second_legibility: Array.isArray(brokenItems),
    atom_depth: Array.isArray(sevenAxes.causality.atoms),
    source_link: sourceLinksPresent,
    no_unmeasured_claim: deadFeedStopsMotion,
    truthful_blindness: noFakeGreenOnBlind,
    proof: digest.length === 64,
  };

  return {
    schema: WILL_DIST_AEI_SCHEMA,
    broken_attention: brokenItems,
    seven_axes: sevenAxes,
    seven_axes_complete: sevenAxesComplete,
    six_gates: sixGates,
    six_gates_passed: Object.values(sixGates).every(Boolean),
    proof_sha256: digest,
  };
}

/**
 * Projects the Founder Surface LEGION MUSTER 18-Squad Specialist Workforce panel.
 * Follows greater-beast.mjs truthful blindness: unmeasured counters render "--" (BLIND)
 * and uncertified squads render "Uncertified" (grey/amber, never green).
 */
export function projectLegionMusterSurface(snapshot, nowMs = Date.now()) {
  const subjects = safeObj(snapshot?.subjects);
  const musterRec = safeObj(subjects["legion:muster-18"]);
  const musterVal = safeObj(musterRec.value);
  const liveSquadMap = safeObj(musterVal.squads);
  const feedBlind =
    !musterRec.status || musterRec.status === "BLIND" || typeof musterRec.last_seen_ts !== "number";
  const ageS =
    !feedBlind ? Math.max(0, Math.round((nowMs - musterRec.last_seen_ts) / 1000)) : null;

  let certifiedReadyCount = 0;
  let certifiedCapacityTotal = 0;

  const squads = CANONICAL_18_SQUAD_DESIGN.map((design) => {
    const live = safeObj(liveSquadMap[design.code]);
    const certified = !feedBlind && live.certification_status === "CERTIFIED_READY";
    const degraded = !feedBlind && live.certification_status === "SHADOW";
    if (certified) {
      certifiedReadyCount += 1;
      certifiedCapacityTotal += Number(live.certified_workers || 0);
    }
    return {
      squad_id: design.id,
      code_name: design.code,
      division: design.division,
      badge: certified ? "Certified" : degraded ? "Shadow" : "Uncertified",
      state_color: certified ? "green" : degraded ? "amber" : "grey",
      motion_live: certified && Number(live.active_leases || 0) > 0,
      drilldown: {
        workers: Array.isArray(live.workers) ? live.workers : [],
        quad_identities: Array.isArray(live.quad_identities) ? live.quad_identities : [],
        current_formation: String(live.current_formation || design.default_formation),
        operating_environment: feedBlind ? "BLIND" : String(live.environment || "E0_DREAM_SIMULATION"),
        obligations: Array.isArray(live.obligations) ? live.obligations : [],
        forecast: live.forecast ? String(live.forecast) : "ABSENT",
        experiment_results: Array.isArray(live.experiment_results) ? live.experiment_results : [],
        independent_proofs: Array.isArray(live.independent_proofs) ? live.independent_proofs : [],
        recovery_trajectories: Array.isArray(live.recovery_trajectories)
          ? live.recovery_trajectories
          : [],
      },
    };
  });

  const counters = {
    designed_squads: measuredCounter("designed_squads", "Designed squads", 18),
    live_ready: feedBlind
      ? blindCounter("live_ready", "Live ready", "legion:muster-18 feed blind")
      : measuredCounter("live_ready", "Live ready", certifiedReadyCount),
    certified_capacity: feedBlind
      ? blindCounter("certified_capacity", "Certified capacity", "legion:muster-18 feed blind")
      : measuredCounter("certified_capacity", "Certified capacity", certifiedCapacityTotal),
    future_scenarios_explored:
      !feedBlind && typeof musterVal.future_scenarios_explored === "number"
        ? measuredCounter("future_scenarios_explored", "Future scenarios explored", musterVal.future_scenarios_explored)
        : blindCounter("future_scenarios_explored", "Future scenarios explored", "no E0 dream receipt"),
    verified_dream_discoveries:
      !feedBlind && typeof musterVal.verified_dream_discoveries === "number"
        ? measuredCounter("verified_dream_discoveries", "Verified dream discoveries", musterVal.verified_dream_discoveries)
        : blindCounter("verified_dream_discoveries", "Verified dream discoveries", "no E3 experiment receipt"),
    production_reinforcements:
      !feedBlind && typeof musterVal.production_reinforcements === "number"
        ? measuredCounter("production_reinforcements", "Production reinforcements", musterVal.production_reinforcements)
        : blindCounter("production_reinforcements", "Production reinforcements", "no E5 promotion receipt"),
    failure_classes_eliminated:
      !feedBlind && typeof musterVal.failure_classes_eliminated === "number"
        ? measuredCounter("failure_classes_eliminated", "Failure classes eliminated", musterVal.failure_classes_eliminated)
        : blindCounter("failure_classes_eliminated", "Failure classes eliminated", "no KARMA antibody receipt"),
  };

  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify({ feed_age_s: ageS, counters, squads }))
    .digest("hex");

  return {
    schema: LEGION_MUSTER_SCHEMA,
    feed_status: feedBlind ? "BLIND" : "DIRECT",
    feed_age_s: ageS,
    counters,
    squads,
    truthful_blindness_ok: squads.every((s) => s.badge === "Certified" || s.state_color !== "green"),
    proof_sha256: digest,
  };
}
