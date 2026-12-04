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

  // Also count live agent-session records already emitted by AgentSessionDO
  let activeSessions = 0;
  let stagnantSessions = 0;
  for (const [k, rec] of entries) {
    if (!k.startsWith("agent-session:") || rec.status === "BLIND") continue;
    const st = rec.value?.status;
    if (st === "RUNNING" || st === "ACTIVE") activeSessions += 1;
    if (st === "STAGNANT" || st === "STALLED") stagnantSessions += 1;
  }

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
    resources: hostRec || {},
    delivery: delRec || {},
    economics: econRec || {},
    attention: attnRec || {},
    cloud_provider_count: Number.isInteger(infraRec?.cloud_provider_count)
      ? infraRec.cloud_provider_count
      : null,
  };
}
