// Whole-Estate Hierarchical Hybrid Control-Theory Engine for Cloudflare Edge (`live.meridianlabs.cloud`).
//
// Mathematical parity with canonical Rust `meridian-control`:
//   x_t = (I_t, K_t, W_t, R_t, D_t, E_t, A_t)
//   x_{t+1} = F(x_t, u_t, d_t)
//   y_t = H(x_t) + v_t
//   U_{t+1} = U_t + N_t - S_t - C_t
//
// Law: missing, stale, or non-finite telemetry is BLIND — never 0, never false, never green.

export const CONTROL_SCHEMA = "meridian-control-theory.v1";

export const DEFAULT_CBF_CONFIG = Object.freeze({
  disk_floor_mb: 1500.0,
  swap_ceiling_mb: 1500.0,
  load_ceiling: 8.0,
  max_heavy_sessions: 2,
  gamma: 0.5,
});

const isFiniteNum = (v) => typeof v === "number" && Number.isFinite(v);

/** Continuous-time CBF forward invariance: h_dot(x, u) + gamma * h(x) >= 0. */
export function evaluateCbf(state, cfg = DEFAULT_CBF_CONFIG) {
  const c = { ...DEFAULT_CBF_CONFIG, ...(cfg || {}) };
  const s = state || {};
  const ok =
    isFiniteNum(s.disk_free_mb) &&
    isFiniteNum(s.disk_delta_mb_per_min) &&
    isFiniteNum(s.swap_used_mb) &&
    isFiniteNum(s.swap_delta_mb_per_min) &&
    isFiniteNum(s.load_1m) &&
    Number.isInteger(s.active_heavy_sessions) &&
    s.active_heavy_sessions >= 0 &&
    isFiniteNum(c.disk_floor_mb) &&
    isFiniteNum(c.swap_ceiling_mb) &&
    isFiniteNum(c.load_ceiling) &&
    isFiniteNum(c.gamma) &&
    c.gamma > 0;

  if (!ok) {
    return {
      safe_for_local_heavy_work: false,
      h_disk: null,
      cbf_disk_margin: null,
      h_swap: null,
      cbf_swap_margin: null,
      required_reflex: "BLIND_NON_FINITE_OR_INVALID_CBF_INPUT",
      blind: true,
    };
  }

  const h_disk = s.disk_free_mb - c.disk_floor_mb;
  const cbf_disk_margin = s.disk_delta_mb_per_min + c.gamma * h_disk;
  const h_swap = c.swap_ceiling_mb - s.swap_used_mb;
  const cbf_swap_margin = -s.swap_delta_mb_per_min + c.gamma * h_swap;

  const safe =
    h_disk > 0 &&
    cbf_disk_margin >= 0 &&
    h_swap > 0 &&
    cbf_swap_margin >= 0 &&
    s.load_1m <= c.load_ceiling &&
    s.active_heavy_sessions <= c.max_heavy_sessions;

  const required_reflex = safe
    ? "NOMINAL_LOCAL_ALLOWED"
    : h_disk <= 0 || h_swap <= 0
      ? "BREACH_SHED_LOAD_RECLAIM_AND_OFFLOAD_CLOUD_CI"
      : "PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI";

  return {
    safe_for_local_heavy_work: safe,
    h_disk,
    cbf_disk_margin,
    h_swap,
    cbf_swap_margin,
    required_reflex,
    blind: false,
  };
}

/** Lyapunov defect-potential progress: delta = V_{k+1} - V_k <= -minDrop. */
export function verifyLyapunovProgress(prevPotential, currPotential, minDrop) {
  if (!isFiniteNum(prevPotential) || !isFiniteNum(currPotential) || !isFiniteNum(minDrop) || minDrop <= 0) {
    return { ok: false, blind: true, delta: null, error: "ERR_LYAPUNOV_BLIND_INPUT" };
  }
  const delta = currPotential - prevPotential;
  if (delta > -minDrop) {
    return {
      ok: false,
      blind: false,
      delta,
      error: `ERR_LYAPUNOV_NON_CONVERGENT: defect potential delta=${delta.toFixed(3)} failed required drop <= -${minDrop.toFixed(3)}`,
    };
  }
  return { ok: true, blind: false, delta, error: null };
}

/** Queueing stability: mu > 0 and rho = lambda / mu < 1.0. */
export function checkQueueStability(arrivalRatePerHr, certifierServiceRatePerHr) {
  if (!isFiniteNum(arrivalRatePerHr) || !isFiniteNum(certifierServiceRatePerHr) || arrivalRatePerHr < 0) {
    return { ok: false, blind: true, rho: null, error: "ERR_QUEUE_BLIND_INPUT" };
  }
  if (certifierServiceRatePerHr <= 0) {
    return {
      ok: false,
      blind: false,
      rho: null,
      error: "ERR_QUEUE_CERTIFIER_STALLED: service rate mu <= 0; trip systemic admission backpressure",
    };
  }
  const rho = arrivalRatePerHr / certifierServiceRatePerHr;
  if (rho >= 1.0) {
    return {
      ok: false,
      blind: false,
      rho,
      error: `ERR_QUEUE_UNSTABLE_BACKPRESSURE: utilization rho=${rho.toFixed(2)} >= 1.0`,
    };
  }
  return { ok: true, blind: false, rho, error: null };
}

/** Obligation Conservation Law: U_{t+1} = U_t + N_t - S_t - C_t. */
export function verifyObligationBalance({ u_prev, n_accepted, s_settled, c_cancelled, u_actual }) {
  const vals = [u_prev, n_accepted, s_settled, c_cancelled, u_actual];
  if (!vals.every((v) => Number.isInteger(v) && v >= 0)) {
    return { ok: false, blind: true, error: "ERR_OBLIGATION_BLIND_NEGATIVE_COUNT" };
  }
  const u_expected = u_prev + n_accepted - s_settled - c_cancelled;
  const delta = u_actual - u_expected;
  const conserved = delta === 0;
  return {
    ok: conserved,
    blind: false,
    u_prev,
    n_accepted,
    s_settled,
    c_cancelled,
    u_expected,
    u_actual,
    delta,
    conserved,
    error: conserved
      ? null
      : `ERR_OBLIGATION_CONSERVATION_BREACH: u_actual=${u_actual} != u_expected=${u_expected} (delta=${delta})`,
  };
}

/** 1D recursive Kalman state estimator update. */
export function kalmanUpdate(priorMean, priorVar, processQ, obsY, measR) {
  if (
    !isFiniteNum(priorMean) ||
    !isFiniteNum(priorVar) ||
    !isFiniteNum(processQ) ||
    !isFiniteNum(obsY) ||
    !isFiniteNum(measR) ||
    priorVar < 0 ||
    processQ < 0 ||
    measR <= 0
  ) {
    return { ok: false, error: "ERR_ESTIMATOR_BLIND_INPUT" };
  }
  const pPred = priorVar + processQ;
  const k = pPred / (pPred + measR);
  const innovation = obsY - priorMean;
  const mean = priorMean + k * innovation;
  const variance = (1 - k) * pPred;
  return { ok: true, mean, variance, kalman_gain: k, innovation };
}

/** Reconciles noisy internal agent report with authoritative external oracle. */
export function reconcileObservation({
  prior_mean,
  prior_variance,
  y_internal,
  internal_variance,
  y_external,
  external_variance,
  divergence_threshold,
}) {
  if (!isFiniteNum(divergence_threshold) || divergence_threshold < 0) {
    return { ok: false, error: "ERR_ESTIMATOR_INVALID_THRESHOLD" };
  }
  const residual = Math.abs(y_internal - y_external);
  const divergent = residual > divergence_threshold;
  let est;
  if (divergent) {
    est = kalmanUpdate(prior_mean, prior_variance, 0, y_external, external_variance);
  } else {
    const mid = kalmanUpdate(prior_mean, prior_variance, 0, y_internal, internal_variance);
    if (!mid.ok) return mid;
    est = kalmanUpdate(mid.mean, mid.variance, 0, y_external, external_variance);
  }
  if (!est.ok) return est;
  return {
    ok: true,
    estimated_state: est.mean,
    uncertainty_std: Math.sqrt(est.variance),
    internal_external_residual: residual,
    epistemic_divergence: divergent,
    authoritative_source: divergent
      ? "EXTERNAL_ORACLE_OVERRULED_INTERNAL_REPORT"
      : "FUSED_INTERNAL_AND_EXTERNAL",
  };
}

/** Ordinary Least Squares empirical system identification: y(t) = slope*t + intercept + e. */
export function identifyLinearDynamics(samples) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return { ok: false, error: "ERR_SYSID_INSUFFICIENT_SAMPLES" };
  }
  for (const pt of samples) {
    if (!Array.isArray(pt) || pt.length !== 2 || !isFiniteNum(pt[0]) || !isFiniteNum(pt[1])) {
      return { ok: false, error: "ERR_SYSID_NON_FINITE_SAMPLE" };
    }
  }
  const n = samples.length;
  const meanT = samples.reduce((a, [t]) => a + t, 0) / n;
  const meanY = samples.reduce((a, [, y]) => a + y, 0) / n;
  let sTT = 0;
  let sTY = 0;
  for (const [t, y] of samples) {
    const dt = t - meanT;
    sTT += dt * dt;
    sTY += dt * (y - meanY);
  }
  if (sTT <= 1e-12) return { ok: false, error: "ERR_SYSID_DEGENERATE_TIMESTAMPS" };
  const slope = sTY / sTT;
  const intercept = meanY - slope * meanT;
  const sse = samples.reduce((acc, [t, y]) => {
    const e = y - (slope * t + intercept);
    return acc + e * e;
  }, 0);
  const residual_variance = sse / Math.max(1, n - 2);
  return { ok: true, slope_per_unit_t: slope, intercept, residual_variance, sample_count: n };
}

/** Multi-step Model Predictive Control (MPC) counterfactual rollout before actuation. */
export function simulateMpcHorizon({
  initial_host,
  arrival_rate_per_hr,
  certifier_service_rate_per_hr,
  control,
  disturbance,
  config = DEFAULT_CBF_CONFIG,
  horizon_steps = 5,
}) {
  const u = control || {};
  const d = disturbance || {};
  if (
    !Number.isInteger(horizon_steps) ||
    horizon_steps <= 0 ||
    horizon_steps > 100 ||
    !isFiniteNum(u.dt_minutes) ||
    u.dt_minutes <= 0 ||
    !isFiniteNum(u.arrival_throttle_fraction) ||
    u.arrival_throttle_fraction < 0 ||
    u.arrival_throttle_fraction > 1 ||
    !isFiniteNum(u.disk_reclaim_mb_per_min) ||
    !isFiniteNum(u.swap_relief_mb_per_min) ||
    !isFiniteNum(d.extra_disk_burn_mb_per_min) ||
    !isFiniteNum(d.extra_swap_growth_mb_per_min) ||
    !isFiniteNum(d.certifier_rate_multiplier) ||
    d.certifier_rate_multiplier < 0
  ) {
    return { ok: false, error: "ERR_MPC_BLIND_INPUT" };
  }

  const host = {
    ...initial_host,
    disk_delta_mb_per_min:
      initial_host.disk_delta_mb_per_min + u.disk_reclaim_mb_per_min - d.extra_disk_burn_mb_per_min,
    swap_delta_mb_per_min:
      initial_host.swap_delta_mb_per_min - u.swap_relief_mb_per_min + d.extra_swap_growth_mb_per_min,
  };
  const effArrival = arrival_rate_per_hr * (1 - u.arrival_throttle_fraction);
  const effService = certifier_service_rate_per_hr * d.certifier_rate_multiplier;
  const rho = effService <= 0 ? Infinity : effArrival / effService;

  const trajectory = [];
  let firstBreachStep = null;
  let minCbfDiskMargin = Infinity;

  for (let step = 1; step <= horizon_steps; step++) {
    host.disk_free_mb += host.disk_delta_mb_per_min * u.dt_minutes;
    host.swap_used_mb = Math.max(0, host.swap_used_mb + host.swap_delta_mb_per_min * u.dt_minutes);
    const v = evaluateCbf(host, config);
    const safe = !v.blind && v.safe_for_local_heavy_work && rho < 1.0 && effService > 0;
    if (v.cbf_disk_margin !== null && v.cbf_disk_margin < minCbfDiskMargin) {
      minCbfDiskMargin = v.cbf_disk_margin;
    }
    if (!safe && firstBreachStep === null) firstBreachStep = step;
    trajectory.push({
      step,
      disk_free_mb: host.disk_free_mb,
      swap_used_mb: host.swap_used_mb,
      cbf_disk_margin: v.cbf_disk_margin,
      cbf_swap_margin: v.cbf_swap_margin,
      queue_rho: Number.isFinite(rho) ? rho : null,
      safe,
    });
  }

  return {
    ok: true,
    horizon_safe: firstBreachStep === null,
    first_breach_step: firstBreachStep,
    min_cbf_disk_margin: Number.isFinite(minCbfDiskMargin) ? minCbfDiskMargin : null,
    max_queue_rho: Number.isFinite(rho) ? rho : null,
    trajectory,
  };
}

/** Hierarchical distributed supervisory controller across all 7 estate domains. */
export function superviseEstate(state, cfg = DEFAULT_CBF_CONFIG) {
  const s = state || {};
  const directives = [];

  // 1. Intent (I_t)
  const obl = verifyObligationBalance(s.intent || {});
  directives.push({
    domain: "Intent",
    status: obl.blind ? "BLIND" : obl.ok ? "SAFE" : "BREACH",
    action: obl.blind
      ? "INGEST_OBLIGATION_LEDGER"
      : obl.ok
        ? "NOMINAL_CONSERVED"
        : "CONSERVATION_FREEZE_AND_RECONCILE",
    detail: obl.ok
      ? `U_actual=${obl.u_actual} == U_prev(${obl.u_prev})+N(${obl.n_accepted})-S(${obl.s_settled})-C(${obl.c_cancelled})`
      : obl.error,
  });

  // 2. Knowledge (K_t)
  const k = s.knowledge || {};
  if (!isFiniteNum(k.freshness_ratio) || !isFiniteNum(k.blind_fraction)) {
    directives.push({
      domain: "Knowledge",
      status: "BLIND",
      action: "REFRESH_EXTERNAL_ORACLES",
      detail: "freshness_ratio or blind_fraction missing",
    });
  } else if ((k.contradiction_count || 0) > 0 || k.blind_fraction > 0.25) {
    directives.push({
      domain: "Knowledge",
      status: "INTERVENE",
      action: "RECONCILE_EPISTEMIC_GRAPH",
      detail: `contradictions=${k.contradiction_count || 0} blind_fraction=${k.blind_fraction.toFixed(2)}`,
    });
  } else {
    directives.push({
      domain: "Knowledge",
      status: "SAFE",
      action: "NOMINAL_FRESH",
      detail: `freshness=${k.freshness_ratio.toFixed(2)}`,
    });
  }

  // 3. Workforce (W_t)
  const w = s.workforce || {};
  if (!Number.isInteger(w.fit_lanes)) {
    directives.push({
      domain: "Workforce",
      status: "BLIND",
      action: "PROBE_WORKFORCE_LANES",
      detail: "fit_lanes sensor absent",
    });
  } else if (w.fit_lanes === 0) {
    directives.push({
      domain: "Workforce",
      status: "BREACH",
      action: "REQUALIFY_BATTALION_POOL",
      detail: "zero fit inference lanes available",
    });
  } else if ((w.stagnant_agents || 0) > 0) {
    directives.push({
      domain: "Workforce",
      status: "INTERVENE",
      action: "FENCE_AND_REASSIGN_STAGNANT_LEASES",
      detail: `stagnant_agents=${w.stagnant_agents} active_agents=${w.active_agents || 0}`,
    });
  } else {
    directives.push({
      domain: "Workforce",
      status: "SAFE",
      action: "NOMINAL_DISPATCH",
      detail: `fit_lanes=${w.fit_lanes} active_agents=${w.active_agents || 0}`,
    });
  }

  // 4. Infrastructure / Resources (R_t)
  const cbf = evaluateCbf(s.resources, cfg);
  const providers = s.cloud_provider_count;
  const cbfSafe = !cbf.blind && cbf.safe_for_local_heavy_work && Number.isInteger(providers) && providers >= 2;
  if (cbf.blind || !Number.isInteger(providers)) {
    directives.push({
      domain: "Infrastructure",
      status: "BLIND",
      action: cbf.blind ? cbf.required_reflex : "PROBE_CLOUD_PROVIDERS",
      detail: "resource or multi-provider telemetry missing",
    });
  } else if (!cbf.safe_for_local_heavy_work) {
    directives.push({
      domain: "Infrastructure",
      status: cbf.h_disk <= 0 || cbf.h_swap <= 0 ? "BREACH" : "INTERVENE",
      action: cbf.required_reflex,
      detail: `h_disk=${cbf.h_disk.toFixed(1)} cbf_disk_margin=${cbf.cbf_disk_margin.toFixed(1)}`,
    });
  } else if (providers < 2) {
    directives.push({
      domain: "Infrastructure",
      status: "BREACH",
      action: "RESTORE_MULTI_PROVIDER_DIVERSITY",
      detail: `cloud_provider_count=${providers} < 2 (SPOF)`,
    });
  } else {
    directives.push({
      domain: "Infrastructure",
      status: "SAFE",
      action: cbf.required_reflex,
      detail: `cbf_disk_margin=${cbf.cbf_disk_margin.toFixed(1)} providers=${providers}`,
    });
  }

  // 5. Delivery (D_t)
  const del = s.delivery || {};
  const lyap = verifyLyapunovProgress(del.prev_defect_potential, del.curr_defect_potential, del.min_lyapunov_drop);
  const q = checkQueueStability(del.arrival_rate_per_hr, del.certifier_service_rate_per_hr);
  if (lyap.blind || q.blind) {
    directives.push({
      domain: "Delivery",
      status: "BLIND",
      action: "MEASURE_DELIVERY_RATES",
      detail: lyap.blind ? lyap.error : q.error,
    });
  } else if (!lyap.ok) {
    directives.push({
      domain: "Delivery",
      status: "INTERVENE",
      action: "HALT_RETRY_SWITCH_STRATEGY",
      detail: lyap.error,
    });
  } else if (!q.ok) {
    directives.push({
      domain: "Delivery",
      status: "BREACH",
      action: "BACKPRESSURE_PARK_NEW_LANES",
      detail: q.error,
    });
  } else {
    directives.push({
      domain: "Delivery",
      status: "SAFE",
      action: "NOMINAL_ADMISSION",
      detail: `lyapunov_delta=${lyap.delta.toFixed(3)} queue_rho=${q.rho.toFixed(3)}`,
    });
  }

  // 6. Economics (E_t)
  const e = s.economics || {};
  if (!Number.isInteger(e.budget_remaining_minor) || !Number.isInteger(e.billing_class_collisions)) {
    directives.push({
      domain: "Economics",
      status: "BLIND",
      action: "READ_BUDGET_LEDGER",
      detail: "budget or billing-collision telemetry absent",
    });
  } else if (e.billing_class_collisions > 0) {
    directives.push({
      domain: "Economics",
      status: "BREACH",
      action: "SEVER_CROSS_CLASS_FALLBACK",
      detail: `billing_class_collisions=${e.billing_class_collisions}`,
    });
  } else if (e.budget_remaining_minor <= 0) {
    directives.push({
      domain: "Economics",
      status: "BREACH",
      action: "ROUTE_TO_FREE_FLOOR",
      detail: `budget_remaining_minor=${e.budget_remaining_minor}`,
    });
  } else {
    directives.push({
      domain: "Economics",
      status: "SAFE",
      action: "NOMINAL_BUDGET",
      detail: `budget_remaining_minor=${e.budget_remaining_minor}`,
    });
  }

  // 7. Attention (A_t)
  const a = s.attention || {};
  if (!Number.isInteger(a.pending_founder_interrupts) || !Number.isInteger(a.max_founder_interrupts)) {
    directives.push({
      domain: "Attention",
      status: "BLIND",
      action: "MEASURE_FOUNDER_ATTENTION",
      detail: "attention telemetry absent",
    });
  } else if (a.pending_founder_interrupts > a.max_founder_interrupts) {
    directives.push({
      domain: "Attention",
      status: "INTERVENE",
      action: "COALESCE_AND_SUPPRESS_LOW_SIGNAL_ALERTS",
      detail: `pending=${a.pending_founder_interrupts} > max=${a.max_founder_interrupts}`,
    });
  } else {
    directives.push({
      domain: "Attention",
      status: "SAFE",
      action: "NOMINAL_ATTENTION",
      detail: `pending=${a.pending_founder_interrupts}`,
    });
  }

  // Continuity and survival are model evidence, never production certificates.
  // Preserve every hard breach and make absent or adverse evidence visible in
  // the existing Infrastructure domain instead of allowing a false SAFE.
  const continuity = s.continuity?.schema === "meridian.continuity.capacity.v2"
    ? evaluateContinuityV2(s.continuity, s.continuity_at_ms)
    : evaluateContinuity(s.continuity, s.continuity_at_ms);
  const survival = survivalClock(s.survival, s.continuity_at_ms);
  const infra = directives.find(d => d.domain === "Infrastructure");
  const shortfall = ["NOMINAL_SHORTFALL", "N_MINUS_ONE_SHORTFALL", "FAULT_SHORTFALL"].includes(continuity.state);
  const blind = continuity.state.startsWith("UNKNOWN") || survival.state === "UNKNOWN";
  const insufficient = survival.state === "INTERVENTION_WINDOW_INSUFFICIENT";
  const essentialOnly = continuity.state === "MODEL_ESSENTIAL_ONLY_FEASIBLE";
  if (infra.status === "SAFE") {
    if (shortfall || insufficient || essentialOnly) {
      infra.status = "INTERVENE";
      infra.action = "QUALIFY_RECOVERY_CAPACITY_AND_RECONCILE_SURVIVAL_WINDOW";
    } else if (blind) {
      infra.status = "BLIND";
      infra.action = "OBTAIN_FRESH_CONTINUITY_AND_SURVIVAL_EVIDENCE";
    }
  }
  infra.detail += `; continuity=${continuity.state}; survival=${survival.state}`;
  infra.continuity_model = {state: continuity.state, authority: continuity.authority, operational_certified: false};
  infra.survival_model = {state: survival.state, margin_ms: survival.margin_ms, authority: survival.authority};
  const overall_status = directives.some((d) => d.status === "BREACH")
    ? "BREACH"
    : directives.some((d) => d.status === "BLIND")
      ? "BLIND"
      : directives.some((d) => d.status === "INTERVENE")
        ? "INTERVENE"
        : "SAFE";

  return {
    schema: CONTROL_SCHEMA,
    overall_status,
    invariants: {
      obligations_conserved: obl.ok,
      cbf_safe: cbfSafe,
      lyapunov_convergent: lyap.ok,
      queue_stable: q.ok,
      queue_rho: q.rho,
    },
    cbf_verdict: cbf,
    continuity,
    survival,
    session_evidence: s.session_evidence ?? null,
    directives,
  };
}

/**
 * Derive live 7-domain EstateState x_hat_t directly from an EstateLiveStateDO snapshot.
 * Missing telemetry stays null/undefined so superviseEstate marks that domain BLIND honestly.
 */
export function deriveEstateStateFromSnapshot(snapshot) {
  const subjects = (snapshot && snapshot.subjects) || {};
  const entries = Object.entries(subjects);
  const totalSubjects = entries.length;
  const blindCount = Array.isArray(snapshot?.blind) ? snapshot.blind.length : 0;

  const liveVal = (key) => {
    const rec = subjects[key];
    return rec && rec.status !== "BLIND" ? rec.value : null;
  };

  // Explicit control telemetry subjects when ingested by producers
  const oblRec = liveVal("control:obligations");
  const hostRec = liveVal("control:host");
  const delRec = liveVal("control:delivery");
  const econRec = liveVal("control:economics");
  const attnRec = liveVal("control:attention");
  const wfRec = liveVal("control:workforce");
  const infraRec = liveVal("control:infra");

  const sessionEvidence=projectSessionEvidence(snapshot);
  // Session activity and verified mission progress are distinct. An admission,
  // steering command or heartbeat cannot establish progress or fitness.
  const activeSessions=sessionEvidence.counts.running;
  const stagnantSessions=null;

  return {
    intent: oblRec || {},
    knowledge:
      totalSubjects > 0
        ? {
            freshness_ratio: (totalSubjects - blindCount) / totalSubjects,
            blind_fraction: blindCount / totalSubjects,
            contradiction_count: Number.isInteger(liveVal("control:knowledge")?.contradiction_count)
              ? liveVal("control:knowledge").contradiction_count
              : 0,
          }
        : {},
    workforce: wfRec
      ? {
          ...wfRec,
          active_agents: Number.isInteger(wfRec.active_agents) ? wfRec.active_agents : activeSessions,
          stagnant_agents: Number.isInteger(wfRec.stagnant_agents) ? wfRec.stagnant_agents : stagnantSessions,
        }
      : {},
    session_evidence: sessionEvidence,
    resources: hostRec || {},
    delivery: delRec || {},
    economics: econRec || {},
    attention: attnRec || {},
    continuity: subjects["control:continuity"]?.status === "DIRECT" ? subjects["control:continuity"].value : null,
    survival: subjects["control:survival"]?.status === "DIRECT" ? subjects["control:survival"].value : null,
    continuity_at_ms: typeof snapshot?.as_of === "string" ? Date.parse(snapshot.as_of) : snapshot?.as_of,
    cloud_provider_count: Number.isInteger(infraRec?.cloud_provider_count)
      ? infraRec.cloud_provider_count
      : null,
  };
}

// Continuity feasibility, NOT a production certificate or a routing authority.
// Single commensurate capacity unit per study. Groups model a shared quota /
// capacity constraint; domains model common-cause failure. Multi-resource,
// quorum, fencing, latency, data residency and RTO constraints must be verified
// by the actual consumers before any transition can be authorised.
export function evaluateContinuity(input, now) {
  const unknown=(reason)=>({state:"UNKNOWN",reason,authority:"simulation_only",operational_certified:false});
  const id=x=>typeof x==="string"&&/^[a-zA-Z0-9._:/-]{1,80}$/.test(x);
  const count=x=>Number.isSafeInteger(x)&&x>=0&&x<=1000000;
  const domains=x=>Array.isArray(x)&&x.length<=12&&x.every(id)&&new Set(x).size===x.length;
  if(!input||input.schema!=="meridian.continuity.capacity.v1"||
    !id(input.capacity_unit)||!Number.isFinite(now)||now<=0)return unknown("invalid schema, capacity unit or clock");
  const {services,pools,groups}=input;
  if(![services,pools,groups].every(x=>Array.isArray(x)&&x.length>0&&x.length<=24))return unknown("missing or oversized inventory");
  const fresh=x=>Number.isFinite(x.observed_at_ms)&&x.observed_at_ms>0&&x.observed_at_ms<=now&&now-x.observed_at_ms<=300000;
  if(!groups.every(x=>x&&id(x.id)&&count(x.capacity_lower)&&count(x.reserved)&&x.reserved<=x.capacity_lower&&domains(x.domains)&&fresh(x)))
    return unknown("invalid, stale or incomplete shared capacity evidence");
  const gm=new Map(groups.map(x=>[x.id,x]));
  if(gm.size!==groups.length)return unknown("duplicate group identity");
  if(!pools.every(x=>x&&id(x.id)&&gm.has(x.group_id)&&count(x.capacity_lower)&&count(x.reserved)&&x.reserved<=x.capacity_lower&&
     domains(x.domains)&&x.domains.length>0&&typeof x.ready==="boolean"&&fresh(x)))
    return unknown("invalid, stale or incomplete pool evidence");
  const pm=new Map(pools.map(x=>[x.id,x]));
  if(pm.size!==pools.length)return unknown("duplicate pool identity");
  if(!services.every(x=>x&&id(x.id)&&count(x.minimum)&&count(x.desired)&&x.desired>=x.minimum&&
     x.desired>0&&Array.isArray(x.eligible_pools)&&x.eligible_pools.length>0&&
     x.eligible_pools.every(k=>pm.has(k))&&new Set(x.eligible_pools).size===x.eligible_pools.length))
    return unknown("invalid service demand or capability mapping");
  if(new Set(services.map(x=>x.id)).size!==services.length)return unknown("duplicate service identity");
  const minimum=services.reduce((n,x)=>n+x.minimum,0),desired=services.reduce((n,x)=>n+x.desired,0);
  if(minimum<=0)return unknown("no essential service floor declared");
  const faults=[...new Set([...pools,...groups].flatMap(x=>x.domains))].sort();
  if(faults.length>48)return unknown("fault domain inventory exceeds bound");
  // Edmonds-Karp integer max flow: demand -> eligible pools -> quota groups.
  // Reverse residual edges permit reassignment of an earlier flexible service
  // to avoid starving a constrained service. Each unit is counted exactly once.
  function allocate(alive,field){
    const live=pools.filter(x=>alive.has(x.id)).sort((a,b)=>a.id.localeCompare(b.id));
    const ss=[...services].sort((a,b)=>a.id.localeCompare(b.id));
    const gg=[...groups].sort((a,b)=>a.id.localeCompare(b.id));
    const N=2+ss.length+live.length+gg.length,src=0,sink=N-1;
    const adj=Array.from({length:N},()=>[]);
    function edge(u,v,c){
      const f={to:v,cap:c,original:c,rev:adj[v].length},r={to:u,cap:0,original:0,rev:adj[u].length};
      adj[u].push(f);adj[v].push(r);return f;
    }
    const pidx=new Map(live.map((x,j)=>[x.id,1+ss.length+j]));
    const gidx=new Map(gg.map((x,j)=>[x.id,1+ss.length+live.length+j]));
    const refs=[];
    for(let j=0;j<ss.length;j++){
      const x=ss[j],u=j+1,need=x[field],supply=edge(src,u,need),out=[];
      for(const pool of [...x.eligible_pools].sort())if(pidx.has(pool))out.push({pool,edge:edge(u,pidx.get(pool),need)});
      refs.push({service:x.id,need,supply,out});
    }
    for(const x of live)edge(pidx.get(x.id),gidx.get(x.group_id),x.capacity_lower-x.reserved);
    for(const x of gg)edge(gidx.get(x.id),sink,x.capacity_lower-x.reserved);
    let flow=0;
    for(;;){
      const parent=Array(N).fill(null),queue=[src];parent[src]={u:src};
      for(let k=0;k<queue.length&&!parent[sink];k++){
        const u=queue[k];
        for(let j=0;j<adj[u].length;j++){const e=adj[u][j];if(e.cap>0&&!parent[e.to]){parent[e.to]={u,j};queue.push(e.to);}}
      }
      if(!parent[sink])break;
      let inc=Infinity;
      for(let v=sink;v!==src;){const {u,j}=parent[v];inc=Math.min(inc,adj[u][j].cap);v=u;}
      for(let v=sink;v!==src;){const {u,j}=parent[v],e=adj[u][j];e.cap-=inc;adj[v][e.rev].cap+=inc;v=u;}
      flow+=inc;
    }
    return {served:flow,demand:refs.reduce((n,r)=>n+r.need,0),
      assignments:refs.map(r=>({service:r.service,demand:r.need,served:r.supply.original-r.supply.cap,
       pools:r.out.map(o=>({pool:o.pool,units:o.edge.original-o.edge.cap})).filter(o=>o.units>0)}))};
  }
  const cases=[{kind:"nominal",id:null},...pools.map(x=>({kind:"pool",id:x.id})),...faults.map(x=>({kind:"domain",id:x}))];
  const scenarios=cases.map(c=>{
    const live=new Set(pools.filter(x=>x.ready&&!(c.kind==="pool"&&x.id===c.id)&&
      !(c.kind==="domain"&&(x.domains.includes(c.id)||gm.get(x.group_id).domains.includes(c.id)))).map(x=>x.id));
    const essential=allocate(live,"minimum");
    // Full-demand allocation is a separate feasibility test, NOT an instruction
    // to give discretionary traffic priority over essential demand.
    const full=allocate(live,"desired");
    return {failure:c,available_pools:[...live].sort(),essential,full,
      essential_feasible:essential.served===minimum,full_feasible:full.served===desired,
      essential_shortfall:minimum-essential.served,full_shortfall:desired-full.served};
  });
  const nominal=scenarios[0],worst=[...scenarios].sort((a,b)=>b.essential_shortfall-a.essential_shortfall||b.full_shortfall-a.full_shortfall)[0];
  const essentialOk=scenarios.every(x=>x.essential_feasible),fullOk=scenarios.every(x=>x.full_feasible);
  return {state:!nominal.essential_feasible?"NOMINAL_SHORTFALL":!essentialOk?"N_MINUS_ONE_SHORTFALL":fullOk?"MODEL_FULL_DEMAND_FEASIBLE":"MODEL_ESSENTIAL_ONLY_FEASIBLE",
    capacity_unit:input.capacity_unit,minimum_demand:minimum,desired_demand:desired,
    scenario_count:scenarios.length,essential_n_minus_one_feasible:essentialOk,full_n_minus_one_feasible:fullOk,
    worst_case:worst.failure,maximum_essential_shortfall:worst.essential_shortfall,scenarios,
    limitations:"conditional on supplied inventory, lower capacity bounds, demand and domain mapping; not an independent proof of readiness, quorum, RTO or recovery",
    authority:"simulation_only",operational_certified:false};
}

// Continuity v2: exact bounded discrete placement with multiple simultaneous
// resource constraints, overlapping quota groups, and common-cause faults.
// Input is a hypothesis, not a signed attestation. No live action or certification.
export function evaluateContinuityV2(input, now) {
  const unknown=reason=>({state:"UNKNOWN",reason,authority:"simulation_only",operational_certified:false});
  const id=x=>typeof x==="string"&&/^[a-zA-Z0-9._:/-]{1,80}$/.test(x);
  const nat=x=>Number.isSafeInteger(x)&&x>=0&&x<=1000000;
  const list=(x,max)=>Array.isArray(x)&&x.length<=max&&x.every(id)&&new Set(x).size===x.length;
  if(!input||input.schema!=="meridian.continuity.capacity.v2"||!Number.isFinite(now)||now<=0)
    return unknown("invalid schema or clock");
  const {dimensions,pools,groups,services}=input;
  if(!list(dimensions,8)||!dimensions.length||![pools,groups,services].every(x=>Array.isArray(x)&&x.length>0&&x.length<=16))
    return unknown("incomplete or oversized inventory");
  const vec=x=>x&&typeof x==="object"&&!Array.isArray(x)&&Object.keys(x).length===dimensions.length&&dimensions.every(k=>Object.hasOwn(x,k)&&nat(x[k]));
  const fresh=x=>Number.isFinite(x.observed_at_ms)&&x.observed_at_ms>0&&x.observed_at_ms<=now&&now-x.observed_at_ms<=300000;
  const bounded=x=>x&&id(x.id)&&vec(x.capacity)&&vec(x.reserved)&&dimensions.every(k=>x.reserved[k]<=x.capacity[k])&&list(x.domains,12)&&fresh(x);
  if(!groups.every(bounded)||!pools.every(x=>bounded(x)&&x.domains.length>0&&typeof x.ready==="boolean"&&list(x.groups,8)&&x.groups.length>0))
    return unknown("invalid or stale capacity evidence");
  const gm=new Map(groups.map(x=>[x.id,x])),pm=new Map(pools.map(x=>[x.id,x]));
  if(gm.size!==groups.length||pm.size!==pools.length||pools.some(x=>x.groups.some(g=>!gm.has(g))))return unknown("unresolved quota or pool identity");
  if(!services.every(x=>x&&id(x.id)&&nat(x.minimum)&&nat(x.desired)&&x.desired>=x.minimum&&x.desired>0&&
    vec(x.per_unit)&&dimensions.some(k=>x.per_unit[k]>0)&&list(x.eligible_pools,16)&&x.eligible_pools.length>0&&
    x.eligible_pools.every(p=>pm.has(p))))return unknown("invalid service demand or eligibility");
  if(new Set(services.map(x=>x.id)).size!==services.length||services.reduce((s,x)=>s+x.minimum,0)===0||
    services.reduce((s,x)=>s+x.desired,0)>64)return unknown("duplicate services or discrete study too large");
  const domains=[...new Set([...pools,...groups].flatMap(x=>x.domains))].sort();
  if(domains.length>32)return unknown("fault inventory too large");
  const compound=input.compound_faults??[];
  if(!Array.isArray(compound)||compound.length>8||!compound.every(x=>x&&id(x.id)&&list(x.domains,8)&&list(x.pools,8)&&
    x.domains.length+x.pools.length>=2&&x.domains.every(d=>domains.includes(d))&&x.pools.every(p=>pm.has(p)))||
    new Set(compound.map(x=>x.id)).size!==compound.length)return unknown("invalid compound faults");
  const cases=[{id:"nominal",kind:"nominal",pools:[],domains:[]},
    ...pools.map(x=>({id:x.id,kind:"pool",pools:[x.id],domains:[]})),
    ...domains.map(d=>({id:d,kind:"domain",pools:[],domains:[d]})),
    ...compound.map(x=>({...x,kind:"compound"}))];
  let budget=50000;
  function place(live,field){
    const ss=[...services].sort((a,b)=>a.eligible_pools.filter(p=>live.has(p)).length-b.eligible_pools.filter(p=>live.has(p)).length||a.id.localeCompare(b.id));
    const remaining=new Map([...live].map(p=>[p,dimensions.map(k=>pm.get(p).capacity[k]-pm.get(p).reserved[k])]));
    const shared=new Map(groups.map(g=>[g.id,dimensions.map(k=>g.capacity[k]-g.reserved[k])]));
    const units=ss.flatMap(s=>Array.from({length:s[field]},(_,n)=>({s,n})));
    const chosen=[];
    let exhausted=false;
    function search(i){
      if(i===units.length)return true;
      if(--budget<0){exhausted=true;return false;}
      const {s}=units[i],need=dimensions.map(k=>s.per_unit[k]);
      for(const pid of s.eligible_pools.filter(p=>live.has(p)).sort()){
        const p=pm.get(pid),caps=[remaining.get(pid),...p.groups.map(g=>shared.get(g))];
        if(caps.some(c=>c.some((v,j)=>v<need[j])))continue;
        for(const c of caps)for(let j=0;j<need.length;j++)c[j]-=need[j];
        chosen.push({service:s.id,pool:pid});
        if(search(i+1))return true;
        chosen.pop();
        for(const c of caps)for(let j=0;j<need.length;j++)c[j]+=need[j];
        if(exhausted)return false;
      }
      return false;
    }
    const ok=search(0);
    return {state:ok?"FEASIBLE":exhausted?"UNKNOWN_SEARCH_BUDGET":"INFEASIBLE",units:units.length,placement:ok?chosen:null};
  }
  const scenarios=cases.map(c=>{
    const down=new Set(c.domains);
    const live=new Set(pools.filter(p=>p.ready&&!c.pools.includes(p.id)&&!p.domains.some(d=>down.has(d))&&
      !p.groups.some(g=>gm.get(g).domains.some(d=>down.has(d)))).map(p=>p.id));
    return {failure:{kind:c.kind,id:c.id},survivors:[...live].sort(),essential:place(live,"minimum"),full:place(live,"desired")};
  });
  const anyUnknown=scenarios.some(s=>[s.essential.state,s.full.state].includes("UNKNOWN_SEARCH_BUDGET"));
  const essential=scenarios.every(s=>s.essential.state==="FEASIBLE");
  const full=scenarios.every(s=>s.full.state==="FEASIBLE");
  const failures=scenarios.filter(s=>s.essential.state==="INFEASIBLE").map(s=>s.failure);
  return {state:scenarios[0].essential.state==="INFEASIBLE"?"NOMINAL_SHORTFALL":failures.length?"FAULT_SHORTFALL":anyUnknown?"UNKNOWN_SEARCH_BUDGET":
    full?"MODEL_FULL_DEMAND_FEASIBLE":essential?"MODEL_ESSENTIAL_ONLY_FEASIBLE":"UNKNOWN",
    essential_feasible:essential,full_feasible:full,scenario_count:scenarios.length,dimensions,
    failed_essential_scenarios:failures,scenarios,search_budget_remaining:Math.max(0,budget),
    risk: continuityRisk(scenarios,input.risk,now),
    twin: simulateRecoveryTwin(scenarios,input.risk,input.recovery_timing,now),
    authority:"simulation_only",operational_certified:false,
    limitations:"conditional on declared capacity, demand, fault domains and eligibility; does not establish real readiness, data integrity, quorum, fencing or recovery time"};
}

// Exact bounds over an explicitly disjoint joint scenario distribution.
// Common-cause and compound probabilities are supplied jointly, never computed
// by multiplying marginal failure rates. Unmodelled/unknown mass is charged to
// the upper bound. This is scenario risk, not a calibrated production forecast.
export function continuityRisk(scenarios, risk, now) {
  const unknown=reason=>({state:"UNKNOWN",reason,essential_failure_lower:null,essential_failure_upper:null,authority:"simulation_only"});
  if(!risk||risk.schema!=="meridian.continuity.joint-risk.v1"||
     !Number.isFinite(now)||!Number.isFinite(risk.observed_at_ms)||risk.observed_at_ms<=0||
     risk.observed_at_ms>now||now-risk.observed_at_ms>300000||
     !Number.isSafeInteger(risk.horizon_ms)||risk.horizon_ms<=0||
     !Array.isArray(risk.masses)||!risk.masses.length||risk.masses.length>64||
     !Array.isArray(scenarios)||!scenarios.length)return unknown("missing or invalid joint scenario assumptions");
  const key=(kind,id)=>JSON.stringify([kind,id]);
  const byKey=new Map(scenarios.map(s=>[key(s.failure.kind,s.failure.id),s]));
  if(byKey.size!==scenarios.length)return unknown("duplicate scenario identity");
  const seen=new Set();
  // Integer parts per billion avoid floating point probability over-allocation.
  const scale=1000000000;
  let total=0,failed=0,uncertain=0;
  for(const m of risk.masses){
    if(!m||!Number.isSafeInteger(m.mass_ppb)||m.mass_ppb<0||m.mass_ppb>scale)
      return unknown("invalid scenario probability mass");
    const k=key(m.kind,m.id),s=byKey.get(k);
    if(!s||seen.has(k))return unknown("unresolved or duplicate probability scenario");
    seen.add(k);total+=m.mass_ppb;
    if(total>scale)return unknown("joint probability mass exceeds one");
    if(s.essential.state==="INFEASIBLE")failed+=m.mass_ppb;
    else if(s.essential.state!=="FEASIBLE")uncertain+=m.mass_ppb;
  }
  const residual=scale-total;
  return {state:"CONDITIONAL_RISK_BOUNDS",horizon_ms:risk.horizon_ms,
    essential_failure_lower:failed/scale,essential_failure_upper:(failed+uncertain+residual)/scale,
    modelled_mass:total/scale,unmodelled_mass:residual/scale,unresolved_mass:uncertain/scale,
    assumptions:"caller-supplied mutually exclusive joint scenario masses; not independently validated",
    authority:"simulation_only",operational_certified:false};
}

// Conservative survival clock: use a LOWER time-to-boundary estimate and
// UPPER durations. Uncertainty bounds are external inputs, never manufactured
// from a point prediction. A favourable model cannot override a safety breach.
export function survivalClock(input,now){
  const unknown=reason=>({state:"UNKNOWN",reason,margin_ms:null,authority:"advisory_only"});
  if(!input||!Number.isFinite(now)||!Number.isFinite(input.observed_at_ms)||input.observed_at_ms<=0||
    input.observed_at_ms>now||now-input.observed_at_ms>300000)return unknown("missing or stale observation");
  const keys=["failure_lower_ms","detect_upper_ms","decide_upper_ms","recover_upper_ms"];
  if(!keys.every(k=>Number.isFinite(input[k])&&input[k]>=0))return unknown("missing conservative bounds");
  const age=now-input.observed_at_ms;
  const margin=Math.max(0,input.failure_lower_ms-age)-input.detect_upper_ms-input.decide_upper_ms-input.recover_upper_ms;
  return {state:margin>0?"MODEL_RECOVERY_WINDOW":"INTERVENTION_WINDOW_INSUFFICIENT",margin_ms:margin,
    remaining_failure_lower_ms:Math.max(0,input.failure_lower_ms-age),bounds:"supplied_not_independently_certified",authority:"advisory_only"};
}

// Recovery planning is deliberately not a write capability. Unknown replacement
// readiness cannot justify planned withdrawal. Mandatory containment is never delayed.
export function continuityDecision({unsafe,withdrawal,placement,clock,unsettled_effects,independent_proofs}={}){
  const result=(state,action)=>({state,action,authority:"advisory_only",authorises_effect:false});
  if(unsafe===true)return result("CONTAIN_AND_RECONCILE","CONTAIN_UNSAFE_INSTANCE_AND_PRESERVE_DURABLE_CUSTODY");
  if(unsafe!==false||typeof withdrawal!=="boolean"||!Number.isSafeInteger(unsettled_effects)||unsettled_effects<0)
    return result("UNKNOWN","OBTAIN_CURRENT_SAFETY_AND_CUSTODY_EVIDENCE");
  if(unsettled_effects>0)return result("RECONCILE","RESOLVE_PENDING_EFFECTS_BEFORE_PLANNED_TRANSFER");
  if(clock?.state==="INTERVENTION_WINDOW_INSUFFICIENT")return result("AT_RISK","EXPEDITE_REPAIR_AND_QUALIFY_ALTERNATIVES");
  if(!withdrawal)return result("OBSERVE","MAINTAIN_SERVICE_AND_MEASURE_RECOVERABILITY");
  if(placement?.essential_feasible!==true||clock?.state!=="MODEL_RECOVERY_WINDOW")
    return result("PRESERVE","KEEP_SAFE_CAPABILITY_AVAILABLE_AND_QUALIFY_REPLACEMENT");
  // Counts alone do not establish proof independence, authenticity or exact
  // service/revision binding; require the existing authority to validate receipts.
  return result("REVIEW_TRANSFER",Number.isSafeInteger(independent_proofs)&&independent_proofs>=3?
    "REQUEST_EXISTING_AUTHORITY_VALIDATE_EXACT_RECOVERY_RECEIPTS":"OBTAIN_INDEPENDENT_RECOVERY_RECEIPTS");
}

// Stratified Monte Carlo of joint fault scenarios and paired recovery traces.
// Every positive-mass fault is sampled, including rare events. Paired traces
// preserve timing correlation. Exact empirical bounds remain the benchmark;
// sampling error is not uncertainty about future production reliability.
export function simulateRecoveryTwin(scenarios,risk,timing,now){
 const unknown=reason=>({state:"UNKNOWN",reason,authority:"simulation_only",operational_certified:false});
 const distribution=continuityRisk(scenarios,risk,now);
 if(distribution.state!=="CONDITIONAL_RISK_BOUNDS")return unknown("joint fault distribution unavailable");
 if(!timing||timing.schema!=="meridian.continuity.recovery-timing.v1"||
  !Number.isSafeInteger(timing.observed_at_ms)||timing.observed_at_ms<=0||timing.observed_at_ms>now||now-timing.observed_at_ms>300000||
  !Number.isSafeInteger(timing.seed)||timing.seed<1||timing.seed>4294967295||
  !Number.isSafeInteger(timing.draws_per_stratum)||timing.draws_per_stratum<32||timing.draws_per_stratum>1024||
  !Array.isArray(timing.strata)||timing.strata.length>64)return unknown("invalid timing model or simulation budget");
 const key=(kind,id)=>JSON.stringify([kind,id]);
 const byKey=new Map(scenarios.map(s=>[key(s.failure.kind,s.failure.id),s])),strata=new Map();
 const fields=["failure_ms","detect_ms","decide_ms","fence_ms","substitute_ms","verify_ms"];
 const validTime=v=>Number.isSafeInteger(v)&&v>=0&&v<=31536000000;
 const validId=v=>typeof v==="string"&&/^[A-Za-z0-9._:/-]{1,100}$/.test(v);
 let rowCount=0;
 for(const s of timing.strata){
  if(!s||!byKey.has(key(s.kind,s.id))||strata.has(key(s.kind,s.id))||!Array.isArray(s.rows)||s.rows.length>256)
   return unknown("invalid or duplicate timing stratum");
  const seen=new Set();
  for(const row of s.rows){
   if(!row||!validId(row.evidence_id)||seen.has(row.evidence_id)||!fields.every(k=>validTime(row[k]))||typeof row.recovered!=="boolean")
    return unknown("invalid or duplicate paired recovery trajectory");
   seen.add(row.evidence_id);
  }
  rowCount+=s.rows.length;if(rowCount>4096)return unknown("timing evidence budget exceeded");
  strata.set(key(s.kind,s.id),s.rows);
 }
 let rng=timing.seed>>>0;
 const random=()=>{rng^=rng<<13;rng^=rng>>>17;rng^=rng<<5;return (rng>>>0)/4294967296;};
 const missed=r=>!r.recovered||r.detect_ms+r.decide_ms+r.fence_ms+r.substitute_ms+r.verify_ms>=r.failure_ms;
 const details=[];
 let exact=0,simulated=0,unresolved=distribution.unmodelled_mass,weightSquares=0,draws=0;
 const masses=[...risk.masses].sort((a,b)=>key(a.kind,a.id).localeCompare(key(b.kind,b.id)));
 for(const m of masses){
  if(m.mass_ppb===0)continue;
  const k=key(m.kind,m.id),scenario=byKey.get(k),p=m.mass_ppb/1000000000;
  const record={kind:m.kind,id:m.id,mass:p};
  if(scenario.essential.state==="INFEASIBLE"){
   exact+=p;simulated+=p;details.push({...record,state:"CAPACITY_SHORTFALL",empirical_miss:1,simulated_miss:1});continue;
  }
  if(scenario.essential.state!=="FEASIBLE"){
   unresolved+=p;details.push({...record,state:"UNRESOLVED_CAPACITY"});continue;
  }
  if(m.kind==="nominal"){
   details.push({...record,state:"NOMINAL_PLACEMENT_ONLY",empirical_miss:0,simulated_miss:0});continue;
  }
  const rows=strata.get(k);
  if(!rows||rows.length<8){
   unresolved+=p;details.push({...record,state:"INSUFFICIENT_TIMING_EVIDENCE",observations:rows?.length??0});continue;
  }
  const outcomes=[...rows].sort((a,b)=>a.evidence_id.localeCompare(b.evidence_id)).map(missed);
  const empirical=outcomes.filter(Boolean).length/outcomes.length;
  let failures=0;
  for(let i=0;i<timing.draws_per_stratum;i++)if(outcomes[Math.floor(random()*outcomes.length)])failures++;
  const estimated=failures/timing.draws_per_stratum;
  exact+=p*empirical;simulated+=p*estimated;
  weightSquares+=p*p/timing.draws_per_stratum;draws+=timing.draws_per_stratum;
  details.push({...record,state:"PAIRED_EMPIRICAL_RESAMPLING",observations:rows.length,draws:timing.draws_per_stratum,
   empirical_miss:empirical,simulated_miss:estimated});
 }
 const cap=v=>Math.min(1,Math.max(0,v));
 // Weighted Hoeffding bound for ideal independent Monte Carlo draws only.
 const error=Math.sqrt(Math.log(40)*weightSquares/2);
 return {state:"CONDITIONAL_RECOVERY_TWIN",authority:"simulation_only",operational_certified:false,
  horizon_ms:risk.horizon_ms,seed:timing.seed,draws,observations:rowCount,
  empirical_lower:cap(exact),empirical_upper:cap(exact+unresolved),unresolved_mass:cap(unresolved),
  simulated_lower:cap(simulated-error),simulated_upper:cap(simulated+error+unresolved),
  simulation_error_95:error,scenarios:details,
  assumptions:"caller-supplied joint masses and paired timing rows; nominal placement excludes unmodelled hazards; no independent validation or production guarantee"};
}

// Join existing telemetry to the canonical session index. A current identity
// match is attribution only; it does not certify an effect, historical event,
// lease, training label or mission outcome. Unknown references stay visible.
export function projectSessionEvidence(snapshot){
 const subjects=snapshot?.subjects??{},now=typeof snapshot?.as_of==="string"?Date.parse(snapshot.as_of):snapshot?.as_of;
 const counts={registered:0,running:0,interrupted:0,completed:0,failed:0,unknown:0,identity_verified:0};
 const sessions=new Map(),links=[];
 const fresh=(r,ttl)=>r?.status==="DIRECT"&&Number.isFinite(now)&&Number.isFinite(r.ts)&&r.ts<=now&&now-r.ts<=ttl;
 for(const [k,r] of Object.entries(subjects)){
  if(!k.startsWith("agent-session:"))continue;
  counts.registered++;
  const v=r?.value,id=k.slice("agent-session:".length);
  if(!fresh(r,300000)||r.source!=="agent-session-do"||v?.schema!=="meridian.agent-session.lifecycle.v1"||
     v.session_id!==id||!Number.isSafeInteger(v.event_seq)||v.event_seq<1||
     !["RUNNING","INTERRUPTED","COMPLETED","FAILED"].includes(v.status)){
   counts.unknown++;continue;
  }
  counts[v.status.toLowerCase()]++;
  if(v.identity_verified===true&&typeof v.quad_id==="string"&&v.quad_id)counts.identity_verified++;
  sessions.set(id,v);
 }
 const attribute=(subject,ref)=>{
  const v=sessions.get(ref?.session_id);
  const linked=!!v&&v.identity_verified===true&&typeof v.quad_id==="string"&&!!v.quad_id&&
    ref?.quad_id===v.quad_id&&Number.isSafeInteger(ref?.event_seq)&&ref.event_seq===v.event_seq;
  return {subject,session_id:typeof ref?.session_id==="string"?ref.session_id:null,
    event_seq:Number.isSafeInteger(ref?.event_seq)?ref.event_seq:null,
    state:linked?"CURRENT_IDENTITY_MATCH_ONLY":ref?.session_id?"REFERENCE_UNVERIFIED":"UNATTRIBUTED",operational_certified:false};
 };
 for(const [key,r] of Object.entries(subjects)){
  if(!key.startsWith("learning:")&&!key.startsWith("control:")&&!key.startsWith("heartbeat:"))continue;
  if(!fresh(r,300000)){links.push({subject:key,session_id:null,state:"STALE_OR_UNKNOWN",operational_certified:false});continue;}
  links.push(attribute(key,r.value?.session_ref));
 }
 return {schema:"meridian.session-evidence.v1",counts,links,
  attributed:links.filter(x=>x.state==="CURRENT_IDENTITY_MATCH_ONLY").length,
  authority:"observation_only",operational_certified:false};
}

// Exact historical lookup through the existing session DO, grouped per session.
// Bounded fan-out; unresolved references remain visible. Matching an event
// proves only that the referenced event exists, not that the telemetry was
// emitted by it or that an external effect was independently verified.
export async function resolveSessionLineage(snapshot,projection,readEvents){
 const subjects=snapshot?.subjects??{},groups=new Map(),links=projection.links.map(x=>({...x}));
 const id=/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;
 const eligible=l=>["REFERENCE_UNVERIFIED","CURRENT_IDENTITY_MATCH_ONLY"].includes(l.state);
 let requests=0;
 for(const l of links){
  if(!eligible(l))continue;
  const r=subjects[l.subject],ref=r?.value?.session_ref;
  if(!id.test(ref?.session_id??"")||!Number.isSafeInteger(ref?.event_seq)||ref.event_seq<1||
    typeof ref.quad_id!=="string"||!ref.quad_id){l.state="INCOMPLETE_REFERENCE";continue;}
  if(requests>=64||(!groups.has(ref.session_id)&&groups.size>=16)){l.state="LOOKUP_BUDGET_EXCEEDED";continue;}
  if(!groups.has(ref.session_id))groups.set(ref.session_id,[]);
  groups.get(ref.session_id).push({l,ref,r});requests++;
 }
 await Promise.all([...groups].map(async([sid,items])=>{
  let data;
  try{data=await readEvents(sid,[...new Set(items.map(x=>x.ref.event_seq))]);}catch{}
  if(data?.session_id!==sid||!Array.isArray(data.events)){for(const {l} of items)l.state="SESSION_READBACK_UNAVAILABLE";return;}
  for(const {l,ref,r} of items){
   const matches=data.events.filter(e=>e.event_seq===ref.event_seq);
   const e=matches.length===1?matches[0]:null,t=Date.parse(e?.event_at);
   l.state=e?.state==="VERIFIED_WORKER_EVENT"&&e.quad_id===ref.quad_id&&Number.isFinite(t)&&t<=r.ts?
    "HISTORICAL_EVENT_MATCH_ONLY":"REFERENCE_NOT_VERIFIED";
   if(l.state==="HISTORICAL_EVENT_MATCH_ONLY")l.event_at=e.event_at;
  }
 }));
 return {...projection,links,attributed:links.filter(x=>x.state==="HISTORICAL_EVENT_MATCH_ONLY").length,
  historical_matches:links.filter(x=>x.state==="HISTORICAL_EVENT_MATCH_ONLY").length,
  attempted_references:requests,authority:"observation_only",operational_certified:false};
}
