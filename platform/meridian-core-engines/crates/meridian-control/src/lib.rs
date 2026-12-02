//! Engine 7: Canonical Estate Control-Theoretic Primitives (`meridian-control`).
//!
//! Promoted from `intake/mitp-thinking-packs-v1/crates/mitp-thinking-packs/src/control.rs`
//! and composed with `platform/estate/gates/cbf_barriers.py` (CBF-1..7) and
//! `platform/estate/continuity/` (Obligation Conservation Law):
//!
//! 1. Continuous-time Control Barrier Functions (CBF-7):
//!    `h_dot(x, u) + gamma * h(x) >= 0` (Nagumo forward invariance before cliffs).
//! 2. Lyapunov defect-potential convergence:
//!    `V(x_{k+1}) - V(x_k) <= -min_drop` (halts non-convergent retry loops).
//! 3. Queueing stability:
//!    `mu > 0` and `rho = lambda / mu < 1.0` (certifier admission backpressure).
//! 4. Obligation conservation balance:
//!    `U_{t+1} = U_t + N_t - S_t - C_t` (zero silent obligation loss).

use serde::{Deserialize, Serialize};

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cbf_admits_nominal_state() {
        let state = HostBarrierState {
            disk_free_mb: 5000.0,
            disk_delta_mb_per_min: -50.0,
            swap_used_mb: 200.0,
            swap_delta_mb_per_min: 10.0,
            load_1m: 2.5,
            active_heavy_sessions: 1,
        };
        let v = evaluate_cbf(&state, &CbfConfig::default());
        assert!(v.safe_for_local_heavy_work);
        assert_eq!(v.h_disk, 3500.0);
        assert_eq!(v.cbf_disk_margin, 1700.0);
        assert_eq!(v.h_swap, 1300.0);
        assert_eq!(v.cbf_swap_margin, 640.0);
        assert_eq!(v.required_reflex, "NOMINAL_LOCAL_ALLOWED");
    }

    #[test]
    fn cbf_triggers_preemptive_offload_before_disk_cliff() {
        // Still 500 MB above the 1500 MB floor (h_disk = +500),
        // but burning 400 MB/min with gamma=0.5 -> h_dot + gamma*h = -400 + 250 = -150 < 0!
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
}
