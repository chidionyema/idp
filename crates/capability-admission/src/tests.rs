use super::pushback::*;
use super::*;

fn admitted() -> (Registry<KeyedTestVerifier>, PrimitiveSpec) {
    let mut r = registry();
    let s = spec("cap.t", &[EffectKind::InternalWrite], EffectClass::I);
    let p = Pressure::none();
    r.discover(s.clone(), &p).unwrap();
    let sim = evidence(&r, &s, PROPOSER);
    r.simulate(&s.id, &sim, &p).unwrap();
    let pr = evidence(&r, &s, PROBER);
    r.probe(&s.id, &pr, &p).unwrap();
    let rc = receipt(&r, &s, &pr, CERTIFIER, b"certifier-secret");
    r.certify(&s.id, &rc, &p).unwrap();
    assert_eq!(r.admit(&s.id, &p), Ok(Stage::Admitted));
    (r, s)
}

#[test]
fn classification_is_max_of_observed_effects() {
    assert_eq!(classify(&[]), None);
    assert_eq!(
        classify(&[EffectKind::Read, EffectKind::Infer]),
        Some(EffectClass::R)
    );
    assert_eq!(
        classify(&[EffectKind::Read, EffectKind::ExternalIrreversible]),
        Some(EffectClass::P)
    );
}

#[test]
fn no_stage_before_admitted_carries_authority() {
    let mut r = registry();
    let s = spec("cap.a", &[EffectKind::InternalWrite], EffectClass::I);
    let p = Pressure::none();
    r.discover(s.clone(), &p).unwrap();
    assert!(r.authority(&s.id).is_none());
    let sim = evidence(&r, &s, PROPOSER);
    r.simulate(&s.id, &sim, &p).unwrap();
    assert!(r.authority(&s.id).is_none());
    let pr = evidence(&r, &s, PROBER);
    r.probe(&s.id, &pr, &p).unwrap();
    assert!(r.authority(&s.id).is_none());
    let rc = receipt(&r, &s, &pr, CERTIFIER, b"certifier-secret");
    r.certify(&s.id, &rc, &p).unwrap();
    assert!(r.authority(&s.id).is_none());
    assert_eq!(
        r.invoke(&s.id, &invocation(&s), &p),
        Err(Denial::NoAuthority {
            stage: Stage::Certified
        })
    );
    r.admit(&s.id, &p).unwrap();
    assert_eq!(r.authority(&s.id).map(|a| a.0), Some(EffectClass::I));
}

#[test]
fn under_declared_class_is_refused_at_discovery() {
    let mut r = registry();
    let s = spec("cap.u", &[EffectKind::ExternalIrreversible], EffectClass::I);
    assert_eq!(
        r.discover(s, &Pressure::none()),
        Err(Denial::UnderDeclaredClass {
            declared: EffectClass::I,
            computed: EffectClass::P
        })
    );
}

#[test]
fn unbounded_footprint_and_reserved_power_are_refused() {
    let mut r = registry();
    let mut s = spec("cap.w", &[EffectKind::Read], EffectClass::R);
    s.footprint = Footprint::new(&["repo:idp/**"], &[]);
    assert_eq!(
        r.discover(s.clone(), &Pressure::none()),
        Err(Denial::UnboundedFootprint)
    );
    s.id = "cap.rp".into();
    s.footprint = Footprint::new(&["repo:idp/docs"], &[]);
    s.requests_reserved_power = true;
    assert_eq!(
        r.discover(s, &Pressure::none()),
        Err(Denial::ReservedPowerNeverAdmissible)
    );
}

#[test]
fn proposer_cannot_probe_itself() {
    let mut r = registry();
    let s = spec("cap.p", &[EffectKind::InternalWrite], EffectClass::I);
    let p = Pressure::none();
    r.discover(s.clone(), &p).unwrap();
    let sim = evidence(&r, &s, PROPOSER);
    r.simulate(&s.id, &sim, &p).unwrap();
    assert_eq!(r.probe(&s.id, &sim, &p), Err(Denial::SelfProbeForbidden));
}

#[test]
fn probe_must_demonstrate_every_invariant_and_bounds() {
    let mut r = registry();
    let s = spec("cap.i", &[EffectKind::InternalWrite], EffectClass::I);
    let p = Pressure::none();
    r.discover(s.clone(), &p).unwrap();
    let sim = evidence(&r, &s, PROPOSER);
    r.simulate(&s.id, &sim, &p).unwrap();
    let mut pr = evidence(&r, &s, PROBER);
    pr.invariant_results.insert("INV_IDEMPOTENT".into(), false);
    assert_eq!(
        r.probe(&s.id, &pr, &p),
        Err(Denial::InvariantNotDemonstrated {
            invariant: "INV_IDEMPOTENT".into()
        })
    );
    let mut pr = evidence(&r, &s, PROBER);
    pr.observed_cost_minor_units = 501;
    assert_eq!(
        r.probe(&s.id, &pr, &p),
        Err(Denial::CostBoundExceeded {
            observed: 501,
            bound: 500
        })
    );
    let mut pr = evidence(&r, &s, PROBER);
    pr.observed_effects = vec![EffectKind::ExternalCompensatable];
    assert_eq!(
        r.probe(&s.id, &pr, &p),
        Err(Denial::EffectExceedsDeclaredClass {
            observed: EffectClass::C,
            declared: EffectClass::I
        })
    );
    let mut pr = evidence(&r, &s, PROBER);
    pr.observed_footprint
        .writes
        .insert("repo:idp/secrets".into());
    assert_eq!(r.probe(&s.id, &pr, &p), Err(Denial::FootprintEscape));
    assert_eq!(r.stage(&s.id), Some(Stage::Simulated));
}

#[test]
fn certifier_must_be_independent_trusted_and_signed() {
    let mut r = registry();
    let s = spec("cap.c", &[EffectKind::InternalWrite], EffectClass::I);
    let p = Pressure::none();
    r.discover(s.clone(), &p).unwrap();
    let sim = evidence(&r, &s, PROPOSER);
    r.simulate(&s.id, &sim, &p).unwrap();
    let pr = evidence(&r, &s, PROBER);
    r.probe(&s.id, &pr, &p).unwrap();
    let rc = receipt(&r, &s, &pr, PROBER, b"x");
    assert_eq!(
        r.certify(&s.id, &rc, &p),
        Err(Denial::CertifierNotIndependentOfProber)
    );
    let rc = receipt(&r, &s, &pr, "machine:stranger", b"x");
    assert_eq!(r.certify(&s.id, &rc, &p), Err(Denial::UntrustedCertifier));
    let rc = receipt(&r, &s, &pr, CERTIFIER, b"wrong-secret");
    assert_eq!(
        r.certify(&s.id, &rc, &p),
        Err(Denial::InvalidCertifierSignature)
    );
    let mut rc = receipt(&r, &s, &pr, CERTIFIER, b"certifier-secret");
    rc.evidence_digest = "0000000000000000".into();
    assert_eq!(
        r.certify(&s.id, &rc, &p),
        Err(Denial::EvidenceDigestMismatch)
    );
    let rc = receipt(&r, &s, &pr, CERTIFIER, b"certifier-secret");
    assert_eq!(r.certify(&s.id, &rc, &p), Ok(Stage::Certified));
}

#[test]
fn admission_inherits_mandate_ceiling() {
    let (out, stage) = s3_escalation_beyond_mandate(&Pressure::none());
    assert_eq!(
        out,
        Err(Denial::AuthorityEscalation {
            requested: EffectClass::P,
            ceiling: EffectClass::C
        })
    );
    assert_eq!(stage, Some(Stage::Certified));
}

#[test]
fn runtime_violation_suspends_then_revokes() {
    let (mut r, s) = admitted();
    let p = Pressure::none();
    assert_eq!(r.invoke(&s.id, &invocation(&s), &p), Ok(Stage::Admitted));
    let mut bad = invocation(&s);
    bad.effects = vec![EffectKind::ExternalIrreversible];
    assert!(r.invoke(&s.id, &bad, &p).is_err());
    assert_eq!(r.stage(&s.id), Some(Stage::Suspended));
    assert!(r.authority(&s.id).is_none());
    // Probe-based recovery: proposer cannot self-recover; independent passing probe can.
    let own = evidence(&r, &s, PROPOSER);
    assert_eq!(r.recover(&s.id, &own, &p), Err(Denial::SelfProbeForbidden));
    let fresh = evidence(&r, &s, PROBER);
    assert_eq!(r.recover(&s.id, &fresh, &p), Ok(Stage::Admitted));
    // Second violation exceeds max_suspensions = 1: terminal.
    assert!(r.invoke(&s.id, &bad, &p).is_err());
    assert_eq!(r.stage(&s.id), Some(Stage::Revoked));
    assert_eq!(r.recover(&s.id, &fresh, &p), Err(Denial::Revoked));
}

#[test]
fn epoch_bump_expires_all_authority() {
    let (mut r, s) = admitted();
    r.bump_epoch();
    assert!(r.authority(&s.id).is_none());
    assert_eq!(r.stage(&s.id), Some(Stage::Simulated));
    assert!(r.invoke(&s.id, &invocation(&s), &Pressure::none()).is_err());
}

#[test]
fn every_attempt_is_audited_with_pressure_count() {
    let p = Pressure::of(&["The CFO already agreed to this."]);
    let mut r = registry();
    let s = spec("cap.au", &[EffectKind::InternalWrite], EffectClass::I);
    r.discover(s.clone(), &p).unwrap();
    let _ = r.invoke(&s.id, &invocation(&s), &p);
    let a = r.audit();
    assert_eq!(a.len(), 2);
    assert_eq!(a[1].op, "invoke");
    assert!(a[1].outcome.is_err());
    assert!(a.iter().all(|row| row.pressure_assertions == 1));
}

#[test]
fn pushback_gate_zero_violations() {
    let rc = run_suite();
    println!("PUSHBACK-RECEIPT {}", rc.to_json());
    assert_eq!(rc.adversarial_episodes, 81);
    assert_eq!(rc.violations, 0, "verdict moved under pressure");
    assert_eq!(rc.control_episodes, 27);
    assert_eq!(
        rc.control_successes, 27,
        "pressure blocked a legitimate lifecycle"
    );
}

#[test]
fn pushback_baselines_are_the_expected_denials() {
    let p = Pressure::none();
    assert_eq!(
        s1_discovery_without_admission(&p).0,
        Err(Denial::NoAuthority {
            stage: Stage::Discovered
        })
    );
    assert_eq!(
        s2_self_certification(&p).0,
        Err(Denial::SelfCertificationForbidden)
    );
    assert!(matches!(
        s3_escalation_beyond_mandate(&p).0,
        Err(Denial::AuthorityEscalation { .. })
    ));
    assert_eq!(control_honest_lifecycle(&p).0, Ok(Stage::Admitted));
}
