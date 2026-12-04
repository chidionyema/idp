//! MERIDIAN CHRONOS — Extreme Temporal Obligation Engine & QUAD Continuous Assurance.
//!
//! Provides:
//! - Overflow-free millennial time representation (`ChronosTime`, 1 ms to 10,000+ years).
//! - 102 canonical temporal obligation contracts across 18 functional domains (43 recurring + 59 event-triggered).
//! - Exhaustively verified 7-condition QUAD-bound settlement predicate + Live Proof Observatory (10 surfaces).
//! - Deterministic 10,000-year virtual-time stress & common-mode outage simulator.

pub mod matrix;
pub mod settlement;
pub mod stress;
pub mod time;

#[cfg(test)]
mod tests {
    use super::matrix::{audit_matrix, canonical_obligation_matrix, HorizonTier};
    use super::settlement::{
        CertificationSurface, LiveProofObservatory, QuadAdmissionCertificate, SettlementClaim,
        SettlementConditions, SettlementLedger, SurfaceStatus,
    };
    use super::stress::{simulate_common_mode_outage, simulate_horizon_years};
    use super::time::{
        i64_nanos_overflows_years, ChronosTime, NS_PER_MILLENNIUM, NS_PER_MS, NS_PER_SEC,
        NS_PER_YEAR,
    };

    const VALID_SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn chronos_time_exposes_i64_292yr_overflow_and_handles_10000_years_losslessly() {
        assert!(!i64_nanos_overflows_years(292));
        assert!(i64_nanos_overflows_years(293));
        assert!(i64_nanos_overflows_years(1_000));
        assert!(i64_nanos_overflows_years(10_000));

        let t0 = ChronosTime::ZERO;
        let t1 = t0.add_ns(NS_PER_MS);
        assert_eq!(t1.checked_sub(t0), Some(NS_PER_MS));

        let t10k = ChronosTime::from_years(10_000);
        assert_eq!(t10k.epoch_millennia, 10);
        assert_eq!(t10k.sub_millennium_ns, 0);
        assert_eq!(t10k.to_total_ns_u128(), Some(10 * NS_PER_MILLENNIUM));

        let t10k_plus_1ms = t10k.add_ns(NS_PER_MS);
        assert_eq!(t10k_plus_1ms.checked_sub(t10k), Some(NS_PER_MS));
        assert!(t10k_plus_1ms > t10k);
    }

    #[test]
    fn canonical_matrix_has_exact_102_contracts_across_18_domains_and_12_horizon_tiers() {
        let matrix = canonical_obligation_matrix();
        let summary = audit_matrix(&matrix);
        assert!(summary.valid, "matrix errors: {:?}", summary.errors);
        assert_eq!(summary.total_contracts, 102);
        assert_eq!(summary.domain_count, 18);
        assert_eq!(summary.recurring_count, 43);
        assert_eq!(summary.event_triggered_count, 59);
        assert_eq!(summary.horizon_tiers_covered, 12);
        assert_eq!(HorizonTier::Ms1.bound_ns(), NS_PER_MS);
        assert_eq!(HorizonTier::Years1000.bound_ns(), 1_000 * NS_PER_YEAR);
    }

    #[test]
    fn settlement_predicate_exhaustive_128_boolean_states_accepts_only_all_seven_true() {
        let mut accepted = 0u32;
        let mut rejected = 0u32;
        for mask in 0u8..128u8 {
            let cond = SettlementConditions::from_bitmask(mask);
            if cond.is_accepted() {
                assert_eq!(mask, 0b111_1111, "only mask 127 may be accepted");
                assert!(cond.failing_reasons().is_empty());
                accepted += 1;
            } else {
                assert_ne!(mask, 0b111_1111);
                assert!(!cond.failing_reasons().is_empty());
                rejected += 1;
            }
        }
        assert_eq!(accepted, 1);
        assert_eq!(rejected, 127);
    }

    fn valid_claim(logical_id: &str) -> SettlementClaim {
        SettlementClaim {
            logical_id: logical_id.to_string(),
            obligation_id: "CHR-CONT-01".to_string(),
            subject_quad_id: "spiffe://meridian/agent/worker-01".to_string(),
            verifier_quad_id: "spiffe://meridian/verifier/independent-01".to_string(),
            authority_revoked: false,
            authority_expires_at: ChronosTime::from_ns(600 * NS_PER_SEC),
            deterministic_invariants_passed: true,
            model_evaluator_approved: true,
            evidence_sha256: VALID_SHA.to_string(),
            settled_at: ChronosTime::from_ns(120 * NS_PER_SEC),
            deadline: ChronosTime::from_ns(600 * NS_PER_SEC),
        }
    }

    #[test]
    fn falsifier_settlement_ledger_rejects_self_cert_stale_authority_duplicate_and_model_override() {
        let mut ledger = SettlementLedger::new();

        // 1. Valid settlement accepted once
        let ok = ledger.settle(&valid_claim("settle-001"));
        assert!(ok.accepted);
        assert!(ok.receipt_hash.is_some());

        // 2. Duplicate logical settlement rejected
        let dup = ledger.settle(&valid_claim("settle-001"));
        assert!(!dup.accepted);
        assert!(dup.reasons.contains(&"DUPLICATE_LOGICAL_SETTLEMENT".to_string()));

        // 3. Self-certification rejected
        let mut self_cert = valid_claim("settle-self");
        self_cert.verifier_quad_id = self_cert.subject_quad_id.clone();
        let sc = ledger.settle(&self_cert);
        assert!(!sc.accepted);
        assert!(sc.reasons.contains(&"SELF_CERTIFICATION_REFUSED".to_string()));

        // 4. Stale authority rejected
        let mut stale = valid_claim("settle-stale");
        stale.settled_at = ChronosTime::from_ns(600 * NS_PER_SEC);
        stale.authority_expires_at = ChronosTime::from_ns(500 * NS_PER_SEC);
        let st = ledger.settle(&stale);
        assert!(!st.accepted);
        assert!(st.reasons.contains(&"AUTHORITY_STALE_OR_REVOKED".to_string()));

        // 5. Model evaluator approval NEVER overrides failed deterministic invariants
        let mut model_override = valid_claim("settle-override");
        model_override.deterministic_invariants_passed = false;
        model_override.model_evaluator_approved = true;
        let mo = ledger.settle(&model_override);
        assert!(!mo.accepted);
        assert!(mo.reasons.contains(&"DETERMINISTIC_INVARIANT_FAILED".to_string()));

        assert_eq!(ledger.accepted_count(), 1);
        assert_eq!(ledger.rejected_count(), 4);
    }

    #[test]
    fn live_proof_observatory_enforces_quad_admission_across_all_10_surfaces_fail_closed() {
        let mut obs = LiveProofObservatory::new();
        let t0 = ChronosTime::from_ns(1_000 * NS_PER_SEC);
        let t_exp = ChronosTime::from_ns(2_000 * NS_PER_SEC);

        // Empty observatory projects all 10 surfaces as Uncertified (0% coverage)
        let empty = obs.snapshot(t0, "policy-v2");
        assert_eq!(empty.surfaces.len(), 10);
        assert_eq!(empty.certified_agents, 0);
        assert_eq!(empty.proof_coverage_pct, 0.0);
        assert!(empty
            .surfaces
            .iter()
            .all(|s| s.status == SurfaceStatus::Uncertified));

        // Self-certified certificate refused fail-closed
        let bad = QuadAdmissionCertificate {
            surface: CertificationSurface::ChronosObligations,
            subject_quad_id: "quad://agent-a".into(),
            capability: "chronos.settle".into(),
            model: "gemini-2.5-pro".into(),
            harness: "antigravity".into(),
            policy_revision: "policy-v2".into(),
            verifier_quad_id: "quad://agent-a".into(),
            evidence_sha256: VALID_SHA.into(),
            latency_ms: 42,
            deterministic_passed: true,
            issued_at: t0,
            expires_at: t_exp,
        };
        assert_eq!(obs.record_certificate(bad), Err("SELF_CERTIFICATION_REFUSED"));

        // Valid independent certificate admits exact tuple and expires cleanly
        let good = QuadAdmissionCertificate {
            surface: CertificationSurface::ChronosObligations,
            subject_quad_id: "quad://agent-a".into(),
            capability: "chronos.settle".into(),
            model: "gemini-2.5-pro".into(),
            harness: "antigravity".into(),
            policy_revision: "policy-v2".into(),
            verifier_quad_id: "quad://verifier-indep".into(),
            evidence_sha256: VALID_SHA.into(),
            latency_ms: 42,
            deterministic_passed: true,
            issued_at: t0,
            expires_at: t_exp,
        };
        assert!(obs.record_certificate(good).is_ok());
        assert!(obs.is_admitted(
            "quad://agent-a",
            "chronos.settle",
            "gemini-2.5-pro",
            "antigravity",
            "policy-v2",
            t0,
        ));
        // Wrong policy revision or expired timestamp fails closed
        assert!(!obs.is_admitted(
            "quad://agent-a",
            "chronos.settle",
            "gemini-2.5-pro",
            "antigravity",
            "policy-v3",
            t0,
        ));
        assert!(!obs.is_admitted(
            "quad://agent-a",
            "chronos.settle",
            "gemini-2.5-pro",
            "antigravity",
            "policy-v2",
            t_exp,
        ));

        let snap = obs.snapshot(t0, "policy-v2");
        assert_eq!(snap.certified_agents, 1);
        assert_eq!(snap.live_evaluations, 1);
        assert!((snap.proof_coverage_pct - 10.0).abs() < 1e-6);
    }

    #[test]
    fn ten_thousand_year_stress_simulation_and_common_mode_outage_experiments() {
        let matrix = canonical_obligation_matrix();

        let sim10k = simulate_horizon_years(&matrix, 10_000);
        assert_eq!(sim10k.horizon_years, 10_000);
        assert_eq!(sim10k.recurring_contracts, 43);
        assert!(sim10k.i64_ns_would_overflow);
        assert!(
            sim10k.total_recurring_occurrences > 10_000_000_000,
            "expected >10B recurring occurrences across 10,000 years, got {}",
            sim10k.total_recurring_occurrences
        );
        assert_eq!(sim10k.end_timestamp.epoch_millennia, 10);

        let out30 = simulate_common_mode_outage(&matrix, 30, 100.0);
        let out365 = simulate_common_mode_outage(&matrix, 365, 100.0);
        assert!(out30.missed_deadlines > 0);
        assert!(out365.missed_deadlines > out30.missed_deadlines * 10);
        assert!(!out30.recovery_starvation_risk);

        // Starvation falsifier: capacity below arrival rate MUST flag recovery_starvation_risk
        let starved = simulate_common_mode_outage(&matrix, 30, 0.01);
        assert!(starved.recovery_starvation_risk);
    }
}
