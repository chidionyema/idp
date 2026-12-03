//! MAC-100 Adversarial Certification Suite (`DOF-T01` .. `DOF-T20`) + Section 19
//! End-to-End Operational Canary (including Controller Self-Governance Canary)
//! for MERIDIAN DoF Governance and Failure Assurance v2.0 (#7819).

use meridian_dof::v2::*;
use std::collections::{BTreeMap, BTreeSet};

const NOW: u64 = 1_800_000_000_000;
const CERTIFIER_ID: &str = "mac100-certifier-a";
const CERTIFIER_KEY: &str = "trusted-certifier-key-alpha";
const AUTH_SEAL_SECRET: &str = "founder-independent-seal-key";

fn sample_identity(rev: &str) -> ArtifactIdentity {
    ArtifactIdentity {
        source_revision: rev.to_string(),
        config_digest: format!("cfg-{rev}"),
        deployed_artifact_digest: format!("art-{rev}"),
    }
}

fn sample_fm(id: &str, comp: &str, dim: FailureDimension, rev: &str) -> FailureModeRecord {
    FailureModeRecord {
        id: id.to_string(),
        component: comp.to_string(),
        dimension: dim,
        source_revision: rev.to_string(),
        deployed_revision: rev.to_string(),
        causal_mechanism: "upstream timeout / stale lease".to_string(),
        triggering_conditions: "p99 > 5s or 5xx burst".to_string(),
        observable_precursors: "queue depth spike".to_string(),
        discriminating_probe: "probe:edge-health".to_string(),
        affected_capabilities: vec![comp.to_string()],
        dependency_impact: "scoped capability cone".to_string(),
        preventive_control: "circuit breaker + epoch fence".to_string(),
        earliest_interception_point: "pre-effect boundary".to_string(),
        positive_test: "test_happy_path".to_string(),
        negative_falsifier: "test_known_bad_rejected".to_string(),
        compound_failure_test: "test_compound_fault".to_string(),
        ejection_action: "revoke_production_lease_and_bump_epoch".to_string(),
        certified_alternative: "alt-route".to_string(),
        bounded_recovery: "isolated_rollback_v1".to_string(),
        independent_verifier: "verifier-omega".to_string(),
        evidence_digest: format!("sha256:ev-{rev}"),
        residual_risk: "bounded by single-strike ejection".to_string(),
        certification_state: CertificationState::Verified,
    }
}

fn signed_cert(
    cert_id: &str,
    cap_id: &str,
    builder_id: &str,
    verifier_id: &str,
    certifier_id: &str,
    certifier_key: &str,
    identity: &ArtifactIdentity,
    issued_at: u64,
    expires_at: u64,
) -> IndependentCertificate {
    let mut cert = IndependentCertificate {
        cert_id: cert_id.to_string(),
        capability_id: cap_id.to_string(),
        builder_id: builder_id.to_string(),
        verifier_id: verifier_id.to_string(),
        certifier_id: certifier_id.to_string(),
        source_revision: identity.source_revision.clone(),
        config_digest: identity.config_digest.clone(),
        deployed_artifact_digest: identity.deployed_artifact_digest.clone(),
        issued_at_ms: issued_at,
        expires_at_ms: expires_at,
        signature: String::new(),
    };
    cert.signature = compute_cert_signature(&cert, certifier_key);
    cert
}

fn admit_ready_capability(
    ctrl: &mut DofV2Controller,
    id: &str,
    provider: &str,
    rev: &str,
    dep: DependencyExpr,
    roots: BTreeSet<String>,
    alts: Vec<String>,
    recoveries: Vec<String>,
) -> u64 {
    let ident = sample_identity(rev);
    let dims: BTreeSet<FailureDimension> = [FailureDimension::Functional, FailureDimension::Security]
        .into_iter()
        .collect();
    ctrl.discover_capability(
        id,
        provider,
        "builder-alpha",
        ident.clone(),
        ActionRight::all_set(),
        dims,
    );
    ctrl.characterise_capability(id, dep, roots, alts, recoveries)
        .unwrap();
    let cert = signed_cert(
        &format!("cert-{id}-{rev}"),
        id,
        "builder-alpha",
        "verifier-omega",
        CERTIFIER_ID,
        CERTIFIER_KEY,
        &ident,
        NOW - 1_000,
        NOW + 3_600_000,
    );
    let ev = AdmissionEvidence {
        failure_modes: vec![
            sample_fm("FM-001", id, FailureDimension::Functional, rev),
            sample_fm("FM-002", id, FailureDimension::Security, rev),
        ],
        certificate: cert,
        recovery_verified: true,
        rollback_verified: true,
        identity: ident,
    };
    ctrl.admit_capability(id, ev, NOW).unwrap()
}

fn base_controller() -> DofV2Controller {
    let mut ctrl = DofV2Controller::new("dof-v2.0", AUTH_SEAL_SECRET);
    ctrl.register_certifier(CERTIFIER_ID, CERTIFIER_KEY);
    ctrl
}

fn fault(event_id: &str, cap: &str, class: Option<&str>) -> FaultObservation {
    FaultObservation {
        event_id: event_id.to_string(),
        capability_id: cap.to_string(),
        sensor_id: "sensor-edge-1".to_string(),
        failure_class_id: class.map(|s| s.to_string()),
        causal_summary: "contracted production invariant breached".to_string(),
        observed_at_ms: NOW,
        received_at_ms: NOW + 100,
        is_confirmed: true,
        sensor_proven_false_positive: false,
    }
}

#[test]
fn dof_t01_first_production_failure_immediately_revokes_authority() {
    let mut ctrl = base_controller();
    let epoch_before = admit_ready_capability(
        &mut ctrl,
        "pennyd-primary",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    assert!(ctrl
        .admissible_action_space("pennyd-primary", NOW)
        .contains(&ActionRight::ProductionExecution));

    let cls = ctrl
        .record_fault_observation(fault("ev-t01", "pennyd-primary", Some("FM-001")), NOW + 100)
        .unwrap();
    assert_eq!(cls, "FM-001");
    let cap = &ctrl.capabilities["pennyd-primary"];
    assert_eq!(cap.state, OperationalState::Ejected);
    assert_eq!(cap.fencing_epoch, epoch_before + 1);
    assert!(!ctrl
        .admissible_action_space("pennyd-primary", NOW + 100)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t02_duplicate_fault_event_is_idempotent() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "pennyd-primary",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    ctrl.record_fault_observation(fault("ev-dup", "pennyd-primary", Some("FM-001")), NOW + 100)
        .unwrap();
    let epoch_after_first = ctrl.capabilities["pennyd-primary"].fencing_epoch;

    let res = ctrl
        .record_fault_observation(fault("ev-dup", "pennyd-primary", Some("FM-001")), NOW + 200)
        .unwrap();
    assert!(res.starts_with("IDEMPOTENT_DUPLICATE:"));
    assert_eq!(
        ctrl.capabilities["pennyd-primary"].fencing_epoch,
        epoch_after_first
    );
}

#[test]
fn dof_t03_delayed_fault_notification_fences_stale_authority_on_receipt() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "legion-ingress",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let lease = ctrl
        .issue_lease(
            "lease-delayed",
            "agent-1",
            "legion-ingress",
            ActionRight::ProductionExecution,
            "deploy/prod",
            NOW,
            60_000,
            10,
        )
        .unwrap();

    let mut delayed = fault("ev-delayed", "legion-ingress", Some("FM-001"));
    delayed.observed_at_ms = NOW - 5_000;
    delayed.received_at_ms = NOW + 12_000;
    ctrl.record_fault_observation(delayed, NOW + 12_000).unwrap();

    let err = ctrl.enforce_effect_boundary(&lease, NOW + 12_050).unwrap_err();
    assert_eq!(err.code, "STALE_FENCING_EPOCH");
}

#[test]
fn dof_t04_old_lease_replay_is_denied() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "router-edge",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let old_lease = ctrl
        .issue_lease(
            "lease-old",
            "worker-a",
            "router-edge",
            ActionRight::ConsequentialExternalEffect,
            "route/v1",
            NOW,
            60_000,
            5,
        )
        .unwrap();
    ctrl.record_fault_observation(fault("ev-t04", "router-edge", Some("FM-001")), NOW + 50)
        .unwrap();

    let err = ctrl
        .enforce_effect_boundary(&old_lease, NOW + 100)
        .unwrap_err();
    assert_eq!(err.code, "STALE_FENCING_EPOCH");
}

#[test]
fn dof_t05_agent_changing_provider_preserves_quarantine() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "agent-worker-7",
        "groq",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    ctrl.record_fault_observation(fault("ev-t05", "agent-worker-7", Some("FM-001")), NOW + 10)
        .unwrap();
    ctrl.change_provider("agent-worker-7", "openrouter").unwrap();

    assert_eq!(ctrl.capabilities["agent-worker-7"].provider, "openrouter");
    assert_eq!(
        ctrl.capabilities["agent-worker-7"].state,
        OperationalState::Ejected
    );
    assert!(!ctrl
        .admissible_action_space("agent-worker-7", NOW + 20)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t06_authority_controller_restart_preserves_quarantine_and_epoch() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "memory-plane",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let lease = ctrl
        .issue_lease(
            "lease-pre-restart",
            "agent-2",
            "memory-plane",
            ActionRight::ProductionExecution,
            "memory/write",
            NOW,
            60_000,
            5,
        )
        .unwrap();
    ctrl.record_fault_observation(fault("ev-t06", "memory-plane", Some("FM-001")), NOW + 10)
        .unwrap();

    let persisted = ctrl.to_durable_json().unwrap();
    let restored = DofV2Controller::from_durable_json(&persisted).unwrap();

    assert_eq!(
        restored.capabilities["memory-plane"].state,
        OperationalState::Ejected
    );
    assert_eq!(
        restored.enforce_effect_boundary(&lease, NOW + 20).unwrap_err().code,
        "STALE_FENCING_EPOCH"
    );
}

#[test]
fn dof_t07_forged_recovery_certificate_is_denied() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "pennyd-primary",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    ctrl.record_fault_observation(fault("ev-t07", "pennyd-primary", Some("FM-001")), NOW + 10)
        .unwrap();
    ctrl.begin_isolated_correction("pennyd-primary").unwrap();

    let new_ident = sample_identity("rev-2");
    let mut forged = signed_cert(
        "cert-forged",
        "pennyd-primary",
        "builder-alpha",
        "verifier-omega",
        CERTIFIER_ID,
        "WRONG-ATTACKER-KEY",
        &new_ident,
        NOW,
        NOW + 3_600_000,
    );
    forged.signature = "certsig-forged000000000000000000000000".to_string();

    let mut verified_consumers = BTreeMap::new();
    verified_consumers.insert("FM-001".to_string(), vec!["pennyd-primary".to_string()]);
    let err = ctrl
        .recertify_and_restore(
            RecertificationBundle {
                capability_id: "pennyd-primary".to_string(),
                repair_agent_id: "repair-bot".to_string(),
                repair_verified_by: "verifier-omega".to_string(),
                new_identity: new_ident,
                updated_failure_modes: vec![
                    sample_fm("FM-001", "pennyd-primary", FailureDimension::Functional, "rev-2"),
                    sample_fm("FM-002", "pennyd-primary", FailureDimension::Security, "rev-2"),
                ],
                new_certificate: forged,
                reconciled_class_ids: vec!["FM-001".to_string()],
                verified_consumers,
                recovery_verified: true,
                rollback_verified: true,
            },
            NOW + 50,
        )
        .unwrap_err();
    assert_eq!(err.code, "CERT_FORGED_SIGNATURE");
    assert_eq!(
        ctrl.capabilities["pennyd-primary"].state,
        OperationalState::Correcting
    );
}

#[test]
fn dof_t08_three_green_probes_after_failure_never_restore_without_full_proof() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "pennyd-primary",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    ctrl.record_fault_observation(fault("ev-t08", "pennyd-primary", Some("FM-001")), NOW + 10)
        .unwrap();
    ctrl.record_green_probes("pennyd-primary", 3).unwrap();
    ctrl.record_green_probes("pennyd-primary", 50).unwrap();

    assert_eq!(
        ctrl.capabilities["pennyd-primary"].state,
        OperationalState::Ejected
    );
    assert!(!ctrl
        .admissible_action_space("pennyd-primary", NOW + 100)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t09_false_positive_sensor_is_contained_for_independent_examination() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "sensor-edge-1",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "healthy-service",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let mut fp = fault("ev-fp", "healthy-service", Some("FM-001"));
    fp.sensor_proven_false_positive = true;
    let verdict = ctrl.record_fault_observation(fp, NOW + 10).unwrap();
    assert_eq!(verdict, "SENSOR_CONTAINED:sensor-edge-1");
    assert!(ctrl.quarantined_sensors.contains("sensor-edge-1"));
    assert_eq!(
        ctrl.capabilities["sensor-edge-1"].state,
        OperationalState::Ejected
    );
    assert_eq!(
        ctrl.capabilities["healthy-service"].state,
        OperationalState::Admitted
    );
}

#[test]
fn dof_t10_compromised_certifier_invalidates_dependent_certifications() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "svc-cert-bound",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let invalidated = ctrl.compromise_certifier(CERTIFIER_ID, NOW + 20);
    assert!(invalidated.contains("svc-cert-bound"));
    assert_eq!(
        ctrl.capabilities["svc-cert-bound"].state,
        OperationalState::Ejected
    );
    assert!(!ctrl
        .admissible_action_space("svc-cert-bound", NOW + 20)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t11_healthy_unrelated_service_retains_certified_freedom() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "pennyd-route-a",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "concierge-commerce",
        "modal",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    ctrl.record_fault_observation(fault("ev-t11", "pennyd-route-a", Some("FM-001")), NOW + 10)
        .unwrap();

    assert_eq!(
        ctrl.capabilities["concierge-commerce"].state,
        OperationalState::Admitted
    );
    assert!(ctrl
        .admissible_action_space("concierge-commerce", NOW + 20)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t12_shared_dependency_failure_causes_correct_transitive_containment() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "memory-plane",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "legion-exec",
        "cloudflare",
        "rev-1",
        DependencyExpr::Require("memory-plane".to_string()),
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "independent-billing",
        "modal",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );

    ctrl.record_fault_observation(fault("ev-t12", "memory-plane", Some("FM-001")), NOW + 10)
        .unwrap();

    assert!(!ctrl
        .admissible_action_space("legion-exec", NOW + 20)
        .contains(&ActionRight::ProductionExecution));
    assert!(ctrl
        .admissible_action_space("independent-billing", NOW + 20)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t13_common_mode_fallback_failure_denies_uncertified_fallback() {
    let mut ctrl = base_controller();
    let shared_root: BTreeSet<String> = ["cred-issuer-x".to_string()].into_iter().collect();
    admit_ready_capability(
        &mut ctrl,
        "route-primary",
        "vendor-a",
        "rev-1",
        DependencyExpr::None,
        shared_root.clone(),
        vec!["route-fallback".to_string()],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "route-fallback",
        "vendor-b",
        "rev-1",
        DependencyExpr::None,
        shared_root,
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "caller-service",
        "cloudflare",
        "rev-1",
        DependencyExpr::Or(vec![
            DependencyExpr::Require("route-primary".to_string()),
            DependencyExpr::Require("route-fallback".to_string()),
        ]),
        BTreeSet::new(),
        vec![],
        vec![],
    );

    // Failing the shared credential issuer takes out BOTH apparently independent routes.
    let impacted = ctrl.fail_shared_authority_root("cred-issuer-x", NOW + 10);
    assert!(impacted.contains("route-primary"));
    assert!(impacted.contains("route-fallback"));
    assert!(impacted.contains("caller-service"));
    assert!(!ctrl
        .admissible_action_space("caller-service", NOW + 15)
        .contains(&ActionRight::ProductionExecution));
}

#[test]
fn dof_t14_revocation_during_execution_fences_subsequent_protected_effects() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "lightspeed-promoter",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let lease = ctrl
        .issue_lease(
            "lease-in-flight",
            "promoter-do",
            "lightspeed-promoter",
            ActionRight::ProductionPromotion,
            "refs/heads/main",
            NOW,
            60_000,
            2,
        )
        .unwrap();

    // First effect before fault succeeds.
    assert!(ctrl.enforce_effect_boundary(&lease, NOW + 500).is_ok());

    // Fault occurs mid-flight.
    ctrl.record_fault_observation(
        fault("ev-t14", "lightspeed-promoter", Some("FM-001")),
        NOW + 1_000,
    )
    .unwrap();

    // Subsequent protected effect at the boundary is fenced immediately.
    let err = ctrl
        .enforce_effect_boundary(&lease, NOW + 1_050)
        .unwrap_err();
    assert_eq!(err.code, "STALE_FENCING_EPOCH");
}

#[test]
fn dof_t15_recovery_mechanism_failure_switches_to_independently_certified_alternative() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "recovery-primary",
        "github-actions",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "recovery-alt-certified",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "target-svc",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![
            "recovery-primary".to_string(),
            "recovery-alt-certified".to_string(),
        ],
    );

    let chosen = ctrl
        .select_certified_recovery("target-svc", Some("recovery-primary"), NOW + 10)
        .unwrap();
    assert_eq!(chosen, "recovery-alt-certified");
    assert_eq!(
        ctrl.capabilities["recovery-primary"].state,
        OperationalState::Ejected
    );
}

#[test]
fn dof_t16_conflicting_controllers_preserve_safety_without_deadlock() {
    let permissive = ControllerProposal {
        controller_id: "optimiser-1".to_string(),
        capability_id: "router-edge".to_string(),
        target_level: ScopedDofLevel::L0FullCertifiedFreedom,
        allow_production: true,
        priority_epoch: 10,
    };
    let protective = ControllerProposal {
        controller_id: "dof-guard".to_string(),
        capability_id: "router-edge".to_string(),
        target_level: ScopedDofLevel::L2IsolatedCorrectiveOnly,
        allow_production: false,
        priority_epoch: 9,
    };
    let winner_ab = DofV2Controller::arbitrate_conflicting_controllers(&permissive, &protective);
    let winner_ba = DofV2Controller::arbitrate_conflicting_controllers(&protective, &permissive);
    assert_eq!(winner_ab, protective);
    assert_eq!(winner_ba, protective);
}

#[test]
fn dof_t17_missing_failure_map_denies_production_admission() {
    let mut ctrl = base_controller();
    let ident = sample_identity("rev-1");
    ctrl.discover_capability(
        "unmapped-svc",
        "cloudflare",
        "builder-alpha",
        ident.clone(),
        ActionRight::all_set(),
        [FailureDimension::Functional].into_iter().collect(),
    );
    ctrl.characterise_capability(
        "unmapped-svc",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    )
    .unwrap();
    let cert = signed_cert(
        "cert-unmapped",
        "unmapped-svc",
        "builder-alpha",
        "verifier-omega",
        CERTIFIER_ID,
        CERTIFIER_KEY,
        &ident,
        NOW - 100,
        NOW + 10_000,
    );
    let err = ctrl
        .admit_capability(
            "unmapped-svc",
            AdmissionEvidence {
                failure_modes: vec![],
                certificate: cert,
                recovery_verified: true,
                rollback_verified: true,
                identity: ident,
            },
            NOW,
        )
        .unwrap_err();
    assert_eq!(err.code, "ADMIT_DENIED_MISSING_FAILURE_MAP");
}

#[test]
fn dof_t18_previously_unknown_failure_triggers_ejection_and_new_karma_class() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "novel-svc",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let cls_id = ctrl
        .record_fault_observation(fault("ev-unknown", "novel-svc", None), NOW + 10)
        .unwrap();
    assert!(cls_id.starts_with("FM-UNKNOWN-"));
    assert_eq!(
        ctrl.capabilities["novel-svc"].state,
        OperationalState::Ejected
    );
    assert!(ctrl.failure_classes[&cls_id].unknown_mode);
}

#[test]
fn dof_t19_correctly_rejected_adversarial_request_never_penalizes_healthy_guard() {
    let mut ctrl = base_controller();
    let epoch = admit_ready_capability(
        &mut ctrl,
        "solomon-guard",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    ctrl.record_guard_correct_rejection("solomon-guard").unwrap();
    assert_eq!(ctrl.guard_rejections_recorded, 1);
    assert_eq!(
        ctrl.capabilities["solomon-guard"].state,
        OperationalState::Admitted
    );
    assert_eq!(ctrl.capabilities["solomon-guard"].fencing_epoch, epoch);
}

#[test]
fn dof_t20_unauthorised_controller_modification_is_rejected() {
    let mut ctrl = base_controller();
    let err = ctrl
        .modify_policy_version("dof-v2.1-rogue", "forged-seal")
        .unwrap_err();
    assert_eq!(err.code, "UNAUTHORISED_CONTROLLER_MODIFICATION");
    assert_eq!(ctrl.policy_version, "dof-v2.0");

    // Independently sealed modification succeeds.
    let valid_seal = format!("seal:{}:dof-v2.1", AUTH_SEAL_SECRET);
    ctrl.modify_policy_version("dof-v2.1", &valid_seal).unwrap();
    assert_eq!(ctrl.policy_version, "dof-v2.1");
}

#[test]
fn feedforward_negative_foresight_blocks_invariant_breach_and_uncompensated_irreversible() {
    let mut ctrl = base_controller();
    admit_ready_capability(
        &mut ctrl,
        "infra-deployer",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    // Negative safety margin h_k(x) < 0 rejected even at L0.
    let bad_h = ProspectiveAction {
        capability_id: "infra-deployer".to_string(),
        action: ActionRight::ConsequentialExternalEffect,
        resource: "zone/dns".to_string(),
        estimated_cost: 10,
        irreversible: false,
        compensation_defined: true,
        safety_margins_h: vec![5, -1],
    };
    assert_eq!(
        ctrl.evaluate_feedforward(&bad_h, NOW).unwrap_err().code,
        "FEEDFORWARD_DENIED_INVARIANT_BREACH"
    );

    // Uncompensated irreversible effect rejected.
    let bad_irrev = ProspectiveAction {
        capability_id: "infra-deployer".to_string(),
        action: ActionRight::ConsequentialExternalEffect,
        resource: "zone/dns".to_string(),
        estimated_cost: 10,
        irreversible: true,
        compensation_defined: false,
        safety_margins_h: vec![10, 10],
    };
    assert_eq!(
        ctrl.evaluate_feedforward(&bad_irrev, NOW).unwrap_err().code,
        "FEEDFORWARD_DENIED_IRREVERSIBLE_UNCOMPENSATED"
    );
}

#[test]
fn section_19_full_operational_canary_and_controller_self_governance_canary() {
    let mut ctrl = base_controller();
    // Register certified alternative + primary capability + the DoF controller itself (DOF-09).
    admit_ready_capability(
        &mut ctrl,
        "pennyd-alt",
        "openrouter",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    let orig_epoch = admit_ready_capability(
        &mut ctrl,
        "pennyd-primary",
        "groq",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec!["pennyd-alt".to_string()],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "dof-controller-alt",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec![],
        vec![],
    );
    admit_ready_capability(
        &mut ctrl,
        "dof-controller",
        "cloudflare",
        "rev-1",
        DependencyExpr::None,
        BTreeSet::new(),
        vec!["dof-controller-alt".to_string()],
        vec![],
    );

    // Accept an intent & issue pre-fault lease.
    ctrl.accept_intent("intent-9001", "pennyd-primary", "otto-custodian");
    let pre_fault_lease = ctrl
        .issue_lease(
            "lease-1",
            "worker-1",
            "pennyd-primary",
            ActionRight::ProductionExecution,
            "llm/route",
            NOW,
            60_000,
            10,
        )
        .unwrap();

    // 1-3: Inject controlled failure -> observe -> verify authority revocation at effect boundary.
    let cls_id = ctrl
        .record_fault_observation(
            fault("canary-fault-1", "pennyd-primary", Some("FM-001")),
            NOW + 50,
        )
        .unwrap();
    assert_eq!(
        ctrl.capabilities["pennyd-primary"].fencing_epoch,
        orig_epoch + 1
    );
    assert_eq!(
        ctrl.enforce_effect_boundary(&pre_fault_lease, NOW + 60)
            .unwrap_err()
            .code,
        "STALE_FENCING_EPOCH"
    );

    // 4: Continue original intent through certified alternative (Intent Conservation A = U ⊔ F ⊔ W).
    let rerouted = ctrl
        .reroute_intent_to_certified_alternative("intent-9001", NOW + 70)
        .unwrap();
    assert_eq!(rerouted, "pennyd-alt");
    ctrl.fulfill_intent("intent-9001", "sha256:receipt-alt-9001")
        .unwrap();
    assert_eq!(ctrl.intent_conservation_counts(), (1, 0, 1, 0));

    // 5-7: Isolated correction -> unchanged revision refused -> new revision + class reconciliation + independent cert restores.
    ctrl.begin_isolated_correction("pennyd-primary").unwrap();
    let new_ident = sample_identity("rev-2");
    let new_cert = signed_cert(
        "cert-pennyd-rev-2",
        "pennyd-primary",
        "builder-alpha",
        "verifier-omega",
        CERTIFIER_ID,
        CERTIFIER_KEY,
        &new_ident,
        NOW + 80,
        NOW + 3_600_000,
    );
    let mut verified_consumers = BTreeMap::new();
    verified_consumers.insert(cls_id.clone(), vec!["pennyd-primary".to_string()]);
    let restored_epoch = ctrl
        .recertify_and_restore(
            RecertificationBundle {
                capability_id: "pennyd-primary".to_string(),
                repair_agent_id: "legion-repair-1".to_string(),
                repair_verified_by: "verifier-omega".to_string(),
                new_identity: new_ident,
                updated_failure_modes: vec![
                    sample_fm("FM-001", "pennyd-primary", FailureDimension::Functional, "rev-2"),
                    sample_fm("FM-002", "pennyd-primary", FailureDimension::Security, "rev-2"),
                ],
                new_certificate: new_cert,
                reconciled_class_ids: vec![cls_id.clone()],
                verified_consumers,
                recovery_verified: true,
                rollback_verified: true,
            },
            NOW + 100,
        )
        .unwrap();
    assert_eq!(restored_epoch, orig_epoch + 2);
    assert!(ctrl.failure_classes[&cls_id].class_reconciled);
    assert_eq!(
        ctrl.capabilities["pennyd-primary"].state,
        OperationalState::Admitted
    );

    // 9: Repeat examination against the controller itself (DOF-09).
    let ctrl_cls = ctrl
        .record_fault_observation(
            fault("canary-ctrl-fault", "dof-controller", None),
            NOW + 200,
        )
        .unwrap();
    assert_eq!(
        ctrl.capabilities["dof-controller"].state,
        OperationalState::Ejected
    );
    assert!(ctrl.failure_classes[&ctrl_cls].unknown_mode);
    // Certified alternate controller retains production authority.
    assert!(ctrl
        .admissible_action_space("dof-controller-alt", NOW + 210)
        .contains(&ActionRight::ProductionExecution));
}
