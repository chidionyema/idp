//! Meridian Morphism Core (Rust, zero external crate dependencies)
//! Ready to mount directly into `beast/meridian-beast-v1/crates/meridian-morphism-core`.

use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum AuthorityLevel {
    L0Read = 0,
    L1BoundedLane = 1,
    L2ScopedMutation = 2,
    L3PolicyInfra = 3,
    L4Constitutional = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Zone {
    ZoneADarwin,
    ZoneBCloud,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BillingClass {
    FreeAllowance,
    MonthlySubscription,
    ApiCredit,
    FounderException,
}

#[derive(Debug, Clone)]
pub struct EffectFootprint {
    pub read_set: BTreeSet<String>,
    pub write_set: BTreeSet<String>,
    pub zone: Zone,
    pub reversible: bool,
}

impl EffectFootprint {
    /// Bernstein disjointness for race-free parallel tensor composition.
    pub fn bernstein_disjoint(&self, other: &Self) -> bool {
        let self_rw: BTreeSet<&String> = self.read_set.union(&self.write_set).collect();
        let other_rw: BTreeSet<&String> = other.read_set.union(&other.write_set).collect();
        let c1 = self.write_set.iter().all(|w| !other_rw.contains(w));
        let c2 = other.write_set.iter().all(|w| !self_rw.contains(w));
        c1 && c2
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    Refuse(&'static str),
    Blind(&'static str),
}

pub fn admit_crystal_lattice(
    actor_auth: AuthorityLevel,
    required_auth: AuthorityLevel,
    footprint: &EffectFootprint,
    actor_billing: BillingClass,
    required_billing: BillingClass,
) -> Verdict {
    if footprint.zone == Zone::ZoneADarwin {
        return Verdict::Refuse("ERR_ZONE_A_DARWIN_REGRESSION");
    }
    const FORBIDDEN: [&str; 5] = ["~/.estate", "/Users/", "LaunchAgents", "launchctl", "127.0.0.1"];
    for p in footprint.read_set.iter().chain(footprint.write_set.iter()) {
        if FORBIDDEN.iter().any(|m| p.contains(m)) {
            return Verdict::Refuse("ERR_ZONE_A_DARWIN_REGRESSION");
        }
    }
    if actor_auth < required_auth {
        return Verdict::Refuse("ERR_AUTHORITY_EXCEEDED");
    }
    if required_billing != BillingClass::FreeAllowance && actor_billing != required_billing {
        return Verdict::Refuse("ERR_BILLING_CLASS_COLLISION");
    }
    Verdict::Allow
}

/// Discrete-time Control Barrier Function check: h_next >= max(0, (1 - alpha) * h_now)
pub fn verify_cbf_step(h_now: f64, h_next: f64, alpha: f64) -> Verdict {
    let floor = ((1.0 - alpha) * h_now).max(0.0);
    if h_next < floor {
        Verdict::Refuse("ERR_CBF_BARRIER_VIOLATION")
    } else {
        Verdict::Allow
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_zone_a_darwin_regression() {
        let fp = EffectFootprint {
            read_set: BTreeSet::new(),
            write_set: BTreeSet::from(["~/.estate/state/dof.json".to_string()]),
            zone: Zone::ZoneBCloud,
            reversible: true,
        };
        assert_eq!(
            admit_crystal_lattice(
                AuthorityLevel::L3PolicyInfra,
                AuthorityLevel::L1BoundedLane,
                &fp,
                BillingClass::FreeAllowance,
                BillingClass::FreeAllowance
            ),
            Verdict::Refuse("ERR_ZONE_A_DARWIN_REGRESSION")
        );
    }

    #[test]
    fn enforces_bernstein_disjointness() {
        let a = EffectFootprint {
            read_set: BTreeSet::from(["catalog/a.json".to_string()]),
            write_set: BTreeSet::from(["catalog/shared.json".to_string()]),
            zone: Zone::ZoneBCloud,
            reversible: true,
        };
        let b = EffectFootprint {
            read_set: BTreeSet::from(["catalog/shared.json".to_string()]),
            write_set: BTreeSet::from(["catalog/b.json".to_string()]),
            zone: Zone::ZoneBCloud,
            reversible: true,
        };
        assert!(!a.bernstein_disjoint(&b));
    }

    #[test]
    fn enforces_cbf_forward_invariance() {
        assert_eq!(verify_cbf_step(10.0, 8.0, 0.25), Verdict::Allow);
        assert_eq!(verify_cbf_step(10.0, 5.0, 0.25), Verdict::Refuse("ERR_CBF_BARRIER_VIOLATION"));
        assert_eq!(verify_cbf_step(0.5, -0.1, 0.25), Verdict::Refuse("ERR_CBF_BARRIER_VIOLATION"));
    }
}
