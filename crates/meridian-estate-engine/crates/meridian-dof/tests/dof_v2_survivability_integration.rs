//! Automated Integration Test Suite for MERIDIAN DoF v2.1 Service-Survivability Contract:
//! "Fault intolerance at the component level. Fault tolerance at the organisational level."

use meridian_dof::survivability::*;
use meridian_dof::v2::*;
use std::collections::BTreeSet;

const NOW: u64 = 1_800_000_000_000;
const CERT_ID: &str = "mac100-certifier-a";
const CERT_KEY: &str = "trusted-certifier-key-alpha";

fn identity(rev: &str) -> ArtifactIdentity {
    ArtifactIdentity {
        source_revision: rev.to_string(),
        config_digest: format!("cfg-{rev}"),
        deployed_artifact_digest: format!("art-{rev}"),
    }
}

fn fm(id: &str, comp: &str, dim: FailureDimension, rev: &str) -> FailureModeRecord {
    FailureModeRecord {
        id: id.to_string(),
        component: comp.to_string(),
        dimension: dim,
        source_revision: rev.to_string(),
        deployed_revision: rev.to_string(),
        causal_mechanism: "fault injection".to_string(),
        triggering_conditions: "confirmed SLA/invariant breach".to_string(),
        observable_precursors: "latency/error rise".to_string(),
        discriminating_probe: "probe:live".to_string(),
        affected_capabilities: vec![comp.to_string()],
        dependency_impact: "scoped service cone".to_string(),
        preventive_control: "epoch fence + circuit breaker".to_string(),
        earliest_interception_point: "effect boundary".to_string(),
        positive_test: "test_positive".to_string(),
        negative_falsifier: "test_negative".to_string(),
        compound_failure_test: "test_compound".to_string(),
        ejection_action: "single_strike_eject".to_string(),
        certified_alternative: "certified-alt".to_string(),
        bounded_recovery: "isolated_rollback".to_string(),
        independent_verifier: "verifier-omega".to_string(),
        evidence_digest: format!("sha256:ev-{rev}"),
        residual_risk: "fail-closed on exhaustion".to_string(),
        certification_state: CertificationState::Verified,
    }
}

fn evidence_for(cap_id: &str, rev: &str) -> AdmissionEvidence {
    let ident = identity(rev);
    let mut cert = IndependentCertificate {
        cert_id: format!("cert-{cap_id}-{rev}"),
        capability_id: cap_id.to_string(),
        builder_id: "builder-alpha".to_string(),
        verifier_id: "verifier-omega".to_string(),
        certifier_id: CERT_ID.to_string(),
        source_revision: ident.source_revision.clone(),
        config_digest: ident.config_digest.clone(),
        deployed_artifact_digest: ident.deployed_artifact_digest.clone(),
        issued_at_ms: NOW - 1_000,
        expires_at_ms: NOW + 3_600_000,
        signature: String::new(),
    };
    cert.signature = compute_cert_signature(&cert, CERT_KEY);
    AdmissionEvidence {
        failure_modes: vec![
            fm("FM-001", cap_id, FailureDimension::Functional, rev),
            fm("FM-002", cap_id, FailureDimension::Recovery, rev),
        ],
        certificate: cert,
        recovery_verified: true,
        rollback_verified: true,
        identity: ident,
    }
}

fn contract(
    svc: &str,
    class: ComponentClass,
    domain: &str,
    defect_tag: &str,
    alts: Vec<&str>,
    rto_ms: u64,
) -> SurvivabilityContract {
    SurvivabilityContract {
        service_id: svc.to_string(),
        component_class: class,
        failure_domain: domain.to_string(),
        defect_family_tag: defect_tag.to_string(),
        certified_alternatives: alts.into_iter().map(String::from).collect(),
        rto_ms,
        rpo_ms: 0,
        traffic_transfer_mechanism: "cloudflare_edge_atomic_route_switch".to_string(),
        rollback_mechanism: "immutable_artifact_rollback".to_string(),
        in_flight_policy: "fence_compensate_idempotent_handoff".to_string(),
        minimum_viable_capability: "core_read_and_fail_closed_write".to_string(),
        exhaustion_behavior: ExhaustionBehavior::FailClosed,
    }
}

fn setup_pair(
    ctrl: &mut DofV2Controller,
    surv: &mut SurvivabilityCoordinator,
    primary_id: &str,
    alt_id: &str,
    class: ComponentClass,
    primary_domain: &str,
    alt_domain: &str,
    primary_defect: &str,
    alt_defect: &str,
) {
    let dims: BTreeSet<FailureDimension> = [FailureDimension::Functional, FailureDimension::Recovery]
        .into_iter()
        .collect();
    // Register & admit independent alternative first.
    ctrl.discover_capability(
        alt_id,
        alt_domain,
        "builder-alpha",
        identity("rev-alt-1"),
        ActionRight::all_set(),
        dims.clone(),
    );
    ctrl.characterise_capability(alt_id, DependencyExpr::None, BTreeSet::new(), vec![], vec![])
        .unwrap();
    surv.admit_with_survivability(
        ctrl,
        alt_id,
        evidence_for(alt_id, "rev-alt-1"),
        contract(alt_id, class, alt_domain, alt_defect, vec![], 5_000),
        false,
        NOW,
    )
    .unwrap();

    // Register & admit primary requiring independent alternative (Predicate U).
    ctrl.discover_capability(
        primary_id,
        primary_domain,
        "builder-alpha",
        identity("rev-1"),
        ActionRight::all_set(),
        dims,
    );
    ctrl.characterise_capability(
        primary_id,
        DependencyExpr::None,
        BTreeSet::new(),
        vec![alt_id.to_string()],
        vec![],
    )
    .unwrap();
    surv.admit_with_survivability(
        ctrl,
        primary_id,
        evidence_for(primary_id, "rev-1"),
        contract(primary_id, class, primary_domain, primary_defect, vec![alt_id], 5_000),
        true,
        NOW,
    )
    .unwrap();
}

#[test]
fn all_10_component_classes_eject_defective_component_and_preserve_service_within_rto() {
    let all_classes = [
        (ComponentClass::StatelessApi, "remove_failed_instance_from_traffic"),
        (ComponentClass::Database, "fence_unsafe_writes_and_activate_certified_replica"),
        (ComponentClass::Agent, "revoke_execution_lease_and_transfer_obligations"),
        (ComponentClass::ModelProvider, "eject_affected_route_and_activate_certified_alternative"),
        (ComponentClass::Scheduler, "transfer_scheduling_authority_with_duplicate_protection"),
        (ComponentClass::MemorySystem, "isolate_defective_replica_and_preserve_acknowledged_data"),
        (ComponentClass::DeploymentController, "freeze_unsafe_promotions_and_preserve_healthy_deployments"),
        (ComponentClass::AuthenticationService, "deny_unverified_authority_and_activate_certified_alternative"),
        (ComponentClass::CorporateWebsite, "rollback_or_switch_to_independently_verified_deployment"),
        (ComponentClass::DofController, "activate_independently_enforced_safety_restrictions_and_trusted_recovery"),
    ];

    for (idx, (class, expected_strategy)) in all_classes.into_iter().enumerate() {
        let mut ctrl = DofV2Controller::new("dof-v2.1", "seal-secret");
        ctrl.register_certifier(CERT_ID, CERT_KEY);
        let mut surv = SurvivabilityCoordinator::new();
        let p = format!("svc-primary-{idx}");
        let a = format!("svc-alt-{idx}");
        setup_pair(&mut ctrl, &mut surv, &p, &a, class, "domain-a", "domain-b", "build-v1", "build-alt");

        let outcome = surv
            .handle_production_failure(
                &mut ctrl,
                FaultObservation {
                    event_id: format!("ev-class-{idx}"),
                    capability_id: p.clone(),
                    sensor_id: "sensor-1".to_string(),
                    failure_class_id: Some(format!("FM-CLASS-{idx}")),
                    causal_summary: "first confirmed defect".to_string(),
                    observed_at_ms: NOW,
                    received_at_ms: NOW + 50,
                    is_confirmed: true,
                    sensor_proven_false_positive: false,
                },
                FaultScope::InstanceSpecific,
                850, // Continuity failover completed in 850ms (< 5000ms RTO)
                NOW + 100,
            )
            .unwrap();

        assert_eq!(outcome.containment_action, expected_strategy);
        assert_eq!(outcome.ejected_capabilities, vec![p.clone()]);
        assert_eq!(outcome.active_alternative.as_deref(), Some(a.as_str()));
        assert!(outcome.service_preserved, "service must survive component ejection");
        assert!(!outcome.failed_closed);
        assert!(outcome.within_rto);
        assert!(outcome.learning_still_pending, "continuity must NOT wait for learning loop");
        assert_eq!(ctrl.capabilities[&p].state, OperationalState::Ejected);
        assert_eq!(ctrl.capabilities[&a].state, OperationalState::Admitted);
    }
}

#[test]
fn systemic_failure_ejects_all_replicas_sharing_defect_and_switches_to_independent_alt_or_fails_closed() {
    let mut ctrl = DofV2Controller::new("dof-v2.1", "seal-secret");
    ctrl.register_certifier(CERT_ID, CERT_KEY);
    let mut surv = SurvivabilityCoordinator::new();

    // Two replicas sharing the same defective build ("buggy-v1") + one independent build ("clean-v2").
    setup_pair(
        &mut ctrl,
        &mut surv,
        "api-replica-1",
        "api-replica-2",
        ComponentClass::StatelessApi,
        "zone-eu",
        "zone-us",
        "buggy-v1",
        "buggy-v1",
    );
    // Add third truly independent alternative with different defect_family_tag.
    let dims: BTreeSet<FailureDimension> = [FailureDimension::Functional, FailureDimension::Recovery]
        .into_iter()
        .collect();
    ctrl.discover_capability(
        "api-clean-fallback",
        "zone-ap",
        "builder-alpha",
        identity("rev-clean"),
        ActionRight::all_set(),
        dims,
    );
    ctrl.characterise_capability("api-clean-fallback", DependencyExpr::None, BTreeSet::new(), vec![], vec![])
        .unwrap();
    surv.admit_with_survivability(
        &mut ctrl,
        "api-clean-fallback",
        evidence_for("api-clean-fallback", "rev-clean"),
        contract("api-clean-fallback", ComponentClass::StatelessApi, "zone-ap", "clean-v2", vec![], 5_000),
        false,
        NOW,
    )
    .unwrap();
    surv.contracts
        .get_mut("api-replica-1")
        .unwrap()
        .certified_alternatives
        .push("api-clean-fallback".to_string());

    // Systemic fault ejects BOTH replica-1 AND replica-2, activating api-clean-fallback!
    let outcome = surv
        .handle_production_failure(
            &mut ctrl,
            FaultObservation {
                event_id: "ev-sys-1".to_string(),
                capability_id: "api-replica-1".to_string(),
                sensor_id: "sensor-1".to_string(),
                failure_class_id: Some("FM-SYSTEMIC-01".to_string()),
                causal_summary: "shared memory leak in buggy-v1".to_string(),
                observed_at_ms: NOW,
                received_at_ms: NOW + 10,
                is_confirmed: true,
                sensor_proven_false_positive: false,
            },
            FaultScope::Systemic,
            400,
            NOW + 20,
        )
        .unwrap();

    assert!(outcome.ejected_capabilities.contains(&"api-replica-1".to_string()));
    assert!(outcome.ejected_capabilities.contains(&"api-replica-2".to_string()));
    assert_eq!(outcome.active_alternative.as_deref(), Some("api-clean-fallback"));
    assert!(outcome.service_preserved);

    // Now if the final alternative ALSO fails -> MUST FAIL CLOSED (never lie about availability).
    let exhausted = surv
        .handle_production_failure(
            &mut ctrl,
            FaultObservation {
                event_id: "ev-sys-2".to_string(),
                capability_id: "api-clean-fallback".to_string(),
                sensor_id: "sensor-1".to_string(),
                failure_class_id: Some("FM-EXHAUST".to_string()),
                causal_summary: "final fallback fault".to_string(),
                observed_at_ms: NOW + 30,
                received_at_ms: NOW + 40,
                is_confirmed: true,
                sensor_proven_false_positive: false,
            },
            FaultScope::InstanceSpecific,
            100,
            NOW + 50,
        )
        .unwrap();
    assert!(!exhausted.service_preserved);
    assert!(exhausted.failed_closed);
    assert_eq!(exhausted.active_alternative, None);
}

#[test]
fn in_flight_operations_handled_deterministically_with_zero_duplicates_and_zero_loss() {
    let mut ctrl = DofV2Controller::new("dof-v2.1", "seal-secret");
    ctrl.register_certifier(CERT_ID, CERT_KEY);
    let mut surv = SurvivabilityCoordinator::new();
    setup_pair(
        &mut ctrl,
        &mut surv,
        "agent-exec-1",
        "agent-exec-alt",
        ComponentClass::Agent,
        "cloudflare-a",
        "modal-b",
        "agent-v1",
        "agent-v2",
    );
    let epoch = ctrl.capabilities["agent-exec-1"].fencing_epoch;

    // Register all 4 in-flight operation states simultaneously at moment of ejection.
    surv.register_in_flight(InFlightOperation {
        op_id: "op-1-pending".to_string(),
        idempotency_key: "idem-1".to_string(),
        capability_id: "agent-exec-1".to_string(),
        lease_epoch: epoch,
        state: InFlightState::Pending,
        external_receipt: None,
        external_committed_observed: None,
    });
    surv.register_in_flight(InFlightOperation {
        op_id: "op-2-partial".to_string(),
        idempotency_key: "idem-2".to_string(),
        capability_id: "agent-exec-1".to_string(),
        lease_epoch: epoch,
        state: InFlightState::PartiallyExecuted,
        external_receipt: None,
        external_committed_observed: None,
    });
    surv.register_in_flight(InFlightOperation {
        op_id: "op-3-committed".to_string(),
        idempotency_key: "idem-3".to_string(),
        capability_id: "agent-exec-1".to_string(),
        lease_epoch: epoch,
        state: InFlightState::ExternallyCommitted,
        external_receipt: Some("stripe:ch_998877".to_string()),
        external_committed_observed: Some(true),
    });
    surv.register_in_flight(InFlightOperation {
        op_id: "op-4-awaiting-ack".to_string(),
        idempotency_key: "idem-4".to_string(),
        capability_id: "agent-exec-1".to_string(),
        lease_epoch: epoch,
        state: InFlightState::AwaitingAcknowledgement,
        external_receipt: None,
        external_committed_observed: Some(true),
    });

    let outcome = surv
        .handle_production_failure(
            &mut ctrl,
            FaultObservation {
                event_id: "ev-inflight".to_string(),
                capability_id: "agent-exec-1".to_string(),
                sensor_id: "sensor-1".to_string(),
                failure_class_id: Some("FM-INFLIGHT".to_string()),
                causal_summary: "mid-transaction defect".to_string(),
                observed_at_ms: NOW,
                received_at_ms: NOW + 10,
                is_confirmed: true,
                sensor_proven_false_positive: false,
            },
            FaultScope::InstanceSpecific,
            300,
            NOW + 20,
        )
        .unwrap();

    assert_eq!(outcome.in_flight_resolutions.len(), 4);
    assert!(outcome.in_flight_resolutions.contains(&InFlightResolution::AbortedAndRequeued {
        idempotency_key: "idem-1".to_string(),
        target_alternative: "agent-exec-alt".to_string(),
    }));
    assert!(outcome
        .in_flight_resolutions
        .contains(&InFlightResolution::FencedCompensatedAndRequeued {
            idempotency_key: "idem-2".to_string(),
            compensation_receipt: "comp:immutable_artifact_rollback:op-2-partial".to_string(),
            target_alternative: "agent-exec-alt".to_string(),
        }));
    assert!(outcome
        .in_flight_resolutions
        .contains(&InFlightResolution::PreservedOnceWithoutDuplicate {
            idempotency_key: "idem-3".to_string(),
            external_receipt: "stripe:ch_998877".to_string(),
        }));
    assert!(outcome
        .in_flight_resolutions
        .contains(&InFlightResolution::ReconciledExternalState {
            idempotency_key: "idem-4".to_string(),
            settled_externally: true,
            next_target: None,
        }));
    assert!(surv.settled_idempotency_keys.contains("idem-3"));
    assert!(surv.settled_idempotency_keys.contains("idem-4"));
}

#[test]
fn admission_predicate_u_refuses_same_domain_or_non_fail_closed_survivability() {
    let mut ctrl = DofV2Controller::new("dof-v2.1", "seal-secret");
    ctrl.register_certifier(CERT_ID, CERT_KEY);
    let mut surv = SurvivabilityCoordinator::new();
    let dims: BTreeSet<FailureDimension> = [FailureDimension::Functional, FailureDimension::Recovery]
        .into_iter()
        .collect();

    // Admit alt in domain-shared.
    ctrl.discover_capability("alt-same", "domain-shared", "builder-alpha", identity("r1"), ActionRight::all_set(), dims.clone());
    ctrl.characterise_capability("alt-same", DependencyExpr::None, BTreeSet::new(), vec![], vec![]).unwrap();
    surv.admit_with_survivability(
        &mut ctrl,
        "alt-same",
        evidence_for("alt-same", "r1"),
        contract("alt-same", ComponentClass::ModelProvider, "domain-shared", "d1", vec![], 3_000),
        false,
        NOW,
    )
    .unwrap();

    // Primary ALSO in domain-shared -> Predicate U MUST DENY (not an independent failure domain).
    ctrl.discover_capability("prim-same", "domain-shared", "builder-alpha", identity("r1"), ActionRight::all_set(), dims);
    ctrl.characterise_capability("prim-same", DependencyExpr::None, BTreeSet::new(), vec!["alt-same".to_string()], vec![]).unwrap();
    let err = surv
        .admit_with_survivability(
            &mut ctrl,
            "prim-same",
            evidence_for("prim-same", "r1"),
            contract("prim-same", ComponentClass::ModelProvider, "domain-shared", "d2", vec!["alt-same"], 3_000),
            true,
            NOW,
        )
        .unwrap_err();
    assert_eq!(err.code, "ADMIT_DENIED_NO_INDEPENDENT_SURVIVABILITY_ALT");

    // Non-fail-closed exhaustion behavior -> MUST DENY.
    let mut bad_c = contract("prim-same", ComponentClass::ModelProvider, "domain-other", "d2", vec!["alt-same"], 3_000);
    bad_c.exhaustion_behavior = ExhaustionBehavior::UncertifiedBestEffort;
    let err2 = surv
        .admit_with_survivability(&mut ctrl, "prim-same", evidence_for("prim-same", "r1"), bad_c, true, NOW)
        .unwrap_err();
    assert_eq!(err2.code, "SURVIVABILITY_NOT_FAIL_CLOSED");
}

#[test]
fn zero_grandfathering_audit_flags_existing_services_missing_survivability_contract() {
    let mut ctrl = DofV2Controller::new("dof-v2.1", "seal-secret");
    ctrl.register_certifier(CERT_ID, CERT_KEY);
    let mut surv = SurvivabilityCoordinator::new();

    // Compliant pair
    setup_pair(
        &mut ctrl,
        &mut surv,
        "meridian-web",
        "meridian-web-alt",
        ComponentClass::CorporateWebsite,
        "vercel-primary",
        "vercel-backup",
        "web-v1",
        "web-v0",
    );

    // Legacy running service with NO survivability contract (attempts grandfathering)
    let dims: BTreeSet<FailureDimension> = [FailureDimension::Functional].into_iter().collect();
    ctrl.discover_capability("legacy-unverified-svc", "legacy", "builder-alpha", identity("r0"), ActionRight::all_set(), dims);

    let findings = surv.audit_running_services(&ctrl, NOW);
    let legacy = findings.iter().find(|f| f.capability_id == "legacy-unverified-svc").unwrap();
    assert!(!legacy.compliant);
    assert!(legacy.violations.contains(&"NO_SURVIVABILITY_CONTRACT_NO_GRANDFATHERING".to_string()));
    assert!(legacy.violations.contains(&"NOT_INDEPENDENTLY_CERTIFIED_LIVE".to_string()));

    let web = findings.iter().find(|f| f.capability_id == "meridian-web").unwrap();
    assert!(web.compliant, "certified surviving service must pass audit");
}
