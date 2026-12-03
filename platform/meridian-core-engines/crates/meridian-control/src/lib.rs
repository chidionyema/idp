//! Engine 7: Whole-Estate Hierarchical Hybrid Control-Theory Engine (`meridian-control`).
//!
//! Implements the complete mathematical control-theoretic foundation for Meridian:
//!
//!   x_t = (I_t, K_t, W_t, R_t, D_t, E_t, A_t)
//!   x_{t+1} = F(x_t, u_t, d_t)
//!   y_t = H(x_t) + v_t
//!
//! Components:
//!   1. **Continuous-time Control Barrier Functions (CBF-7)**:
//!      `h_dot(x, u) + gamma * h(x) >= 0` (Nagumo forward invariance before resource cliffs).
//!   2. **Lyapunov Defect-Potential Convergence**:
//!      `V(x_{k+1}) - V(x_k) <= -min_drop` (halts non-convergent retry loops).
//!   3. **Queueing Stability**:
//!      `mu > 0` and `rho = lambda / mu < 1.0` (certifier admission backpressure).
//!   4. **Obligation Conservation Law**:
//!      `U_{t+1} = U_t + N_t - S_t - C_t` (zero silent obligation loss).
//!   5. **Recursive State Estimator (Kalman Observer + Epistemic Divergence Detector)**:
//!      Fuses noisy internal reports with authoritative external oracle measurements.
//!   6. **Empirical System Identification (OLS Dynamics Estimator)**:
//!      Identifies resource/delivery drift slopes & noise variance directly from telemetry traces.
//!   7. **Model Predictive Control (MPC) Counterfactual Simulator**:
//!      Simulates candidate interventions `u_t` over horizon `H` under disturbance `d_t`
//!      before actuation, certifying forward invariance & stability.
//!   8. **Hierarchical Distributed Supervisory Controller**:
//!      Coordinates all 7 domain controllers `(I, K, W, R, D, E, A)` with SHA-256 receipts.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

// ---------------------------------------------------------------------------
// 1. Dynamic CBF, Lyapunov, Queueing Stability & Obligation Conservation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostBarrierState {
    pub disk_free_mb: f64,
    pub disk_delta_mb_per_min: f64,
    pub swap_used_mb: f64,
    pub swap_delta_mb_per_min: f64,
    pub load_1m: f64,
    pub active_heavy_sessions: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CbfConfig {
    pub disk_floor_mb: f64,
    pub swap_ceiling_mb: f64,
    pub load_ceiling: f64,
    pub max_heavy_sessions: u32,
    /// Barrier decay rate gamma > 0: requires h_dot + gamma * h >= 0.
    pub gamma: f64,
}

impl Default for CbfConfig {
    fn default() -> Self {
        Self {
            disk_floor_mb: 1500.0,
            swap_ceiling_mb: 1500.0,
            load_ceiling: 8.0,
            max_heavy_sessions: 2,
            gamma: 0.5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CbfVerdict {
    pub safe_for_local_heavy_work: bool,
    pub h_disk: f64,
    pub cbf_disk_margin: f64,
    pub h_swap: f64,
    pub cbf_swap_margin: f64,
    pub required_reflex: String,
}

/// Evaluates forward invariance `h_dot(x, u) + gamma * h(x) >= 0` BEFORE the cliff is hit.
/// Fail-closed: non-finite inputs or `gamma <= 0` are refused as unsafe.
pub fn evaluate_cbf(state: &HostBarrierState, cfg: &CbfConfig) -> CbfVerdict {
    let inputs_finite = state.disk_free_mb.is_finite()
        && state.disk_delta_mb_per_min.is_finite()
        && state.swap_used_mb.is_finite()
        && state.swap_delta_mb_per_min.is_finite()
        && state.load_1m.is_finite()
        && cfg.disk_floor_mb.is_finite()
        && cfg.swap_ceiling_mb.is_finite()
        && cfg.load_ceiling.is_finite()
        && cfg.gamma.is_finite()
        && cfg.gamma > 0.0;

    if !inputs_finite {
        return CbfVerdict {
            safe_for_local_heavy_work: false,
            h_disk: f64::NEG_INFINITY,
            cbf_disk_margin: f64::NEG_INFINITY,
            h_swap: f64::NEG_INFINITY,
            cbf_swap_margin: f64::NEG_INFINITY,
            required_reflex: "BLIND_NON_FINITE_OR_INVALID_CBF_INPUT".to_string(),
        };
    }

    let h_disk = state.disk_free_mb - cfg.disk_floor_mb;
    let cbf_disk_margin = state.disk_delta_mb_per_min + cfg.gamma * h_disk;

    let h_swap = cfg.swap_ceiling_mb - state.swap_used_mb;
    let h_swap_dot = -state.swap_delta_mb_per_min;
    let cbf_swap_margin = h_swap_dot + cfg.gamma * h_swap;

    let safe = h_disk > 0.0
        && cbf_disk_margin >= 0.0
        && h_swap > 0.0
        && cbf_swap_margin >= 0.0
        && state.load_1m <= cfg.load_ceiling
        && state.active_heavy_sessions <= cfg.max_heavy_sessions;

    let required_reflex = if safe {
        "NOMINAL_LOCAL_ALLOWED".to_string()
    } else if h_disk <= 0.0 || h_swap <= 0.0 {
        "BREACH_SHED_LOAD_RECLAIM_AND_OFFLOAD_CLOUD_CI".to_string()
    } else {
        "PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI".to_string()
    };

    CbfVerdict {
        safe_for_local_heavy_work: safe,
        h_disk,
        cbf_disk_margin,
        h_swap,
        cbf_swap_margin,
        required_reflex,
    }
}

/// Lyapunov progress gate: rejects retry loops when defect potential fails to strictly decrease.
pub fn verify_lyapunov_progress(
    prev_potential: f64,
    curr_potential: f64,
    min_drop: f64,
) -> Result<f64, String> {
    if !prev_potential.is_finite()
        || !curr_potential.is_finite()
        || !min_drop.is_finite()
        || min_drop <= 0.0
    {
        return Err(
            "ERR_LYAPUNOV_BLIND_INPUT: potential and positive min_drop must be finite".to_string(),
        );
    }
    let delta = curr_potential - prev_potential;
    if delta > -min_drop {
        return Err(format!(
            "ERR_LYAPUNOV_NON_CONVERGENT: defect potential delta={delta:.3} failed required drop <= -{min_drop:.3}; halt retry and switch strategy"
        ));
    }
    Ok(delta)
}

/// Queueing stability check: `arrival_rate < service_rate` (prevents unbounded unsettled divergence).
pub fn check_queue_stability(
    arrival_rate_per_hr: f64,
    certifier_service_rate_per_hr: f64,
) -> Result<f64, String> {
    if !arrival_rate_per_hr.is_finite()
        || !certifier_service_rate_per_hr.is_finite()
        || arrival_rate_per_hr < 0.0
    {
        return Err(
            "ERR_QUEUE_BLIND_INPUT: arrival and service rates must be finite and non-negative"
                .to_string(),
        );
    }
    if certifier_service_rate_per_hr <= 0.0 {
        return Err(
            "ERR_QUEUE_CERTIFIER_STALLED: service rate mu <= 0; trip systemic admission backpressure"
                .to_string(),
        );
    }
    let rho = arrival_rate_per_hr / certifier_service_rate_per_hr;
    if rho >= 1.0 {
        return Err(format!(
            "ERR_QUEUE_UNSTABLE_BACKPRESSURE: utilization rho={rho:.2} >= 1.0; park new feature lanes until certifier drains"
        ));
    }
    Ok(rho)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObligationBalance {
    pub u_prev: i64,
    pub n_accepted: i64,
    pub s_settled: i64,
    pub c_cancelled: i64,
    pub u_expected: i64,
    pub u_actual: i64,
    pub delta: i64,
    pub conserved: bool,
}

/// Verifies the whole-estate Obligation Conservation Law:
/// `U_{t+1} = U_t + N_t - S_t - C_t`.
pub fn verify_obligation_balance(
    u_prev: i64,
    n_accepted: i64,
    s_settled: i64,
    c_cancelled: i64,
    u_actual: i64,
) -> Result<ObligationBalance, String> {
    if u_prev < 0 || n_accepted < 0 || s_settled < 0 || c_cancelled < 0 || u_actual < 0 {
        return Err(
            "ERR_OBLIGATION_BLIND_NEGATIVE_COUNT: conservation counts must be non-negative"
                .to_string(),
        );
    }
    let u_expected = u_prev + n_accepted - s_settled - c_cancelled;
    let delta = u_actual - u_expected;
    let balance = ObligationBalance {
        u_prev,
        n_accepted,
        s_settled,
        c_cancelled,
        u_expected,
        u_actual,
        delta,
        conserved: delta == 0,
    };
    if delta != 0 {
        return Err(format!(
            "ERR_OBLIGATION_CONSERVATION_BREACH: u_actual={u_actual} != u_expected={u_expected} (delta={delta})"
        ));
    }
    Ok(balance)
}

// ---------------------------------------------------------------------------
// 2. Recursive State Estimator (Kalman Observer + Epistemic Divergence)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScalarEstimate {
    pub mean: f64,
    pub variance: f64,
    pub kalman_gain: f64,
    pub innovation: f64,
}

/// 1D recursive Kalman state update:
/// `P^- = P_{t-1} + Q`, `K = P^- / (P^- + R)`, `x_hat = x^- + K * (y - x^-)`, `P = (1 - K) * P^-`.
pub fn kalman_update(
    prior_mean: f64,
    prior_variance: f64,
    process_variance_q: f64,
    observation_y: f64,
    measurement_variance_r: f64,
) -> Result<ScalarEstimate, String> {
    if !prior_mean.is_finite()
        || !prior_variance.is_finite()
        || !process_variance_q.is_finite()
        || !observation_y.is_finite()
        || !measurement_variance_r.is_finite()
        || prior_variance < 0.0
        || process_variance_q < 0.0
        || measurement_variance_r <= 0.0
    {
        return Err("ERR_ESTIMATOR_BLIND_INPUT: non-finite or non-positive variance".to_string());
    }
    let p_pred = prior_variance + process_variance_q;
    let k = p_pred / (p_pred + measurement_variance_r);
    let innovation = observation_y - prior_mean;
    let mean = prior_mean + k * innovation;
    let variance = (1.0 - k) * p_pred;
    Ok(ScalarEstimate {
        mean,
        variance,
        kalman_gain: k,
        innovation,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ObservationReconciliation {
    pub estimated_state: f64,
    pub uncertainty_std: f64,
    pub internal_external_residual: f64,
    pub epistemic_divergence: bool,
    pub authoritative_source: String,
}

/// Fuses an internal agent report (`y_internal`) with an authoritative external oracle
/// (`y_external`) using inverse-variance Kalman weighting (external oracle always carries
/// lower measurement variance than self-reports) and flags epistemic divergence when
/// `|y_internal - y_external| > divergence_threshold`.
pub fn reconcile_observation(
    prior_mean: f64,
    prior_variance: f64,
    y_internal: f64,
    internal_variance: f64,
    y_external: f64,
    external_variance: f64,
    divergence_threshold: f64,
) -> Result<ObservationReconciliation, String> {
    if !divergence_threshold.is_finite() || divergence_threshold < 0.0 {
        return Err("ERR_ESTIMATOR_INVALID_THRESHOLD".to_string());
    }
    let residual = (y_internal - y_external).abs();
    let divergent = residual > divergence_threshold;
    // When agent report diverges from external oracle, ignore the noisy internal claim
    // and update exclusively from the authoritative external probe (fail-closed epistemic hygiene).
    let step1 = if divergent {
        kalman_update(prior_mean, prior_variance, 0.0, y_external, external_variance)?
    } else {
        let mid = kalman_update(prior_mean, prior_variance, 0.0, y_internal, internal_variance)?;
        kalman_update(mid.mean, mid.variance, 0.0, y_external, external_variance)?
    };
    Ok(ObservationReconciliation {
        estimated_state: step1.mean,
        uncertainty_std: step1.variance.sqrt(),
        internal_external_residual: residual,
        epistemic_divergence: divergent,
        authoritative_source: if divergent {
            "EXTERNAL_ORACLE_OVERRULED_INTERNAL_REPORT".to_string()
        } else {
            "FUSED_INTERNAL_AND_EXTERNAL".to_string()
        },
    })
}

// ---------------------------------------------------------------------------
// 3. Empirical System Identification (OLS Dynamics Estimator)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IdentifiedLinearDynamics {
    pub slope_per_unit_t: f64,
    pub intercept: f64,
    pub residual_variance: f64,
    pub sample_count: usize,
}

/// Ordinary Least Squares identification of `y(t) = slope * t + intercept + noise`
/// from empirical `(t, y)` trace samples. Requires >= 2 distinct timestamps.
pub fn identify_linear_dynamics(samples: &[(f64, f64)]) -> Result<IdentifiedLinearDynamics, String> {
    if samples.len() < 2 {
        return Err("ERR_SYSID_INSUFFICIENT_SAMPLES: need >= 2 telemetry points".to_string());
    }
    if samples
        .iter()
        .any(|(t, y)| !t.is_finite() || !y.is_finite())
    {
        return Err("ERR_SYSID_NON_FINITE_SAMPLE".to_string());
    }
    let n = samples.len() as f64;
    let mean_t = samples.iter().map(|(t, _)| *t).sum::<f64>() / n;
    let mean_y = samples.iter().map(|(_, y)| *y).sum::<f64>() / n;

    let mut s_tt = 0.0;
    let mut s_ty = 0.0;
    for (t, y) in samples {
        let dt = *t - mean_t;
        s_tt += dt * dt;
        s_ty += dt * (*y - mean_y);
    }
    if s_tt <= 1e-12 {
        return Err("ERR_SYSID_DEGENERATE_TIMESTAMPS: zero variance in t".to_string());
    }
    let slope = s_ty / s_tt;
    let intercept = mean_y - slope * mean_t;
    let sse: f64 = samples
        .iter()
        .map(|(t, y)| {
            let err = *y - (slope * *t + intercept);
            err * err
        })
        .sum();
    let dof = (samples.len() as f64 - 2.0).max(1.0);
    Ok(IdentifiedLinearDynamics {
        slope_per_unit_t: slope,
        intercept,
        residual_variance: sse / dof,
        sample_count: samples.len(),
    })
}

// ---------------------------------------------------------------------------
// 4. Whole-Estate State Vector x_t = (I, K, W, R, D, E, A) & Hierarchical Supervisor
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IntentDomainState {
    pub u_prev: i64,
    pub n_accepted: i64,
    pub s_settled: i64,
    pub c_cancelled: i64,
    pub u_actual: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeDomainState {
    pub freshness_ratio: f64,
    pub blind_fraction: f64,
    pub contradiction_count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkforceDomainState {
    pub active_agents: u32,
    pub stagnant_agents: u32,
    pub fit_lanes: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeliveryDomainState {
    pub arrival_rate_per_hr: f64,
    pub certifier_service_rate_per_hr: f64,
    pub prev_defect_potential: f64,
    pub curr_defect_potential: f64,
    pub min_lyapunov_drop: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EconomicsDomainState {
    pub budget_remaining_minor: i64,
    pub burn_rate_minor_per_hr: f64,
    pub billing_class_collisions: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AttentionDomainState {
    pub pending_founder_interrupts: u32,
    pub max_founder_interrupts: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EstateState {
    pub intent: IntentDomainState,
    pub knowledge: KnowledgeDomainState,
    pub workforce: WorkforceDomainState,
    pub resources: HostBarrierState,
    pub delivery: DeliveryDomainState,
    pub economics: EconomicsDomainState,
    pub attention: AttentionDomainState,
    pub cloud_provider_count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DomainDirective {
    pub domain: String,
    pub status: String, // SAFE | INTERVENE | BREACH | BLIND
    pub action: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SupervisorDecision {
    pub overall_status: String, // SAFE | INTERVENE | BREACH | BLIND
    pub obligations_conserved: bool,
    pub cbf_safe: bool,
    pub lyapunov_convergent: bool,
    pub queue_stable: bool,
    pub queue_rho: Option<f64>,
    pub cbf_verdict: CbfVerdict,
    pub directives: Vec<DomainDirective>,
    pub receipt_sha256: String,
}

/// Hierarchical distributed supervisory controller over x_t = (I, K, W, R, D, E, A).
pub fn supervise_estate(state: &EstateState, cfg: &CbfConfig) -> SupervisorDecision {
    let mut directives: Vec<DomainDirective> = Vec::with_capacity(7);

    // 1. Intent domain (I_t): Obligation Conservation Law
    let (obligations_conserved, intent_dir) = match verify_obligation_balance(
        state.intent.u_prev,
        state.intent.n_accepted,
        state.intent.s_settled,
        state.intent.c_cancelled,
        state.intent.u_actual,
    ) {
        Ok(b) => (
            true,
            DomainDirective {
                domain: "Intent".to_string(),
                status: "SAFE".to_string(),
                action: "NOMINAL_CONSERVED".to_string(),
                detail: format!(
                    "U_actual={} == U_prev({})+N({})-S({})-C({})",
                    b.u_actual, b.u_prev, b.n_accepted, b.s_settled, b.c_cancelled
                ),
            },
        ),
        Err(err) => (
            false,
            DomainDirective {
                domain: "Intent".to_string(),
                status: "BREACH".to_string(),
                action: "CONSERVATION_FREEZE_AND_RECONCILE".to_string(),
                detail: err,
            },
        ),
    };
    directives.push(intent_dir);

    // 2. Knowledge domain (K_t)
    let knowledge_dir = if !state.knowledge.freshness_ratio.is_finite()
        || !state.knowledge.blind_fraction.is_finite()
    {
        DomainDirective {
            domain: "Knowledge".to_string(),
            status: "BLIND".to_string(),
            action: "REFRESH_EXTERNAL_ORACLES".to_string(),
            detail: "non-finite freshness or blind fraction".to_string(),
        }
    } else if state.knowledge.contradiction_count > 0 || state.knowledge.blind_fraction > 0.25 {
        DomainDirective {
            domain: "Knowledge".to_string(),
            status: "INTERVENE".to_string(),
            action: "RECONCILE_EPISTEMIC_GRAPH".to_string(),
            detail: format!(
                "contradictions={} blind_fraction={:.2}",
                state.knowledge.contradiction_count, state.knowledge.blind_fraction
            ),
        }
    } else {
        DomainDirective {
            domain: "Knowledge".to_string(),
            status: "SAFE".to_string(),
            action: "NOMINAL_FRESH".to_string(),
            detail: format!("freshness={:.2}", state.knowledge.freshness_ratio),
        }
    };
    directives.push(knowledge_dir);

    // 3. Workforce domain (W_t)
    let workforce_dir = if state.workforce.fit_lanes == 0 {
        DomainDirective {
            domain: "Workforce".to_string(),
            status: "BREACH".to_string(),
            action: "REQUALIFY_BATTALION_POOL".to_string(),
            detail: "zero fit inference lanes available".to_string(),
        }
    } else if state.workforce.stagnant_agents > 0 {
        DomainDirective {
            domain: "Workforce".to_string(),
            status: "INTERVENE".to_string(),
            action: "FENCE_AND_REASSIGN_STAGNANT_LEASES".to_string(),
            detail: format!(
                "stagnant_agents={} active_agents={}",
                state.workforce.stagnant_agents, state.workforce.active_agents
            ),
        }
    } else {
        DomainDirective {
            domain: "Workforce".to_string(),
            status: "SAFE".to_string(),
            action: "NOMINAL_DISPATCH".to_string(),
            detail: format!(
                "fit_lanes={} active_agents={}",
                state.workforce.fit_lanes, state.workforce.active_agents
            ),
        }
    };
    directives.push(workforce_dir);

    // 4. Resources & Infrastructure domain (R_t): Dynamic CBF-7 + Zero-SPOF
    let cbf_verdict = evaluate_cbf(&state.resources, cfg);
    let cbf_safe = cbf_verdict.safe_for_local_heavy_work && state.cloud_provider_count >= 2;
    let resources_dir = if cbf_verdict
        .required_reflex
        .starts_with("BLIND_")
    {
        DomainDirective {
            domain: "Infrastructure".to_string(),
            status: "BLIND".to_string(),
            action: cbf_verdict.required_reflex.clone(),
            detail: "non-finite host telemetry".to_string(),
        }
    } else if !cbf_verdict.safe_for_local_heavy_work {
        DomainDirective {
            domain: "Infrastructure".to_string(),
            status: if cbf_verdict.h_disk <= 0.0 || cbf_verdict.h_swap <= 0.0 {
                "BREACH"
            } else {
                "INTERVENE"
            }
            .to_string(),
            action: cbf_verdict.required_reflex.clone(),
            detail: format!(
                "h_disk={:.1} cbf_disk_margin={:.1} h_swap={:.1} cbf_swap_margin={:.1}",
                cbf_verdict.h_disk,
                cbf_verdict.cbf_disk_margin,
                cbf_verdict.h_swap,
                cbf_verdict.cbf_swap_margin
            ),
        }
    } else if state.cloud_provider_count < 2 {
        DomainDirective {
            domain: "Infrastructure".to_string(),
            status: "BREACH".to_string(),
            action: "RESTORE_MULTI_PROVIDER_DIVERSITY".to_string(),
            detail: format!("cloud_provider_count={} < 2 (SPOF)", state.cloud_provider_count),
        }
    } else {
        DomainDirective {
            domain: "Infrastructure".to_string(),
            status: "SAFE".to_string(),
            action: cbf_verdict.required_reflex.clone(),
            detail: format!(
                "cbf_disk_margin={:.1} cbf_swap_margin={:.1} providers={}",
                cbf_verdict.cbf_disk_margin,
                cbf_verdict.cbf_swap_margin,
                state.cloud_provider_count
            ),
        }
    };
    directives.push(resources_dir);

    // 5. Delivery domain (D_t): Lyapunov + Queue stability rho < 1
    let lyap = verify_lyapunov_progress(
        state.delivery.prev_defect_potential,
        state.delivery.curr_defect_potential,
        state.delivery.min_lyapunov_drop,
    );
    let queue = check_queue_stability(
        state.delivery.arrival_rate_per_hr,
        state.delivery.certifier_service_rate_per_hr,
    );
    let lyapunov_convergent = lyap.is_ok();
    let (queue_stable, queue_rho) = match &queue {
        Ok(r) => (true, Some(*r)),
        Err(_) => (false, None),
    };
    let delivery_dir = match (&lyap, &queue) {
        (Ok(delta), Ok(rho)) => DomainDirective {
            domain: "Delivery".to_string(),
            status: "SAFE".to_string(),
            action: "NOMINAL_ADMISSION".to_string(),
            detail: format!("lyapunov_delta={delta:.3} queue_rho={rho:.3}"),
        },
        (Err(lerr), _) => DomainDirective {
            domain: "Delivery".to_string(),
            status: "INTERVENE".to_string(),
            action: "HALT_RETRY_SWITCH_STRATEGY".to_string(),
            detail: lerr.clone(),
        },
        (_, Err(qerr)) => DomainDirective {
            domain: "Delivery".to_string(),
            status: "BREACH".to_string(),
            action: "BACKPRESSURE_PARK_NEW_LANES".to_string(),
            detail: qerr.clone(),
        },
    };
    directives.push(delivery_dir);

    // 6. Economics domain (E_t): CBF-1 billing isolation + positive budget headroom
    let economics_dir = if state.economics.billing_class_collisions > 0 {
        DomainDirective {
            domain: "Economics".to_string(),
            status: "BREACH".to_string(),
            action: "SEVER_CROSS_CLASS_FALLBACK".to_string(),
            detail: format!(
                "billing_class_collisions={}",
                state.economics.billing_class_collisions
            ),
        }
    } else if state.economics.budget_remaining_minor <= 0 {
        DomainDirective {
            domain: "Economics".to_string(),
            status: "BREACH".to_string(),
            action: "ROUTE_TO_FREE_FLOOR".to_string(),
            detail: format!(
                "budget_remaining_minor={}",
                state.economics.budget_remaining_minor
            ),
        }
    } else {
        DomainDirective {
            domain: "Economics".to_string(),
            status: "SAFE".to_string(),
            action: "NOMINAL_BUDGET".to_string(),
            detail: format!(
                "budget_remaining_minor={} burn_per_hr={:.1}",
                state.economics.budget_remaining_minor, state.economics.burn_rate_minor_per_hr
            ),
        }
    };
    directives.push(economics_dir);

    // 7. Attention domain (A_t)
    let attention_dir =
        if state.attention.pending_founder_interrupts > state.attention.max_founder_interrupts {
            DomainDirective {
                domain: "Attention".to_string(),
                status: "INTERVENE".to_string(),
                action: "COALESCE_AND_SUPPRESS_LOW_SIGNAL_ALERTS".to_string(),
                detail: format!(
                    "pending={} > max={}",
                    state.attention.pending_founder_interrupts,
                    state.attention.max_founder_interrupts
                ),
            }
        } else {
            DomainDirective {
                domain: "Attention".to_string(),
                status: "SAFE".to_string(),
                action: "NOMINAL_ATTENTION".to_string(),
                detail: format!("pending={}", state.attention.pending_founder_interrupts),
            }
        };
    directives.push(attention_dir);

    let overall_status = if directives.iter().any(|d| d.status == "BLIND") {
        "BLIND"
    } else if directives.iter().any(|d| d.status == "BREACH") {
        "BREACH"
    } else if directives.iter().any(|d| d.status == "INTERVENE") {
        "INTERVENE"
    } else {
        "SAFE"
    }
    .to_string();

    let canonical_payload = serde_json::json!({
        "overall_status": overall_status,
        "obligations_conserved": obligations_conserved,
        "cbf_safe": cbf_safe,
        "lyapunov_convergent": lyapunov_convergent,
        "queue_stable": queue_stable,
        "directives": directives,
    });
    let mut hasher = Sha256::new();
    hasher.update(canonical_payload.to_string().as_bytes());
    let receipt_sha256 = hex::encode(hasher.finalize());

    SupervisorDecision {
        overall_status,
        obligations_conserved,
        cbf_safe,
        lyapunov_convergent,
        queue_stable,
        queue_rho,
        cbf_verdict,
        directives,
        receipt_sha256,
    }
}

// ---------------------------------------------------------------------------
// 5. Model Predictive Control (MPC) Counterfactual Rollout Simulator
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ControlInput {
    /// Positive MB/min reclaimed or prevented from local disk via cloud offload.
    pub disk_reclaim_mb_per_min: f64,
    /// Positive MB/min swap freed via offloading heavy sessions.
    pub swap_relief_mb_per_min: f64,
    /// Fraction [0.0, 1.0] by which new lane admission is throttled.
    pub arrival_throttle_fraction: f64,
    /// Step size in minutes per discrete horizon step.
    pub dt_minutes: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Disturbance {
    pub extra_disk_burn_mb_per_min: f64,
    pub extra_swap_growth_mb_per_min: f64,
    pub certifier_rate_multiplier: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MpcStepResult {
    pub step: usize,
    pub disk_free_mb: f64,
    pub swap_used_mb: f64,
    pub cbf_disk_margin: f64,
    pub cbf_swap_margin: f64,
    pub queue_rho: f64,
    pub safe: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MpcRolloutVerdict {
    pub horizon_safe: bool,
    pub first_breach_step: Option<usize>,
    pub min_cbf_disk_margin: f64,
    pub max_queue_rho: f64,
    pub trajectory: Vec<MpcStepResult>,
}

/// Multi-step MPC forward simulation of `x_{k+1} = F(x_k, u_k, d_k)` before actuation.
pub fn simulate_mpc_horizon(
    initial_host: &HostBarrierState,
    arrival_rate_per_hr: f64,
    certifier_service_rate_per_hr: f64,
    u: &ControlInput,
    d: &Disturbance,
    cfg: &CbfConfig,
    horizon_steps: usize,
) -> Result<MpcRolloutVerdict, String> {
    if horizon_steps == 0 || !u.dt_minutes.is_finite() || u.dt_minutes <= 0.0 {
        return Err("ERR_MPC_INVALID_HORIZON".to_string());
    }
    if !(0.0..=1.0).contains(&u.arrival_throttle_fraction)
        || !u.disk_reclaim_mb_per_min.is_finite()
        || !u.swap_relief_mb_per_min.is_finite()
        || !d.extra_disk_burn_mb_per_min.is_finite()
        || !d.extra_swap_growth_mb_per_min.is_finite()
        || !d.certifier_rate_multiplier.is_finite()
        || d.certifier_rate_multiplier < 0.0
    {
        return Err("ERR_MPC_BLIND_INPUT".to_string());
    }

    let mut host = initial_host.clone();
    let eff_disk_delta =
        host.disk_delta_mb_per_min + u.disk_reclaim_mb_per_min - d.extra_disk_burn_mb_per_min;
    let eff_swap_delta =
        host.swap_delta_mb_per_min - u.swap_relief_mb_per_min + d.extra_swap_growth_mb_per_min;
    host.disk_delta_mb_per_min = eff_disk_delta;
    host.swap_delta_mb_per_min = eff_swap_delta;

    let eff_arrival = arrival_rate_per_hr * (1.0 - u.arrival_throttle_fraction);
    let eff_service = certifier_service_rate_per_hr * d.certifier_rate_multiplier;
    let rho = if eff_service <= 0.0 {
        f64::INFINITY
    } else {
        eff_arrival / eff_service
    };

    let mut trajectory = Vec::with_capacity(horizon_steps);
    let mut first_breach_step = None;
    let mut min_cbf_disk_margin = f64::INFINITY;

    for step in 1..=horizon_steps {
        host.disk_free_mb += host.disk_delta_mb_per_min * u.dt_minutes;
        host.swap_used_mb = (host.swap_used_mb + host.swap_delta_mb_per_min * u.dt_minutes).max(0.0);
        let v = evaluate_cbf(&host, cfg);
        let step_safe = v.safe_for_local_heavy_work && rho < 1.0 && eff_service > 0.0;
        if v.cbf_disk_margin < min_cbf_disk_margin {
            min_cbf_disk_margin = v.cbf_disk_margin;
        }
        if !step_safe && first_breach_step.is_none() {
            first_breach_step = Some(step);
        }
        trajectory.push(MpcStepResult {
            step,
            disk_free_mb: host.disk_free_mb,
            swap_used_mb: host.swap_used_mb,
            cbf_disk_margin: v.cbf_disk_margin,
            cbf_swap_margin: v.cbf_swap_margin,
            queue_rho: rho,
            safe: step_safe,
        });
    }

    Ok(MpcRolloutVerdict {
        horizon_safe: first_breach_step.is_none(),
        first_breach_step,
        min_cbf_disk_margin,
        max_queue_rho: rho,
        trajectory,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nominal_estate() -> EstateState {
        EstateState {
            intent: IntentDomainState {
                u_prev: 3,
                n_accepted: 2,
                s_settled: 1,
                c_cancelled: 1,
                u_actual: 3,
            },
            knowledge: KnowledgeDomainState {
                freshness_ratio: 0.96,
                blind_fraction: 0.05,
                contradiction_count: 0,
            },
            workforce: WorkforceDomainState {
                active_agents: 4,
                stagnant_agents: 0,
                fit_lanes: 3,
            },
            resources: HostBarrierState {
                disk_free_mb: 5000.0,
                disk_delta_mb_per_min: -50.0,
                swap_used_mb: 200.0,
                swap_delta_mb_per_min: 10.0,
                load_1m: 2.5,
                active_heavy_sessions: 1,
            },
            delivery: DeliveryDomainState {
                arrival_rate_per_hr: 4.0,
                certifier_service_rate_per_hr: 8.0,
                prev_defect_potential: 10.0,
                curr_defect_potential: 7.0,
                min_lyapunov_drop: 1.0,
            },
            economics: EconomicsDomainState {
                budget_remaining_minor: 5000,
                burn_rate_minor_per_hr: 120.0,
                billing_class_collisions: 0,
            },
            attention: AttentionDomainState {
                pending_founder_interrupts: 1,
                max_founder_interrupts: 3,
            },
            cloud_provider_count: 2,
        }
    }

    #[test]
    fn cbf_admits_nominal_state() {
        let v = evaluate_cbf(&nominal_estate().resources, &CbfConfig::default());
        assert!(v.safe_for_local_heavy_work);
        assert_eq!(v.h_disk, 3500.0);
        assert_eq!(v.cbf_disk_margin, 1700.0);
        assert_eq!(v.h_swap, 1300.0);
        assert_eq!(v.cbf_swap_margin, 640.0);
        assert_eq!(v.required_reflex, "NOMINAL_LOCAL_ALLOWED");
    }

    #[test]
    fn cbf_triggers_preemptive_offload_before_disk_cliff() {
        let state = HostBarrierState {
            disk_free_mb: 2000.0,
            disk_delta_mb_per_min: -400.0,
            swap_used_mb: 300.0,
            swap_delta_mb_per_min: 0.0,
            load_1m: 3.0,
            active_heavy_sessions: 1,
        };
        let v = evaluate_cbf(&state, &CbfConfig::default());
        assert!(!v.safe_for_local_heavy_work);
        assert!(v.h_disk > 0.0);
        assert_eq!(v.cbf_disk_margin, -150.0);
        assert_eq!(v.required_reflex, "PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI");
    }

    #[test]
    fn cbf_triggers_breach_shed_when_floor_crossed() {
        let state = HostBarrierState {
            disk_free_mb: 1200.0,
            disk_delta_mb_per_min: 0.0,
            swap_used_mb: 300.0,
            swap_delta_mb_per_min: 0.0,
            load_1m: 1.0,
            active_heavy_sessions: 1,
        };
        let v = evaluate_cbf(&state, &CbfConfig::default());
        assert!(!v.safe_for_local_heavy_work);
        assert_eq!(v.h_disk, -300.0);
        assert_eq!(
            v.required_reflex,
            "BREACH_SHED_LOAD_RECLAIM_AND_OFFLOAD_CLOUD_CI"
        );
    }

    #[test]
    fn cbf_fails_closed_on_non_finite_or_non_positive_gamma() {
        let state = HostBarrierState {
            disk_free_mb: f64::NAN,
            disk_delta_mb_per_min: 0.0,
            swap_used_mb: 100.0,
            swap_delta_mb_per_min: 0.0,
            load_1m: 1.0,
            active_heavy_sessions: 0,
        };
        let v = evaluate_cbf(&state, &CbfConfig::default());
        assert!(!v.safe_for_local_heavy_work);
        assert_eq!(v.required_reflex, "BLIND_NON_FINITE_OR_INVALID_CBF_INPUT");
    }

    #[test]
    fn lyapunov_accepts_strict_drop_and_rejects_stagnant_retry() {
        assert_eq!(verify_lyapunov_progress(10.0, 7.0, 1.0), Ok(-3.0));
        let err = verify_lyapunov_progress(10.0, 9.5, 1.0).unwrap_err();
        assert!(err.contains("ERR_LYAPUNOV_NON_CONVERGENT"), "{err}");
    }

    #[test]
    fn queue_stability_enforces_rho_less_than_one() {
        let rho = check_queue_stability(4.0, 8.0).unwrap();
        assert_eq!(rho, 0.5);
        assert!(check_queue_stability(8.0, 8.0)
            .unwrap_err()
            .contains("ERR_QUEUE_UNSTABLE_BACKPRESSURE"));
        assert!(check_queue_stability(1.0, 0.0)
            .unwrap_err()
            .contains("ERR_QUEUE_CERTIFIER_STALLED"));
    }

    #[test]
    fn obligation_conservation_balance_verified_and_falsified() {
        let ok = verify_obligation_balance(3, 2, 1, 1, 3).unwrap();
        assert!(ok.conserved);
        assert_eq!(ok.delta, 0);
        let breach = verify_obligation_balance(3, 0, 0, 0, 2).unwrap_err();
        assert!(breach.contains("ERR_OBLIGATION_CONSERVATION_BREACH"), "{breach}");
    }

    #[test]
    fn kalman_observer_overrules_divergent_agent_self_report() {
        // Agent reports 1.0 ("PR merged/done"), external Git oracle observes 0.0 (unmerged on main).
        let rec = reconcile_observation(0.5, 0.25, 1.0, 0.5, 0.0, 0.01, 0.2).unwrap();
        assert!(rec.epistemic_divergence);
        assert_eq!(
            rec.authoritative_source,
            "EXTERNAL_ORACLE_OVERRULED_INTERNAL_REPORT"
        );
        assert!(rec.estimated_state < 0.05, "est={}", rec.estimated_state);
    }

    #[test]
    fn system_identification_recovers_exact_linear_burn_slope() {
        // Disk dropping at -120 MB/min from 6000 MB.
        let samples = vec![(0.0, 6000.0), (1.0, 5880.0), (2.0, 5760.0), (3.0, 5640.0)];
        let id = identify_linear_dynamics(&samples).unwrap();
        assert!((id.slope_per_unit_t - (-120.0)).abs() < 1e-9);
        assert!((id.intercept - 6000.0).abs() < 1e-9);
        assert!(id.residual_variance < 1e-12);
    }

    #[test]
    fn mpc_rollout_rejects_uncontrolled_burn_and_admits_offload_control() {
        let host = HostBarrierState {
            disk_free_mb: 2600.0,
            disk_delta_mb_per_min: -300.0,
            swap_used_mb: 300.0,
            swap_delta_mb_per_min: 0.0,
            load_1m: 2.0,
            active_heavy_sessions: 1,
        };
        let d = Disturbance {
            extra_disk_burn_mb_per_min: 0.0,
            extra_swap_growth_mb_per_min: 0.0,
            certifier_rate_multiplier: 1.0,
        };
        let no_control = ControlInput {
            disk_reclaim_mb_per_min: 0.0,
            swap_relief_mb_per_min: 0.0,
            arrival_throttle_fraction: 0.0,
            dt_minutes: 1.0,
        };
        let bad = simulate_mpc_horizon(&host, 10.0, 8.0, &no_control, &d, &CbfConfig::default(), 5)
            .unwrap();
        assert!(!bad.horizon_safe);
        assert!(bad.first_breach_step.is_some());

        let offload_and_throttle = ControlInput {
            disk_reclaim_mb_per_min: 300.0,
            swap_relief_mb_per_min: 0.0,
            arrival_throttle_fraction: 0.5,
            dt_minutes: 1.0,
        };
        let good = simulate_mpc_horizon(
            &host,
            10.0,
            8.0,
            &offload_and_throttle,
            &d,
            &CbfConfig::default(),
            5,
        )
        .unwrap();
        assert!(good.horizon_safe, "{good:?}");
        assert_eq!(good.first_breach_step, None);
        assert_eq!(good.max_queue_rho, 0.625);
    }

    #[test]
    fn hierarchical_supervisor_certifies_nominal_and_catches_multi_domain_breach() {
        let ok = supervise_estate(&nominal_estate(), &CbfConfig::default());
        assert_eq!(ok.overall_status, "SAFE");
        assert!(ok.obligations_conserved);
        assert!(ok.cbf_safe);
        assert!(ok.lyapunov_convergent);
        assert!(ok.queue_stable);
        assert_eq!(ok.directives.len(), 7);
        assert_eq!(ok.receipt_sha256.len(), 64);

        let mut bad_state = nominal_estate();
        bad_state.intent.u_actual = 2; // Silent disappearance of 1 obligation!
        bad_state.delivery.arrival_rate_per_hr = 12.0; // rho = 1.5 >= 1.0
        bad_state.economics.billing_class_collisions = 1;
        let bad = supervise_estate(&bad_state, &CbfConfig::default());
        assert_eq!(bad.overall_status, "BREACH");
        assert!(!bad.obligations_conserved);
        assert!(!bad.queue_stable);
        assert!(bad
            .directives
            .iter()
            .any(|d| d.action == "CONSERVATION_FREEZE_AND_RECONCILE"));
        assert!(bad
            .directives
            .iter()
            .any(|d| d.action == "SEVER_CROSS_CLASS_FALLBACK"));
    }
}
