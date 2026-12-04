//! Service-Survivability Extension (DoF v2.1 — Fault Intolerance at Component Level,
//! Fault Tolerance at Organisational Level) extending `meridian_dof::v2` (#7819).
//!
//! Implements:
//! - 10 component-class containment strategies (StatelessApi..DofController)
//! - Instance-specific vs Systemic blast-radius ejection (ejects all replicas sharing defect)
//! - Strengthened 8th Admission Predicate `U` (SurvivabilityContract with independent failure domains)
//! - Decoupled Fast (Safety) / Continuity (Availability within RTO) / Learning (Reliability) loops
//! - Deterministic In-Flight Operation State Machine (`Pending`, `PartiallyExecuted`,
//!   `ExternallyCommitted`, `AwaitingAcknowledgement`) with idempotency & zero-duplicate guarantee
//! - Zero-Grandfathering Live Estate Service Survivability Audit.

use crate::v2::{
    ActionRight, AdmissionEvidence, DecisionError, DofV2Controller, FaultObservation,
    OperationalState, ScopedDofLevel,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The 10 running component classes and their mandatory first-failure containment strategies.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ComponentClass {
    StatelessApi,
    Database,
    Agent,
    ModelProvider,
    Scheduler,
    MemorySystem,
    DeploymentController,
    AuthenticationService,
    CorporateWebsite,
    DofController,
}

impl ComponentClass {
    pub fn first_failure_strategy(self) -> &'static str {
        match self {
            ComponentClass::StatelessApi => "remove_failed_instance_from_traffic",
            ComponentClass::Database => "fence_unsafe_writes_and_activate_certified_replica",
            ComponentClass::Agent => "revoke_execution_lease_and_transfer_obligations",
            ComponentClass::ModelProvider => "eject_affected_route_and_activate_certified_alternative",
            ComponentClass::Scheduler => "transfer_scheduling_authority_with_duplicate_protection",
            ComponentClass::MemorySystem => "isolate_defective_replica_and_preserve_acknowledged_data",
            ComponentClass::DeploymentController => {
                "freeze_unsafe_promotions_and_preserve_healthy_deployments"
            }
            ComponentClass::AuthenticationService => {
                "deny_unverified_authority_and_activate_certified_alternative"
            }
            ComponentClass::CorporateWebsite => {
                "rollback_or_switch_to_independently_verified_deployment"
            }
            ComponentClass::DofController => {
                "activate_independently_enforced_safety_restrictions_and_trusted_recovery"
            }
        }
    }
}

/// Whether a fault is isolated to a single instance or systemic across all replicas/versions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FaultScope {
    InstanceSpecific,
    Systemic,
}

/// Exhaustion behavior when every independently certified alternative has failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ExhaustionBehavior {
    FailClosed,
    UncertifiedBestEffort, // Rejected at admission (predicate U)
}

/// Mandatory Service-Survivability Contract (8th admission predicate U).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurvivabilityContract {
    pub service_id: String,
    pub component_class: ComponentClass,
    pub failure_domain: String,
    pub defect_family_tag: String,
    pub certified_alternatives: Vec<String>,
    pub rto_ms: u64,
    pub rpo_ms: u64,
    pub traffic_transfer_mechanism: String,
    pub rollback_mechanism: String,
    pub in_flight_policy: String,
    pub minimum_viable_capability: String,
    pub exhaustion_behavior: ExhaustionBehavior,
}

impl SurvivabilityContract {
    pub fn validate_static(&self) -> Result<(), DecisionError> {
        if self.service_id.trim().is_empty() || self.failure_domain.trim().is_empty() {
            return Err(DecisionError {
                code: "SURVIVABILITY_MISSING_IDENTITY".to_string(),
                detail: "service_id and failure_domain are required".to_string(),
            });
        }
        if self.rto_ms == 0 {
            return Err(DecisionError {
                code: "SURVIVABILITY_INVALID_RTO".to_string(),
                detail: "rto_ms must be > 0".to_string(),
            });
        }
        if self.traffic_transfer_mechanism.trim().is_empty()
            || self.rollback_mechanism.trim().is_empty()
            || self.in_flight_policy.trim().is_empty()
            || self.minimum_viable_capability.trim().is_empty()
        {
            return Err(DecisionError {
                code: "SURVIVABILITY_INCOMPLETE_CONTRACT".to_string(),
                detail: "traffic_transfer, rollback, in_flight_policy, and minimum_viable_capability are mandatory".to_string(),
            });
        }
        if self.exhaustion_behavior != ExhaustionBehavior::FailClosed {
            return Err(DecisionError {
                code: "SURVIVABILITY_NOT_FAIL_CLOSED".to_string(),
                detail: "exhaustion_behavior must be FailClosed".to_string(),
            });
        }
        Ok(())
    }
}

/// Deterministic in-flight operation states at the exact moment of authority revocation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum InFlightState {
    Pending,
    PartiallyExecuted,
    ExternallyCommitted,
    AwaitingAcknowledgement,
}

/// Resolution produced by the Continuity loop for an in-flight operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum InFlightResolution {
    AbortedAndRequeued {
        idempotency_key: String,
        target_alternative: String,
    },
    FencedCompensatedAndRequeued {
        idempotency_key: String,
        compensation_receipt: String,
        target_alternative: String,
    },
    PreservedOnceWithoutDuplicate {
        idempotency_key: String,
        external_receipt: String,
    },
    ReconciledExternalState {
        idempotency_key: String,
        settled_externally: bool,
        next_target: Option<String>,
    },
    HeldFailClosedUnsettled {
        idempotency_key: String,
        reason: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InFlightOperation {
    pub op_id: String,
    pub idempotency_key: String,
    pub capability_id: String,
    pub lease_epoch: u64,
    pub state: InFlightState,
    pub external_receipt: Option<String>,
    pub external_committed_observed: Option<bool>,
}

/// Outcome of executing the Fast (Safety) + Continuity (Availability) loops on a fault.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainmentOutcome {
    pub fault_scope: FaultScope,
    pub component_class: ComponentClass,
    pub containment_action: String,
    pub ejected_capabilities: Vec<String>,
    pub active_alternative: Option<String>,
    pub service_preserved: bool,
    pub failed_closed: bool,
    pub continuity_elapsed_ms: u64,
    pub within_rto: bool,
    pub learning_class_id: String,
    pub learning_still_pending: bool,
    pub in_flight_resolutions: Vec<InFlightResolution>,
}

/// Result of zero-grandfathering survivability audit on a running service.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceAuditFinding {
    pub capability_id: String,
    pub compliant: bool,
    pub violations: Vec<String>,
}

/// Survivability orchestrator layered cleanly onto the ONE existing `DofV2Controller`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SurvivabilityCoordinator {
    pub contracts: BTreeMap<String, SurvivabilityContract>,
    pub in_flight_ops: BTreeMap<String, InFlightOperation>,
    pub settled_idempotency_keys: BTreeSet<String>,
}

impl SurvivabilityCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register and validate the 8th Admission Predicate U (Survivability) + 7 predicates M..S.
    pub fn admit_with_survivability(
        &mut self,
        ctrl: &mut DofV2Controller,
        cap_id: &str,
        evidence: AdmissionEvidence,
        contract: SurvivabilityContract,
        require_independent_alternative: bool,
        now_ms: u64,
    ) -> Result<u64, DecisionError> {
        contract.validate_static()?;

        if require_independent_alternative {
            let mut has_independent_alt = false;
            for alt_id in &contract.certified_alternatives {
                if alt_id == cap_id {
                    continue;
                }
                if !ctrl.is_capability_certified_live(alt_id, now_ms) {
                    continue;
                }
                let alt_domain = self
                    .contracts
                    .get(alt_id)
                    .map(|c| c.failure_domain.as_str())
                    .unwrap_or("");
                let alt_roots = ctrl
                    .capabilities
                    .get(alt_id)
                    .map(|c| &c.shared_authority_roots);
                let my_roots = ctrl
                    .capabilities
                    .get(cap_id)
                    .map(|c| &c.shared_authority_roots);
                let shares_root = match (alt_roots, my_roots) {
                    (Some(a), Some(b)) => !a.is_disjoint(b),
                    _ => false,
                };
                if !alt_domain.is_empty() && alt_domain != contract.failure_domain && !shares_root {
                    has_independent_alt = true;
                    break;
                }
            }
            if !has_independent_alt {
                return Err(DecisionError {
                    code: "ADMIT_DENIED_NO_INDEPENDENT_SURVIVABILITY_ALT".to_string(),
                    detail: format!(
                        "Predicate U failed for {}: no certified alternative in an independent failure domain",
                        cap_id
                    ),
                });
            }
        }

        let epoch = ctrl.admit_capability(cap_id, evidence, now_ms)?;
        self.contracts.insert(cap_id.to_string(), contract);
        Ok(epoch)
    }

    pub fn register_in_flight(&mut self, op: InFlightOperation) {
        self.in_flight_ops.insert(op.op_id.clone(), op);
    }

    /// Execute Fast Loop (immediate ejection) + Continuity Loop (failover within RTO +
    /// deterministic in-flight handling) decoupled from the slower Learning Loop.
    pub fn handle_production_failure(
        &mut self,
        ctrl: &mut DofV2Controller,
        obs: FaultObservation,
        scope: FaultScope,
        continuity_elapsed_ms: u64,
        now_ms: u64,
    ) -> Result<ContainmentOutcome, DecisionError> {
        let primary_id = obs.capability_id.clone();
        let contract = self.contracts.get(&primary_id).cloned().ok_or_else(|| DecisionError {
            code: "MISSING_SURVIVABILITY_CONTRACT".to_string(),
            detail: format!("capability {} has no survivability contract", primary_id),
        })?;

        // 1. FAST LOOP (Safety — Immediate): Single-strike ejection of primary component.
        let class_id = ctrl.record_fault_observation(obs.clone(), now_ms)?;
        let mut ejected = vec![primary_id.clone()];

        // If failure is SYSTEMIC, eject ALL replicas/versions inheriting the same defect family!
        if scope == FaultScope::Systemic {
            let defect_tag = contract.defect_family_tag.clone();
            let same_defect_ids: Vec<String> = self
                .contracts
                .iter()
                .filter(|(cid, c)| **cid != primary_id && c.defect_family_tag == defect_tag)
                .map(|(cid, _)| cid.clone())
                .collect();
            for sibling_id in same_defect_ids {
                if let Some(cap) = ctrl.capabilities.get_mut(&sibling_id) {
                    cap.state = OperationalState::Ejected;
                    cap.dof_level = ScopedDofLevel::L2IsolatedCorrectiveOnly;
                    cap.fencing_epoch += 1;
                    cap.quarantined_rights
                        .extend(ActionRight::production_set());
                    cap.active_failure_classes.insert(class_id.clone());
                    ejected.push(sibling_id.clone());
                }
                if let Some(cls) = ctrl.failure_classes.get_mut(&class_id) {
                    cls.affected_consumers.insert(sibling_id);
                }
            }
        }

        // 2. CONTINUITY LOOP (Availability — within service RTO, decoupled from Learning):
        // Find an independently certified, healthy alternative NOT in the ejected set.
        let ejected_set: BTreeSet<String> = ejected.iter().cloned().collect();
        let active_alternative = contract.certified_alternatives.iter().find(|alt| {
            !ejected_set.contains(*alt)
                && ctrl
                    .admissible_action_space(alt, now_ms)
                    .contains(&ActionRight::ProductionExecution)
        }).cloned();

        let service_preserved = active_alternative.is_some();
        let failed_closed = !service_preserved;
        let within_rto = continuity_elapsed_ms <= contract.rto_ms;

        // 3. DETERMINISTIC IN-FLIGHT OPERATION HANDLING (Zero Duplicate, Zero Loss).
        let op_ids: Vec<String> = self
            .in_flight_ops
            .iter()
            .filter(|(_, op)| ejected_set.contains(&op.capability_id))
            .map(|(id, _)| id.clone())
            .collect();

        let mut resolutions = Vec::new();
        for op_id in op_ids {
            let op = self.in_flight_ops.remove(&op_id).unwrap();
            let resolution = match op.state {
                InFlightState::Pending => match &active_alternative {
                    Some(alt) => InFlightResolution::AbortedAndRequeued {
                        idempotency_key: op.idempotency_key,
                        target_alternative: alt.clone(),
                    },
                    None => InFlightResolution::HeldFailClosedUnsettled {
                        idempotency_key: op.idempotency_key,
                        reason: "all_certified_alternatives_exhausted".to_string(),
                    },
                },
                InFlightState::PartiallyExecuted => match &active_alternative {
                    Some(alt) => InFlightResolution::FencedCompensatedAndRequeued {
                        idempotency_key: op.idempotency_key.clone(),
                        compensation_receipt: format!("comp:{}:{}", contract.rollback_mechanism, op.op_id),
                        target_alternative: alt.clone(),
                    },
                    None => InFlightResolution::HeldFailClosedUnsettled {
                        idempotency_key: op.idempotency_key,
                        reason: "compensated_and_held_no_certified_alternative".to_string(),
                    },
                },
                InFlightState::ExternallyCommitted => {
                    // NEVER duplicate an already externally committed transaction!
                    self.settled_idempotency_keys
                        .insert(op.idempotency_key.clone());
                    InFlightResolution::PreservedOnceWithoutDuplicate {
                        idempotency_key: op.idempotency_key,
                        external_receipt: op
                            .external_receipt
                            .unwrap_or_else(|| format!("reconciled:{}", op.op_id)),
                    }
                }
                InFlightState::AwaitingAcknowledgement => {
                    if op.external_committed_observed == Some(true) {
                        self.settled_idempotency_keys
                            .insert(op.idempotency_key.clone());
                        InFlightResolution::ReconciledExternalState {
                            idempotency_key: op.idempotency_key,
                            settled_externally: true,
                            next_target: None,
                        }
                    } else if let Some(alt) = &active_alternative {
                        InFlightResolution::ReconciledExternalState {
                            idempotency_key: op.idempotency_key,
                            settled_externally: false,
                            next_target: Some(alt.clone()),
                        }
                    } else {
                        InFlightResolution::HeldFailClosedUnsettled {
                            idempotency_key: op.idempotency_key,
                            reason: "awaiting_ack_unsettled_fail_closed".to_string(),
                        }
                    }
                }
            };
            resolutions.push(resolution);
        }

        // Learning loop remains asynchronously open until causal class is reconciled & recertified.
        let learning_still_pending = ctrl
            .failure_classes
            .get(&class_id)
            .map(|c| !c.class_reconciled)
            .unwrap_or(true);

        Ok(ContainmentOutcome {
            fault_scope: scope,
            component_class: contract.component_class,
            containment_action: contract.component_class.first_failure_strategy().to_string(),
            ejected_capabilities: ejected,
            active_alternative,
            service_preserved,
            failed_closed,
            continuity_elapsed_ms,
            within_rto,
            learning_class_id: class_id,
            learning_still_pending,
            in_flight_resolutions: resolutions,
        })
    }

    /// Zero-grandfathering audit across ALL deployed capabilities (Section 6).
    pub fn audit_running_services(
        &self,
        ctrl: &DofV2Controller,
        now_ms: u64,
    ) -> Vec<ServiceAuditFinding> {
        let mut findings = Vec::new();
        for (cap_id, cap) in &ctrl.capabilities {
            let mut violations = Vec::new();
            if !ctrl.is_capability_certified_live(cap_id, now_ms) {
                violations.push("NOT_INDEPENDENTLY_CERTIFIED_LIVE".to_string());
            }
            if cap.failure_modes.is_empty() {
                violations.push("MISSING_FAILURE_MODE_MAP".to_string());
            }
            match self.contracts.get(cap_id) {
                None => violations.push("NO_SURVIVABILITY_CONTRACT_NO_GRANDFATHERING".to_string()),
                Some(c) => {
                    if let Err(e) = c.validate_static() {
                        violations.push(e.code);
                    }
                    let has_live_alt = c.certified_alternatives.iter().any(|alt| {
                        alt != cap_id && ctrl.is_capability_certified_live(alt, now_ms)
                    });
                    if !has_live_alt && !c.certified_alternatives.is_empty() {
                        violations.push("ALL_DECLARED_ALTERNATIVES_UNCERTIFIED_OR_DOWN".to_string());
                    }
                }
            }
            findings.push(ServiceAuditFinding {
                capability_id: cap_id.clone(),
                compliant: violations.is_empty(),
                violations,
            });
        }
        findings
    }
}
