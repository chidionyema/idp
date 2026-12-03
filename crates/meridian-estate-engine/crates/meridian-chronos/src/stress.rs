//! Accelerated virtual-time stress testing for MERIDIAN CHRONOS (up to 10,000+ years).
//!
//! Independently verifies:
//! 1. Exact recurring occurrence counts over a 10,000-year horizon using 128-bit arithmetic.
//! 2. Common-mode outage deadline misses (30-day & 365-day blackouts).
//! 3. Recovery-starvation detection when catch-up demand exceeds recovery worker bandwidth.
//! 4. Signed 64-bit nanosecond overflow vs overflow-free `ChronosTime` millennial arithmetic.

use crate::matrix::TemporalObligation;
use crate::time::{i64_nanos_overflows_years, ChronosTime, NS_PER_DAY, NS_PER_YEAR};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HorizonSimulationReport {
    pub horizon_years: u64,
    pub total_horizon_ns: u128,
    pub recurring_contracts: usize,
    pub total_recurring_occurrences: u128,
    pub i64_ns_would_overflow: bool,
    pub end_timestamp: ChronosTime,
}

/// Exactly count recurring obligation occurrences across `horizon_years` using accelerated
/// virtual time (`floor(horizon_ns / interval_ns)` per recurring obligation, summed in `u128`).
pub fn simulate_horizon_years(
    contracts: &[TemporalObligation],
    horizon_years: u64,
) -> HorizonSimulationReport {
    let total_horizon_ns = (horizon_years as u128) * NS_PER_YEAR;
    let mut recurring_contracts = 0usize;
    let mut total_occurrences = 0u128;

    for c in contracts {
        if let Some(interval_ns) = c.recurring_interval_ns() {
            recurring_contracts += 1;
            if interval_ns > 0 {
                total_occurrences = total_occurrences.saturating_add(total_horizon_ns / interval_ns);
            }
        }
    }

    let end_timestamp = ChronosTime::ZERO.add_ns(total_horizon_ns);

    HorizonSimulationReport {
        horizon_years,
        total_horizon_ns,
        recurring_contracts,
        total_recurring_occurrences: total_occurrences,
        i64_ns_would_overflow: i64_nanos_overflows_years(horizon_years),
        end_timestamp,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OutageSimulationReport {
    pub outage_days: u64,
    pub missed_deadlines: u128,
    pub affected_recurring_contracts: usize,
    /// Estimated recovery time in seconds given `catchup_ops_per_sec` recovery throughput.
    pub catchup_seconds_at_capacity: f64,
    /// True if ongoing arrival rate during catch-up >= recovery capacity (starvation risk).
    pub recovery_starvation_risk: bool,
}

/// Simulate a common-mode outage of `outage_days` across all recurring obligations.
/// Computes optimistic deadline misses (`floor(outage_ns / interval_ns)`) and checks whether
/// steady-state arrival rate during recovery starves catch-up capacity.
pub fn simulate_common_mode_outage(
    contracts: &[TemporalObligation],
    outage_days: u64,
    catchup_ops_per_sec: f64,
) -> OutageSimulationReport {
    let outage_ns = (outage_days as u128) * NS_PER_DAY;
    let mut missed = 0u128;
    let mut affected = 0usize;
    let mut steady_state_ops_per_sec = 0.0f64;

    for c in contracts {
        if let Some(interval_ns) = c.recurring_interval_ns() {
            if interval_ns > 0 {
                let m = outage_ns / interval_ns;
                if m > 0 {
                    affected += 1;
                    missed = missed.saturating_add(m);
                }
                steady_state_ops_per_sec += 1_000_000_000.0 / (interval_ns as f64);
            }
        }
    }

    let net_drain = catchup_ops_per_sec - steady_state_ops_per_sec;
    let (recovery_starvation_risk, catchup_seconds_at_capacity) = if net_drain <= 0.0 {
        (true, f64::INFINITY)
    } else {
        (false, (missed as f64) / net_drain)
    };

    OutageSimulationReport {
        outage_days,
        missed_deadlines: missed,
        affected_recurring_contracts: affected,
        catchup_seconds_at_capacity,
        recovery_starvation_risk,
    }
}
