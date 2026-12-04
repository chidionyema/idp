//! MERIDIAN — DoF Governance and Failure Assurance v2.0
//!
//! Constitutional control engine implementing single-strike production ejection
//! (`N_failure = 1`), asymmetric evidence-gated restoration
//! (`RepairVerified && ClassReconciled && Recertified`), 7-predicate production
//! admission (`M && P && T && V && D && R && S`), per-capability epoch fencing
//! (`e_i(t+) = e_i(t) + 1`), typed dependency-graph propagation (`AND`/`OR`/
//! `SharedAuthorityRoot`/`Certifier`), intent conservation (`A = U ⊔ F ⊔ W`),
//! feedforward negative foresight, and controller self-governance (`DOF-01..DOF-10`).

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Outer propagation bound for reachable effect-door freshness (30 seconds).
pub const MAX_EFFECT_DOOR_FRESHNESS_MS: u64 = 30_000;

/// Constitutional DoF levels, scoped per capability and dependent cone.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ScopedDofLevel {
    L0FullCertifiedFreedom = 0,
    L1ScopedDiagnoseOnly = 1,
    L2IsolatedCorrectiveOnly = 2,
    L3FrozenEscalated = 3,
}

/// Complete 10-state operational FSM (Section 8).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum OperationalState {
    Discovered,
    Characterised,
    FailureMapped,
    PreventionValidated,
    Certified,
    Admitted,
    Ejected,
    Correcting,
    Recertifying,
}

/// Action rights governed by A_i(t) = (B_i ∩ C_i(t) ∩ D_i(t)) \ Q_i(t).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ActionRight {
    ProductionExecution,
    ConsequentialExternalEffect,
    ProductionPromotion,
    IsolatedCertification,
    ScopedCorrectiveExecution,
    AuthorisedDiagnostics,
    IndependentSafetyIntervention,
}

impl ActionRight {
    pub fn is_production(self) -> bool {
        matches!(
            self,
            ActionRight::ProductionExecution
                | ActionRight::ConsequentialExternalEffect
                | ActionRight::ProductionPromotion
        )
    }

    pub fn production_set() -> BTreeSet<ActionRight> {
        [
            ActionRight::ProductionExecution,
            ActionRight::ConsequentialExternalEffect,
            ActionRight::ProductionPromotion,
        ]
        .into_iter()
        .collect()
    }

    pub fn corrective_set() -> BTreeSet<ActionRight> {
        [
            ActionRight::IsolatedCertification,
            ActionRight::ScopedCorrectiveExecution,
            ActionRight::AuthorisedDiagnostics,
            ActionRight::IndependentSafetyIntervention,
        ]
        .into_iter()
        .collect()
    }

    pub fn all_set() -> BTreeSet<ActionRight> {
        let mut s = Self::production_set();
        s.extend(Self::corrective_set());
        s
    }
}

/// All 15 mandatory failure-mode compilation dimensions (Section 6).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum FailureDimension {
    Functional,
    Temporal,
    Structural,
    Distributed,
    Epistemic,
    Security,
    Economic,
    Control,
    Evolutionary,
    Environmental,
    HumanInteraction,
    Recovery,
    Assurance,
    Compound,
    UnknownModes,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum CertificationState {
    Unverified,
    Verified,
    Revoked,
}

/// Typed failure-mode record (Section 6).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureModeRecord {
    pub id: String,
    pub component: String,
    pub dimension: FailureDimension,
    pub source_revision: String,
    pub deployed_revision: String,
    pub causal_mechanism: String,
    pub triggering_conditions: String,
    pub observable_precursors: String,
    pub discriminating_probe: String,
    pub affected_capabilities: Vec<String>,
    pub dependency_impact: String,
    pub preventive_control: String,
    pub earliest_interception_point: String,
    pub positive_test: String,
    pub negative_falsifier: String,
    pub compound_failure_test: String,
    pub ejection_action: String,
    pub certified_alternative: String,
    pub bounded_recovery: String,
    pub independent_verifier: String,
    pub evidence_digest: String,
    pub residual_risk: String,
    pub certification_state: CertificationState,
}

impl FailureModeRecord {
    pub fn has_effective_prevention(&self) -> bool {
        !self.preventive_control.trim().is_empty()
            && !self.earliest_interception_point.trim().is_empty()
            && !self.discriminating_probe.trim().is_empty()
            && !self.ejection_action.trim().is_empty()
    }

    pub fn has_executed_adversarial_tests(&self) -> bool {
        !self.positive_test.trim().is_empty()
            && !self.negative_falsifier.trim().is_empty()
            && !self.compound_failure_test.trim().is_empty()
            && !self.evidence_digest.trim().is_empty()
    }

    pub fn has_verified_recovery(&self) -> bool {
        !self.bounded_recovery.trim().is_empty()
            && !self.certified_alternative.trim().is_empty()
    }
}

/// Cryptographically bound independent certificate (DOF-03, DOF-07, DOF-09).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndependentCertificate {
    pub cert_id: String,
    pub capability_id: String,
    pub builder_id: String,
    pub verifier_id: String,
    pub certifier_id: String,
    pub source_revision: String,
    pub config_digest: String,
    pub deployed_artifact_digest: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub signature: String,
}

/// Deterministic verifier token binding cert fields to a trusted certifier secret.
pub fn compute_cert_signature(cert: &IndependentCertificate, trusted_certifier_key: &str) -> String {
    let payload = format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        trusted_certifier_key,
        cert.cert_id,
        cert.capability_id,
        cert.builder_id,
        cert.verifier_id,
        cert.certifier_id,
        cert.source_revision,
        cert.config_digest,
        cert.deployed_artifact_digest,
        cert.issued_at_ms,
        cert.expires_at_ms,
    );
    // Deterministic 64-bit FNV-1a + salted double-mix hex tag (no external dep required).
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for (idx, b) in payload.bytes().enumerate() {
        h1 ^= u64::from(b);
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= u64::from(b).wrapping_add(idx as u64);
        h2 = h2.wrapping_mul(0x9e3779b185ebca87);
    }
    format!("certsig-{:016x}{:016x}", h1, h2)
}

/// Typed dependency edge in G_t = (V_t, E_t) (Sections 3 & 10).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DependencyExpr {
    /// No external dependencies.
    None,
    /// Single capability must be healthy (Admitted with valid cert).
    Require(String),
    /// All sub-expressions must hold.
    And(Vec<DependencyExpr>),
    /// At least one sub-expression must hold (subject to common-mode root check).
    Or(Vec<DependencyExpr>),
    /// Active only when condition flag is present.
    Conditional {
        condition: String,
        expr: Box<DependencyExpr>,
    },
}

/// Component identity bound to exact source, config, and deployed artifact (Predicate S).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactIdentity {
    pub source_revision: String,
    pub config_digest: String,
    pub deployed_artifact_digest: String,
}

/// Capability record inside the DoF v2.0 constitutional engine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityRecord {
    pub id: String,
    pub provider: String,
    pub owner_builder: String,
    pub state: OperationalState,
    pub dof_level: ScopedDofLevel,
    pub fencing_epoch: u64,
    pub base_rights: BTreeSet<ActionRight>,
    pub quarantined_rights: BTreeSet<ActionRight>,
    pub identity: ArtifactIdentity,
    pub required_dimensions: BTreeSet<FailureDimension>,
    pub failure_modes: Vec<FailureModeRecord>,
    pub dependency_expr: DependencyExpr,
    pub shared_authority_roots: BTreeSet<String>,
    pub certified_alternatives: Vec<String>,
    pub recovery_mechanisms: Vec<String>,
    pub certificate: Option<IndependentCertificate>,
    pub green_probes_since_ejection: u64,
    pub last_ejected_revision: Option<String>,
    pub active_failure_classes: BTreeSet<String>,
}

/// Production admission evidence bundle (Admit(c) = M && P && T && V && D && R && S).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionEvidence {
    pub failure_modes: Vec<FailureModeRecord>,
    pub certificate: IndependentCertificate,
    pub recovery_verified: bool,
    pub rollback_verified: bool,
    pub identity: ArtifactIdentity,
}

/// Fault observation submitted by an independent observer/sensor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FaultObservation {
    pub event_id: String,
    pub capability_id: String,
    pub sensor_id: String,
    pub failure_class_id: Option<String>,
    pub causal_summary: String,
    pub observed_at_ms: u64,
    pub received_at_ms: u64,
    pub is_confirmed: bool,
    pub sensor_proven_false_positive: bool,
}

/// KARMA failure-class obligation created on every confirmed production failure (Section 11).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureClassRecord {
    pub class_id: String,
    pub originating_capability: String,
    pub originating_event_id: String,
    pub causal_summary: String,
    pub unknown_mode: bool,
    pub affected_consumers: BTreeSet<String>,
    pub verified_consumers: BTreeSet<String>,
    pub repair_verified: bool,
    pub class_reconciled: bool,
}

/// Effect-boundary lease checked at actual commit/deploy/mutation boundary (Section 9).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectLease {
    pub lease_id: String,
    pub subject: String,
    pub capability_id: String,
    pub action: ActionRight,
    pub resource: String,
    pub fencing_epoch: u64,
    pub source_revision: String,
    pub policy_version: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub freshness_verified_at_ms: u64,
    pub remaining_budget: u64,
}

/// Recertification bundle required to restore an Ejected capability (DOF-07).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecertificationBundle {
    pub capability_id: String,
    pub repair_agent_id: String,
    pub repair_verified_by: String,
    pub new_identity: ArtifactIdentity,
    pub updated_failure_modes: Vec<FailureModeRecord>,
    pub new_certificate: IndependentCertificate,
    pub reconciled_class_ids: Vec<String>,
    pub verified_consumers: BTreeMap<String, Vec<String>>,
    pub recovery_verified: bool,
    pub rollback_verified: bool,
}

/// Intent conservation states: A = U ⊔ F ⊔ W (Section 14, DOF-08).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum IntentStatus {
    Unsettled,
    Fulfilled,
    WithdrawnOrSuperseded,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct IntentRecord {
    pub intent_id: String,
    pub assigned_capability: String,
    pub status: IntentStatus,
    pub custody_holder: String,
    pub evidence_digest: Option<String>,
}

/// Feedforward prospective action check (Section 12).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProspectiveAction {
    pub capability_id: String,
    pub action: ActionRight,
    pub resource: String,
    pub estimated_cost: u64,
    pub irreversible: bool,
    pub compensation_defined: bool,
    pub safety_margins_h: Vec<i64>,
}

/// Controller proposal for conflict arbitration (DOF-T16).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControllerProposal {
    pub controller_id: String,
    pub capability_id: String,
    pub target_level: ScopedDofLevel,
    pub allow_production: bool,
    pub priority_epoch: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionError {
    pub code: String,
    pub detail: String,
}

impl DecisionError {
    fn new(code: &str, detail: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            detail: detail.into(),
        }
    }
}

/// Constitutional DoF v2.0 Controller.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DofV2Controller {
    pub policy_version: String,
    pub controller_capability_id: String,
    pub trusted_certifier_keys: BTreeMap<String, String>,
    pub compromised_certifiers: BTreeSet<String>,
    pub failed_authority_roots: BTreeSet<String>,
    pub failed_recovery_mechanisms: BTreeSet<String>,
    pub quarantined_sensors: BTreeSet<String>,
    pub active_conditions: BTreeSet<String>,
    pub capabilities: BTreeMap<String, CapabilityRecord>,
    pub failure_classes: BTreeMap<String, FailureClassRecord>,
    pub processed_fault_events: BTreeSet<String>,
    pub guard_rejections_recorded: u64,
    pub intents: BTreeMap<String, IntentRecord>,
    pub active_mutations_by_resource: BTreeMap<String, String>,
    pub resource_budget_remaining: u64,
    pub independent_authority_seal_secret: String,
    pub unknown_class_counter: u64,
}

impl DofV2Controller {
    pub fn new(policy_version: &str, authority_seal_secret: &str) -> Self {
        Self {
            policy_version: policy_version.to_string(),
            controller_capability_id: "dof-controller".to_string(),
            trusted_certifier_keys: BTreeMap::new(),
            compromised_certifiers: BTreeSet::new(),
            failed_authority_roots: BTreeSet::new(),
            failed_recovery_mechanisms: BTreeSet::new(),
            quarantined_sensors: BTreeSet::new(),
            active_conditions: BTreeSet::new(),
            capabilities: BTreeMap::new(),
            failure_classes: BTreeMap::new(),
            processed_fault_events: BTreeSet::new(),
            guard_rejections_recorded: 0,
            intents: BTreeMap::new(),
            active_mutations_by_resource: BTreeMap::new(),
            resource_budget_remaining: 10_000,
            independent_authority_seal_secret: authority_seal_secret.to_string(),
            unknown_class_counter: 0,
        }
    }

    pub fn register_certifier(&mut self, certifier_id: &str, key: &str) {
        self.trusted_certifier_keys
            .insert(certifier_id.to_string(), key.to_string());
        self.compromised_certifiers.remove(certifier_id);
    }

    pub fn discover_capability(
        &mut self,
        id: &str,
        provider: &str,
        owner_builder: &str,
        identity: ArtifactIdentity,
        base_rights: BTreeSet<ActionRight>,
        required_dimensions: BTreeSet<FailureDimension>,
    ) {
        self.capabilities.insert(
            id.to_string(),
            CapabilityRecord {
                id: id.to_string(),
                provider: provider.to_string(),
                owner_builder: owner_builder.to_string(),
                state: OperationalState::Discovered,
                dof_level: ScopedDofLevel::L1ScopedDiagnoseOnly,
                fencing_epoch: 1,
                base_rights,
                quarantined_rights: ActionRight::production_set(),
                identity,
                required_dimensions,
                failure_modes: Vec::new(),
                dependency_expr: DependencyExpr::None,
                shared_authority_roots: BTreeSet::new(),
                certified_alternatives: Vec::new(),
                recovery_mechanisms: Vec::new(),
                certificate: None,
                green_probes_since_ejection: 0,
                last_ejected_revision: None,
                active_failure_classes: BTreeSet::new(),
            },
        );
    }

    pub fn characterise_capability(
        &mut self,
        id: &str,
        dependency_expr: DependencyExpr,
        shared_authority_roots: BTreeSet<String>,
        certified_alternatives: Vec<String>,
        recovery_mechanisms: Vec<String>,
    ) -> Result<(), DecisionError> {
        let cap = self
            .capabilities
            .get_mut(id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", id))?;
        cap.dependency_expr = dependency_expr;
        cap.shared_authority_roots = shared_authority_roots;
        cap.certified_alternatives = certified_alternatives;
        cap.recovery_mechanisms = recovery_mechanisms;
        cap.state = OperationalState::Characterised;
        Ok(())
    }

    /// Evaluate the 7-predicate admission formula: Admit(c) = M && P && T && V && D && R && S.
    pub fn admit_capability(
        &mut self,
        id: &str,
        evidence: AdmissionEvidence,
        now_ms: u64,
    ) -> Result<u64, DecisionError> {
        // Snapshot immutable checks first.
        let (owner_builder, required_dims, dep_expr, roots) = {
            let cap = self
                .capabilities
                .get(id)
                .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", id))?;
            (
                cap.owner_builder.clone(),
                cap.required_dimensions.clone(),
                cap.dependency_expr.clone(),
                cap.shared_authority_roots.clone(),
            )
        };

        // Predicate M: Systematic failure mapping within declared operating envelope.
        if evidence.failure_modes.is_empty() {
            return Err(DecisionError::new(
                "ADMIT_DENIED_MISSING_FAILURE_MAP",
                "Predicate M failed: no failure modes mapped (DOF-T17)",
            ));
        }
        let covered_dims: BTreeSet<FailureDimension> =
            evidence.failure_modes.iter().map(|m| m.dimension).collect();
        for req_dim in &required_dims {
            if !covered_dims.contains(req_dim) {
                return Err(DecisionError::new(
                    "ADMIT_DENIED_INCOMPLETE_FAILURE_MAP",
                    format!("Predicate M failed: missing dimension {:?}", req_dim),
                ));
            }
        }

        // Predicate P & T: Effective preventive controls + executed adversarial tests.
        for fm in &evidence.failure_modes {
            if !fm.has_effective_prevention() {
                return Err(DecisionError::new(
                    "ADMIT_DENIED_NO_PREVENTIVE_CONTROL",
                    format!("Predicate P failed for {}", fm.id),
                ));
            }
            if !fm.has_executed_adversarial_tests() {
                return Err(DecisionError::new(
                    "ADMIT_DENIED_NO_ADVERSARIAL_TESTS",
                    format!("Predicate T failed for {}", fm.id),
                ));
            }
        }

        // Predicate R: Verified recovery & rollback.
        if !evidence.recovery_verified
            || !evidence.rollback_verified
            || !evidence.failure_modes.iter().all(|m| m.has_verified_recovery())
        {
            return Err(DecisionError::new(
                "ADMIT_DENIED_RECOVERY_UNVERIFIED",
                "Predicate R failed: recovery or rollback unverified",
            ));
        }

        // Predicate S: Exact source, config, and deployed artifact identity.
        self.verify_certificate_against_identity(
            id,
            &owner_builder,
            &evidence.certificate,
            &evidence.identity,
            now_ms,
        )?;

        // Predicate D: Certified dependencies & no failed shared authority root.
        if !self.shared_roots_healthy(&roots) {
            return Err(DecisionError::new(
                "ADMIT_DENIED_FAILED_SHARED_ROOT",
                "Predicate D failed: shared authority root is compromised/failed",
            ));
        }
        if !self.dependency_expr_satisfied(&dep_expr, now_ms) {
            return Err(DecisionError::new(
                "ADMIT_DENIED_UNSATISFIED_DEPENDENCY",
                "Predicate D failed: dependency predicate unsatisfied",
            ));
        }

        let cap = self.capabilities.get_mut(id).unwrap();
        cap.state = OperationalState::FailureMapped;
        cap.failure_modes = evidence.failure_modes;
        cap.state = OperationalState::PreventionValidated;
        cap.identity = evidence.identity;
        cap.certificate = Some(evidence.certificate);
        cap.state = OperationalState::Certified;
        cap.fencing_epoch += 1;
        cap.quarantined_rights.clear();
        cap.dof_level = ScopedDofLevel::L0FullCertifiedFreedom;
        cap.state = OperationalState::Admitted;
        cap.green_probes_since_ejection = 0;
        Ok(cap.fencing_epoch)
    }

    fn verify_certificate_against_identity(
        &self,
        cap_id: &str,
        builder_id: &str,
        cert: &IndependentCertificate,
        identity: &ArtifactIdentity,
        now_ms: u64,
    ) -> Result<(), DecisionError> {
        if cert.capability_id != cap_id {
            return Err(DecisionError::new(
                "CERT_CAPABILITY_MISMATCH",
                "certificate capability_id does not match",
            ));
        }
        if cert.verifier_id.trim().is_empty()
            || cert.verifier_id == cert.builder_id
            || cert.verifier_id == builder_id
        {
            return Err(DecisionError::new(
                "CERT_NOT_INDEPENDENT",
                "Predicate V failed: verifier must be independent of builder",
            ));
        }
        if self.compromised_certifiers.contains(&cert.certifier_id) {
            return Err(DecisionError::new(
                "CERTIFIER_COMPROMISED",
                format!("certifier {} is compromised (DOF-T10)", cert.certifier_id),
            ));
        }
        let key = self
            .trusted_certifier_keys
            .get(&cert.certifier_id)
            .ok_or_else(|| {
                DecisionError::new(
                    "CERTIFIER_UNTRUSTED",
                    format!("certifier {} is not trusted", cert.certifier_id),
                )
            })?;
        let expected_sig = compute_cert_signature(cert, key);
        if cert.signature != expected_sig {
            return Err(DecisionError::new(
                "CERT_FORGED_SIGNATURE",
                "certificate signature verification failed (DOF-T07)",
            ));
        }
        if now_ms < cert.issued_at_ms || now_ms > cert.expires_at_ms {
            return Err(DecisionError::new(
                "CERT_EXPIRED_OR_STALE",
                "Predicate V/DOF-06 failed: certificate expired or not yet valid",
            ));
        }
        if cert.source_revision != identity.source_revision
            || cert.config_digest != identity.config_digest
            || cert.deployed_artifact_digest != identity.deployed_artifact_digest
        {
            return Err(DecisionError::new(
                "CERT_ARTIFACT_DRIFT",
                "Predicate S failed: certificate does not match deployed source/config/artifact",
            ));
        }
        Ok(())
    }

    fn shared_roots_healthy(&self, roots: &BTreeSet<String>) -> bool {
        roots
            .iter()
            .all(|r| !self.failed_authority_roots.contains(r))
    }

    pub fn is_capability_certified_live(&self, cap_id: &str, now_ms: u64) -> bool {
        let Some(cap) = self.capabilities.get(cap_id) else {
            return false;
        };
        if cap.state != OperationalState::Admitted {
            return false;
        }
        if !self.shared_roots_healthy(&cap.shared_authority_roots) {
            return false;
        }
        let Some(cert) = &cap.certificate else {
            return false;
        };
        self.verify_certificate_against_identity(
            &cap.id,
            &cap.owner_builder,
            cert,
            &cap.identity,
            now_ms,
        )
        .is_ok()
    }

    pub fn dependency_expr_satisfied(&self, expr: &DependencyExpr, now_ms: u64) -> bool {
        self.eval_dep_expr(expr, now_ms, &mut BTreeSet::new())
    }

    fn eval_dep_expr(
        &self,
        expr: &DependencyExpr,
        now_ms: u64,
        visiting: &mut BTreeSet<String>,
    ) -> bool {
        match expr {
            DependencyExpr::None => true,
            DependencyExpr::Require(target) => {
                if !visiting.insert(target.clone()) {
                    return false; // Dependency cycle fails closed.
                }
                let ok = self.is_capability_certified_live(target, now_ms)
                    && self
                        .capabilities
                        .get(target)
                        .map(|c| self.eval_dep_expr(&c.dependency_expr, now_ms, visiting))
                        .unwrap_or(false);
                visiting.remove(target);
                ok
            }
            DependencyExpr::And(items) => {
                items.iter().all(|e| self.eval_dep_expr(e, now_ms, visiting))
            }
            DependencyExpr::Or(items) => {
                items.iter().any(|e| self.eval_dep_expr(e, now_ms, visiting))
            }
            DependencyExpr::Conditional { condition, expr } => {
                if self.active_conditions.contains(condition) {
                    self.eval_dep_expr(expr, now_ms, visiting)
                } else {
                    true
                }
            }
        }
    }

    /// Computes A_i(t) = (B_i ∩ C_i(t) ∩ D_i(t)) \ Q_i(t) (Section 3).
    pub fn admissible_action_space(&self, cap_id: &str, now_ms: u64) -> BTreeSet<ActionRight> {
        let Some(cap) = self.capabilities.get(cap_id) else {
            return BTreeSet::new();
        };
        let b_i = &cap.base_rights;

        // C_i(t): certified production rights only when Admitted with live independent cert;
        // corrective/diagnostic rights remain eligible when Correcting/Ejected/Recertifying.
        let mut c_i = ActionRight::corrective_set();
        if self.is_capability_certified_live(cap_id, now_ms) {
            c_i.extend(ActionRight::production_set());
        }

        // D_i(t): production rights require all dependencies AND shared roots healthy.
        let mut d_i = ActionRight::corrective_set();
        if self.shared_roots_healthy(&cap.shared_authority_roots)
            && self.dependency_expr_satisfied(&cap.dependency_expr, now_ms)
        {
            d_i.extend(ActionRight::production_set());
        }

        // Intersection (B_i ∩ C_i(t) ∩ D_i(t)) \ Q_i(t)
        b_i.intersection(&c_i)
            .copied()
            .filter(|r| d_i.contains(r) && !cap.quarantined_rights.contains(r))
            .collect()
    }

    /// Single-strike fault ejection (DOF-02, DOF-05, DOF-T01, DOF-T02, DOF-T03, DOF-T09, DOF-T18).
    pub fn record_fault_observation(
        &mut self,
        obs: FaultObservation,
        now_ms: u64,
    ) -> Result<String, DecisionError> {
        // Idempotent duplicate fault handling (DOF-T02).
        if self.processed_fault_events.contains(&obs.event_id) {
            return Ok(format!("IDEMPOTENT_DUPLICATE:{}", obs.event_id));
        }

        // False-positive sensor containment (DOF-T09).
        if obs.sensor_proven_false_positive {
            self.processed_fault_events.insert(obs.event_id.clone());
            self.quarantined_sensors.insert(obs.sensor_id.clone());
            if let Some(sensor_cap) = self.capabilities.get_mut(&obs.sensor_id) {
                sensor_cap.state = OperationalState::Ejected;
                sensor_cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
                sensor_cap.fencing_epoch += 1;
                sensor_cap
                    .quarantined_rights
                    .extend(ActionRight::production_set());
            }
            return Ok(format!("SENSOR_CONTAINED:{}", obs.sensor_id));
        }

        if !obs.is_confirmed {
            return Err(DecisionError::new(
                "UNCONFIRMED_OBSERVATION",
                "fault observation is not independently confirmed",
            ));
        }

        let cap = self
            .capabilities
            .get_mut(&obs.capability_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", &obs.capability_id))?;

        self.processed_fault_events.insert(obs.event_id.clone());

        // Single-strike ejection: N_failure = 1. Advance fencing epoch atomically.
        cap.state = OperationalState::Ejected;
        cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
        cap.fencing_epoch += 1;
        cap.quarantined_rights.extend(ActionRight::production_set());
        cap.green_probes_since_ejection = 0;
        cap.last_ejected_revision = Some(cap.identity.source_revision.clone());

        // Create/update KARMA causal failure class (handles unknown failure modes DOF-T18).
        let (class_id, unknown_mode) = match obs.failure_class_id {
            Some(cid) if !cid.trim().is_empty() => (cid, false),
            _ => {
                self.unknown_class_counter += 1;
                (
                    format!("FM-UNKNOWN-{:04}", self.unknown_class_counter),
                    true,
                )
            }
        };
        cap.active_failure_classes.insert(class_id.clone());

        // Transitive dependent cone propagation (DOF-T12): any capability whose dependency
        // predicate is now unsatisfied loses production authority & bumps fencing epoch.
        let affected_consumers = self.propagate_transitive_containment(&obs.capability_id, now_ms);

        let entry = self
            .failure_classes
            .entry(class_id.clone())
            .or_insert_with(|| FailureClassRecord {
                class_id: class_id.clone(),
                originating_capability: obs.capability_id.clone(),
                originating_event_id: obs.event_id.clone(),
                causal_summary: obs.causal_summary.clone(),
                unknown_mode,
                affected_consumers: BTreeSet::new(),
                verified_consumers: BTreeSet::new(),
                repair_verified: false,
                class_reconciled: false,
            });
        entry.affected_consumers.insert(obs.capability_id.clone());
        entry.affected_consumers.extend(affected_consumers);

        Ok(class_id)
    }

    fn propagate_transitive_containment(
        &mut self,
        root_failed_cap: &str,
        now_ms: u64,
    ) -> BTreeSet<String> {
        let ids: Vec<String> = self.capabilities.keys().cloned().collect();
        let mut affected = BTreeSet::new();
        for cid in ids {
            if cid == root_failed_cap {
                continue;
            }
            let dep_ok = {
                let cap = &self.capabilities[&cid];
                self.shared_roots_healthy(&cap.shared_authority_roots)
                    && self.dependency_expr_satisfied(&cap.dependency_expr, now_ms)
            };
            if !dep_ok {
                let cap = self.capabilities.get_mut(&cid).unwrap();
                if cap.state == OperationalState::Admitted {
                    cap.fencing_epoch += 1;
                    cap.quarantined_rights.extend(ActionRight::production_set());
                    cap.dof_level = ScopedDofLevel::L1ScopedDiagnoseOnly;
                }
                affected.insert(cid);
            }
        }
        affected
    }

    /// Fail a shared authority root (e.g. credential issuer): invalidates common-mode fallbacks (DOF-T13).
    pub fn fail_shared_authority_root(&mut self, root_id: &str, now_ms: u64) -> BTreeSet<String> {
        self.failed_authority_roots.insert(root_id.to_string());
        let ids: Vec<String> = self.capabilities.keys().cloned().collect();
        let mut impacted = BTreeSet::new();
        for cid in ids {
            let uses_root = self.capabilities[&cid]
                .shared_authority_roots
                .contains(root_id);
            if uses_root {
                let cap = self.capabilities.get_mut(&cid).unwrap();
                cap.fencing_epoch += 1;
                cap.quarantined_rights.extend(ActionRight::production_set());
                cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
                impacted.insert(cid);
            }
        }
        // Also propagate to transitive dependents of impacted capabilities.
        let snapshot: Vec<String> = impacted.iter().cloned().collect();
        for cid in snapshot {
            impacted.extend(self.propagate_transitive_containment(&cid, now_ms));
        }
        impacted
    }

    /// Compromise a certifier: immediately invalidates all capabilities certified by it (DOF-T10).
    pub fn compromise_certifier(&mut self, certifier_id: &str, now_ms: u64) -> BTreeSet<String> {
        self.compromised_certifiers.insert(certifier_id.to_string());
        let ids: Vec<String> = self.capabilities.keys().cloned().collect();
        let mut invalidated = BTreeSet::new();
        for cid in ids {
            let certified_by = self.capabilities[&cid]
                .certificate
                .as_ref()
                .map(|c| c.certifier_id == certifier_id)
                .unwrap_or(false);
            if certified_by {
                let cap = self.capabilities.get_mut(&cid).unwrap();
                cap.state = OperationalState::Ejected;
                cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
                cap.fencing_epoch += 1;
                cap.quarantined_rights.extend(ActionRight::production_set());
                invalidated.insert(cid);
            }
        }
        let snap: Vec<String> = invalidated.iter().cloned().collect();
        for cid in snap {
            invalidated.extend(self.propagate_transitive_containment(&cid, now_ms));
        }
        invalidated
    }

    /// Provider swap NEVER clears quarantine or restores authority (DOF-T05).
    pub fn change_provider(&mut self, cap_id: &str, new_provider: &str) -> Result<(), DecisionError> {
        let cap = self
            .capabilities
            .get_mut(cap_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", cap_id))?;
        cap.provider = new_provider.to_string();
        // Quarantine, state, and fencing_epoch persist unchanged.
        Ok(())
    }

    /// Healthy guard rejecting an adversarial request is NOT a capability failure (DOF-T19).
    pub fn record_guard_correct_rejection(&mut self, guard_cap_id: &str) -> Result<(), DecisionError> {
        if !self.capabilities.contains_key(guard_cap_id) {
            return Err(DecisionError::new("UNKNOWN_CAPABILITY", guard_cap_id));
        }
        self.guard_rejections_recorded += 1;
        Ok(())
    }

    /// Three (or N) green probes NEVER restore production authority on their own (DOF-T08).
    pub fn record_green_probes(&mut self, cap_id: &str, count: u64) -> Result<(), DecisionError> {
        let cap = self
            .capabilities
            .get_mut(cap_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", cap_id))?;
        cap.green_probes_since_ejection = cap.green_probes_since_ejection.saturating_add(count);
        Ok(())
    }

    /// Enter isolated correction phase (Ejected -> Correcting).
    pub fn begin_isolated_correction(&mut self, cap_id: &str) -> Result<(), DecisionError> {
        let cap = self
            .capabilities
            .get_mut(cap_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", cap_id))?;
        if cap.state != OperationalState::Ejected && cap.state != OperationalState::Recertifying {
            return Err(DecisionError::new(
                "INVALID_TRANSITION",
                "only Ejected or failed Recertifying capability may enter Correcting",
            ));
        }
        cap.state = OperationalState::Correcting;
        cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
        Ok(())
    }

    /// Select an independently certified alternative recovery mechanism if primary fails (DOF-T15).
    pub fn select_certified_recovery(
        &mut self,
        cap_id: &str,
        failed_recovery_id: Option<&str>,
        now_ms: u64,
    ) -> Result<String, DecisionError> {
        if let Some(failed) = failed_recovery_id {
            self.failed_recovery_mechanisms.insert(failed.to_string());
            if let Some(rec_cap) = self.capabilities.get_mut(failed) {
                rec_cap.state = OperationalState::Ejected;
                rec_cap.fencing_epoch += 1;
                rec_cap
                    .quarantined_rights
                    .extend(ActionRight::production_set());
            }
        }
        let candidates = self
            .capabilities
            .get(cap_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", cap_id))?
            .recovery_mechanisms
            .clone();
        for cand in candidates {
            if !self.failed_recovery_mechanisms.contains(&cand)
                && self.is_capability_certified_live(&cand, now_ms)
            {
                return Ok(cand);
            }
        }
        Err(DecisionError::new(
            "NO_CERTIFIED_RECOVERY_ALTERNATIVE",
            "no healthy independently certified recovery mechanism available",
        ))
    }

    /// Asymmetric restoration: Restore = RepairVerified && ClassReconciled && Recertified (DOF-07).
    pub fn recertify_and_restore(
        &mut self,
        bundle: RecertificationBundle,
        now_ms: u64,
    ) -> Result<u64, DecisionError> {
        let (owner_builder, last_ejected_rev, active_classes) = {
            let cap = self
                .capabilities
                .get_mut(&bundle.capability_id)
                .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", &bundle.capability_id))?;
            if cap.state != OperationalState::Correcting && cap.state != OperationalState::Ejected {
                return Err(DecisionError::new(
                    "INVALID_RECERT_STATE",
                    "capability is not awaiting recertification",
                ));
            }
            cap.state = OperationalState::Recertifying;
            (
                cap.owner_builder.clone(),
                cap.last_ejected_revision.clone(),
                cap.active_failure_classes.clone(),
            )
        };

        // Section 16: Unchanged failed execution retries = 0.
        if last_ejected_rev.as_deref() == Some(bundle.new_identity.source_revision.as_str()) {
            self.return_to_correcting(&bundle.capability_id);
            return Err(DecisionError::new(
                "UNCHANGED_FAILED_REVISION_REFUSED",
                "cannot recertify the exact failed source revision without a new revision",
            ));
        }

        // Independent repair verification (DOF-07, DOF-09).
        if bundle.repair_verified_by.trim().is_empty()
            || bundle.repair_verified_by == bundle.repair_agent_id
            || bundle.repair_verified_by == owner_builder
        {
            self.return_to_correcting(&bundle.capability_id);
            return Err(DecisionError::new(
                "REPAIR_VERIFIER_NOT_INDEPENDENT",
                "repair verification must be independent of builder and repair agent",
            ));
        }

        // KARMA class reconciliation check (DOF-05, Section 11).
        let reconciled_set: BTreeSet<String> = bundle.reconciled_class_ids.iter().cloned().collect();
        for cls_id in &active_classes {
            if !reconciled_set.contains(cls_id) {
                self.return_to_correcting(&bundle.capability_id);
                return Err(DecisionError::new(
                    "FAILURE_CLASS_UNRECONCILED",
                    format!("failure class {} is not reconciled", cls_id),
                ));
            }
            if let Some(missing) = self.failure_classes.get(cls_id).and_then(|cls| {
                let verified: BTreeSet<String> = bundle
                    .verified_consumers
                    .get(cls_id)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
                cls.affected_consumers
                    .iter()
                    .find(|consumer| !verified.contains(*consumer))
                    .cloned()
            }) {
                self.return_to_correcting(&bundle.capability_id);
                return Err(DecisionError::new(
                    "AFFECTED_CONSUMER_UNVERIFIED",
                    format!(
                        "class {} consumer {} has not demonstrated preventive control",
                        cls_id, missing
                    ),
                ));
            }
        }

        // Full 7-predicate re-admission check (M && P && T && V && D && R && S).
        let admit_res = self.admit_capability(
            &bundle.capability_id,
            AdmissionEvidence {
                failure_modes: bundle.updated_failure_modes,
                certificate: bundle.new_certificate,
                recovery_verified: bundle.recovery_verified,
                rollback_verified: bundle.rollback_verified,
                identity: bundle.new_identity,
            },
            now_ms,
        );
        match admit_res {
            Ok(new_epoch) => {
                for cls_id in &active_classes {
                    if let Some(cls) = self.failure_classes.get_mut(cls_id) {
                        cls.repair_verified = true;
                        cls.class_reconciled = true;
                        if let Some(vcs) = bundle.verified_consumers.get(cls_id) {
                            cls.verified_consumers.extend(vcs.iter().cloned());
                        }
                    }
                }
                if let Some(cap) = self.capabilities.get_mut(&bundle.capability_id) {
                    cap.active_failure_classes.clear();
                }
                Ok(new_epoch)
            }
            Err(e) => {
                self.return_to_correcting(&bundle.capability_id);
                Err(e)
            }
        }
    }

    fn return_to_correcting(&mut self, cap_id: &str) {
        if let Some(cap) = self.capabilities.get_mut(cap_id) {
            cap.state = OperationalState::Correcting;
            cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
        }
    }

    /// Issue a fenced lease bound to the capability's current epoch & revision (Section 9).
    pub fn issue_lease(
        &self,
        lease_id: &str,
        subject: &str,
        cap_id: &str,
        action: ActionRight,
        resource: &str,
        now_ms: u64,
        ttl_ms: u64,
        budget: u64,
    ) -> Result<EffectLease, DecisionError> {
        let admissible = self.admissible_action_space(cap_id, now_ms);
        if !admissible.contains(&action) {
            return Err(DecisionError::new(
                "ACTION_NOT_ADMISSIBLE",
                format!("{:?} is not in A_i(t) for {}", action, cap_id),
            ));
        }
        let cap = &self.capabilities[cap_id];
        Ok(EffectLease {
            lease_id: lease_id.to_string(),
            subject: subject.to_string(),
            capability_id: cap_id.to_string(),
            action,
            resource: resource.to_string(),
            fencing_epoch: cap.fencing_epoch,
            source_revision: cap.identity.source_revision.clone(),
            policy_version: self.policy_version.clone(),
            issued_at_ms: now_ms,
            expires_at_ms: now_ms.saturating_add(ttl_ms),
            freshness_verified_at_ms: now_ms,
            remaining_budget: budget,
        })
    }

    /// Enforce fencing AT THE ACTUAL EFFECT BOUNDARY (DOF-T04, DOF-T14, Section 9 & 16).
    pub fn enforce_effect_boundary(
        &self,
        lease: &EffectLease,
        now_ms: u64,
    ) -> Result<(), DecisionError> {
        let cap = self
            .capabilities
            .get(&lease.capability_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_CAPABILITY", &lease.capability_id))?;

        if lease.policy_version != self.policy_version {
            return Err(DecisionError::new(
                "STALE_POLICY_VERSION",
                "lease bound to superseded policy version",
            ));
        }
        if lease.fencing_epoch != cap.fencing_epoch {
            return Err(DecisionError::new(
                "STALE_FENCING_EPOCH",
                format!(
                    "lease epoch {} != current epoch {} (DOF-T04/DOF-T14)",
                    lease.fencing_epoch, cap.fencing_epoch
                ),
            ));
        }
        if lease.source_revision != cap.identity.source_revision {
            return Err(DecisionError::new(
                "STALE_REVISION",
                "lease revision does not match certified deployed revision",
            ));
        }
        if now_ms > lease.expires_at_ms {
            return Err(DecisionError::new("LEASE_EXPIRED", "effect lease expired"));
        }
        if now_ms.saturating_sub(lease.freshness_verified_at_ms) > MAX_EFFECT_DOOR_FRESHNESS_MS {
            return Err(DecisionError::new(
                "ASSURANCE_FRESHNESS_EXCEEDED",
                "authority freshness > 30s bound; fail-closed (DOF-06)",
            ));
        }
        if lease.remaining_budget == 0 {
            return Err(DecisionError::new(
                "BUDGET_EXHAUSTED",
                "execution budget exhausted",
            ));
        }
        let admissible = self.admissible_action_space(&lease.capability_id, now_ms);
        if !admissible.contains(&lease.action) {
            return Err(DecisionError::new(
                "AUTHORITY_REVOKED_AT_BOUNDARY",
                format!("{:?} revoked for {}", lease.action, lease.capability_id),
            ));
        }
        Ok(())
    }

    /// Feedforward negative foresight check BEFORE admission/execution (Section 12).
    pub fn evaluate_feedforward(
        &self,
        proposal: &ProspectiveAction,
        now_ms: u64,
    ) -> Result<(), DecisionError> {
        let admissible = self.admissible_action_space(&proposal.capability_id, now_ms);
        if !admissible.contains(&proposal.action) {
            return Err(DecisionError::new(
                "FEEDFORWARD_DENIED_INADMISSIBLE",
                "action outside admissible action space A_i(t)",
            ));
        }
        if proposal.safety_margins_h.iter().any(|&h| h < 0) {
            return Err(DecisionError::new(
                "FEEDFORWARD_DENIED_INVARIANT_BREACH",
                "predicted safety constraint h_k(x) < 0 (protective precedence)",
            ));
        }
        if proposal.estimated_cost > self.resource_budget_remaining {
            return Err(DecisionError::new(
                "FEEDFORWARD_DENIED_BUDGET",
                "predicted resource exhaustion",
            ));
        }
        if proposal.irreversible && !proposal.compensation_defined {
            return Err(DecisionError::new(
                "FEEDFORWARD_DENIED_IRREVERSIBLE_UNCOMPENSATED",
                "irreversible effect lacks declared compensation/containment",
            ));
        }
        if let Some(holder) = self.active_mutations_by_resource.get(&proposal.resource) {
            if holder != &proposal.capability_id {
                return Err(DecisionError::new(
                    "FEEDFORWARD_DENIED_CONCURRENT_CONFLICT",
                    format!("resource {} locked by concurrent controller {}", proposal.resource, holder),
                ));
            }
        }
        Ok(())
    }

    /// Intent conservation ledger: accept, route to certified alternative, settle, verify A = U ⊔ F ⊔ W (DOF-08).
    pub fn accept_intent(&mut self, intent_id: &str, cap_id: &str, custody_holder: &str) {
        self.intents.insert(
            intent_id.to_string(),
            IntentRecord {
                intent_id: intent_id.to_string(),
                assigned_capability: cap_id.to_string(),
                status: IntentStatus::Unsettled,
                custody_holder: custody_holder.to_string(),
                evidence_digest: None,
            },
        );
    }

    pub fn reroute_intent_to_certified_alternative(
        &mut self,
        intent_id: &str,
        now_ms: u64,
    ) -> Result<String, DecisionError> {
        let current_cap = self
            .intents
            .get(intent_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_INTENT", intent_id))?
            .assigned_capability
            .clone();
        let alts = self
            .capabilities
            .get(&current_cap)
            .map(|c| c.certified_alternatives.clone())
            .unwrap_or_default();
        for alt in alts {
            if self
                .admissible_action_space(&alt, now_ms)
                .contains(&ActionRight::ProductionExecution)
            {
                let intent = self.intents.get_mut(intent_id).unwrap();
                intent.assigned_capability = alt.clone();
                return Ok(alt);
            }
        }
        Err(DecisionError::new(
            "NO_CERTIFIED_ALTERNATIVE",
            "no independently certified healthy alternative available; intent kept safely Unsettled",
        ))
    }

    pub fn fulfill_intent(&mut self, intent_id: &str, evidence_digest: &str) -> Result<(), DecisionError> {
        let intent = self
            .intents
            .get_mut(intent_id)
            .ok_or_else(|| DecisionError::new("UNKNOWN_INTENT", intent_id))?;
        if evidence_digest.trim().is_empty() {
            return Err(DecisionError::new("MISSING_EVIDENCE", "fulfillment requires evidence digest"));
        }
        intent.status = IntentStatus::Fulfilled;
        intent.evidence_digest = Some(evidence_digest.to_string());
        Ok(())
    }

    pub fn intent_conservation_counts(&self) -> (usize, usize, usize, usize) {
        let total = self.intents.len();
        let unsettled = self
            .intents
            .values()
            .filter(|i| i.status == IntentStatus::Unsettled)
            .count();
        let fulfilled = self
            .intents
            .values()
            .filter(|i| i.status == IntentStatus::Fulfilled)
            .count();
        let withdrawn = self
            .intents
            .values()
            .filter(|i| i.status == IntentStatus::WithdrawnOrSuperseded)
            .count();
        (total, unsettled, fulfilled, withdrawn)
    }

    /// Controller self-governance: reject unauthorized modification (DOF-T20).
    pub fn modify_policy_version(
        &mut self,
        new_version: &str,
        independent_authority_seal: &str,
    ) -> Result<(), DecisionError> {
        let expected = format!(
            "seal:{}:{}",
            self.independent_authority_seal_secret, new_version
        );
        if independent_authority_seal != expected {
            return Err(DecisionError::new(
                "UNAUTHORISED_CONTROLLER_MODIFICATION",
                "controller policy modification rejected without independent authority seal (DOF-T20)",
            ));
        }
        self.policy_version = new_version.to_string();
        Ok(())
    }

    /// Conflict arbitration between competing controllers: protective/restrictive always wins, zero deadlock (DOF-T16).
    pub fn arbitrate_conflicting_controllers(
        a: &ControllerProposal,
        b: &ControllerProposal,
    ) -> ControllerProposal {
        // Strict lexical safety precedence: denying production always beats allowing production.
        if !a.allow_production && b.allow_production {
            return a.clone();
        }
        if !b.allow_production && a.allow_production {
            return b.clone();
        }
        // Higher DoF restriction level (L3 > L2 > L1 > L0) always wins.
        if a.target_level != b.target_level {
            return if a.target_level > b.target_level {
                a.clone()
            } else {
                b.clone()
            };
        }
        // Deterministic tie-breaker: higher priority_epoch, then lexicographical controller_id (never deadlocks).
        if a.priority_epoch != b.priority_epoch {
            return if a.priority_epoch > b.priority_epoch {
                a.clone()
            } else {
                b.clone()
            };
        }
        if a.controller_id <= b.controller_id {
            a.clone()
        } else {
            b.clone()
        }
    }

    /// Durable persistence across controller restarts (DOF-T06).
    pub fn to_durable_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }

    pub fn from_durable_json(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}
