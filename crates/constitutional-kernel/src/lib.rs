#![forbid(unsafe_code)]
#![deny(warnings)]

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdmissionError {
    EmptyOutcomeOrIntentDigest,
    MissingAuthorizedActionOrBudget,
    MissingDeterministicTransition,
    SelfCertificationForbidden,
    PassiveFlowYieldForbidden,
    StaleFencedEpoch,
    InvalidCryptographicReceipt,
    ZeroOperationalYield,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum YieldKind {
    FlowArtifactOnly,
    VerifiedOperationalEffect,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutcomeSpec {
    pub programme_id: String,
    pub intent_sha256: String,
    pub state_invariant: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedAction {
    pub executor_principal: String,
    pub capability_scope: String,
    pub budget_ceiling_units: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeterministicTransition {
    pub dispatch_queue: String,
    pub lease_id: String,
    pub fenced_epoch: u64,
    pub lease_ttl_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndependentVerifier {
    pub verifier_principal: String,
    pub required_key_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YieldPredicate {
    pub kind: YieldKind,
    pub min_delta_units: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmittedInstruction {
    outcome: OutcomeSpec,
    action: AuthorizedAction,
    transition: DeterministicTransition,
    verifier: IndependentVerifier,
    yield_pred: YieldPredicate,
}

impl AdmittedInstruction {
    pub fn admit(
        outcome: OutcomeSpec,
        action: AuthorizedAction,
        transition: DeterministicTransition,
        verifier: IndependentVerifier,
        yield_pred: YieldPredicate,
    ) -> Result<Self, AdmissionError> {
        if outcome.programme_id.is_empty()
            || outcome.intent_sha256.len() != 64
            || outcome.state_invariant.is_empty()
        {
            return Err(AdmissionError::EmptyOutcomeOrIntentDigest);
        }
        if action.executor_principal.is_empty()
            || action.capability_scope.is_empty()
            || action.budget_ceiling_units == 0
        {
            return Err(AdmissionError::MissingAuthorizedActionOrBudget);
        }
        if transition.dispatch_queue.is_empty()
            || transition.lease_id.is_empty()
            || transition.fenced_epoch == 0
            || transition.lease_ttl_ms == 0
        {
            return Err(AdmissionError::MissingDeterministicTransition);
        }
        if verifier.verifier_principal.is_empty()
            || verifier.required_key_id.is_empty()
            || verifier.verifier_principal == action.executor_principal
        {
            return Err(AdmissionError::SelfCertificationForbidden);
        }
        if yield_pred.kind == YieldKind::FlowArtifactOnly || yield_pred.min_delta_units == 0 {
            return Err(AdmissionError::PassiveFlowYieldForbidden);
        }
        Ok(Self {
            outcome,
            action,
            transition,
            verifier,
            yield_pred,
        })
    }

    pub fn outcome(&self) -> &OutcomeSpec {
        &self.outcome
    }

    pub fn transition(&self) -> &DeterministicTransition {
        &self.transition
    }

    pub fn verify_fulfilment(
        &self,
        submitted_epoch: u64,
        actual_verifier: &str,
        signature_valid: bool,
        observed_kind: YieldKind,
        observed_delta: u64,
    ) -> Result<&'static str, AdmissionError> {
        if submitted_epoch != self.transition.fenced_epoch {
            return Err(AdmissionError::StaleFencedEpoch);
        }
        if actual_verifier != self.verifier.verifier_principal
            || actual_verifier == self.action.executor_principal
        {
            return Err(AdmissionError::SelfCertificationForbidden);
        }
        if !signature_valid {
            return Err(AdmissionError::InvalidCryptographicReceipt);
        }
        if observed_kind == YieldKind::FlowArtifactOnly
            || observed_delta < self.yield_pred.min_delta_units
        {
            return Err(AdmissionError::ZeroOperationalYield);
        }
        Ok("FULFILLED_YIELD_VERIFIED")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconciliationVerdict {
    pub certified_complete: bool,
    pub missing_count: usize,
    pub unexpected_count: usize,
}

pub fn reconcile_inventory(expected: &[&str], custody: &[&str]) -> ReconciliationVerdict {
    if expected.is_empty() {
        return ReconciliationVerdict {
            certified_complete: false,
            missing_count: 0,
            unexpected_count: custody.len(),
        };
    }
    let missing_count = expected.iter().filter(|e| !custody.contains(e)).count();
    let unexpected_count = custody.iter().filter(|c| !expected.contains(c)).count();
    ReconciliationVerdict {
        certified_complete: missing_count == 0 && unexpected_count == 0,
        missing_count,
        unexpected_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_parts() -> (
        OutcomeSpec,
        AuthorizedAction,
        DeterministicTransition,
        IndependentVerifier,
        YieldPredicate,
    ) {
        (
            OutcomeSpec {
                programme_id: "#8818".into(),
                intent_sha256: "a".repeat(64),
                state_invariant: "science_experiment_executed".into(),
            },
            AuthorizedAction {
                executor_principal: "legion:worker-science".into(),
                capability_scope: "mitp:science:execute".into(),
                budget_ceiling_units: 500,
            },
            DeterministicTransition {
                dispatch_queue: "fleet-exchange-do".into(),
                lease_id: "lease-8818-1".into(),
                fenced_epoch: 1,
                lease_ttl_ms: 60_000,
            },
            IndependentVerifier {
                verifier_principal: "optimus:certifier".into(),
                required_key_id: "oidc-gha-key-1".into(),
            },
            YieldPredicate {
                kind: YieldKind::VerifiedOperationalEffect,
                min_delta_units: 1,
            },
        )
    }

    #[test]
    fn rejects_passive_or_self_certified_construction() {
        let (o, a, t, mut v, mut y) = valid_parts();
        v.verifier_principal = a.executor_principal.clone();
        assert_eq!(
            AdmittedInstruction::admit(o.clone(), a.clone(), t.clone(), v, y.clone()),
            Err(AdmissionError::SelfCertificationForbidden)
        );
        let (_, _, _, v_ok, _) = valid_parts();
        y.kind = YieldKind::FlowArtifactOnly;
        assert_eq!(
            AdmittedInstruction::admit(o, a, t, v_ok, y),
            Err(AdmissionError::PassiveFlowYieldForbidden)
        );
    }

    #[test]
    fn enforces_epoch_fencing_and_real_yield_on_fulfilment() {
        let (o, a, t, v, y) = valid_parts();
        let inst = AdmittedInstruction::admit(o, a, t, v, y).unwrap();
        assert_eq!(inst.outcome().programme_id, "#8818");
        assert_eq!(inst.transition().fenced_epoch, 1);
        assert_eq!(
            inst.verify_fulfilment(
                99,
                "optimus:certifier",
                true,
                YieldKind::VerifiedOperationalEffect,
                1
            ),
            Err(AdmissionError::StaleFencedEpoch)
        );
        assert_eq!(
            inst.verify_fulfilment(1, "optimus:certifier", true, YieldKind::FlowArtifactOnly, 1),
            Err(AdmissionError::ZeroOperationalYield)
        );
        assert_eq!(
            inst.verify_fulfilment(
                1,
                "optimus:certifier",
                true,
                YieldKind::VerifiedOperationalEffect,
                2
            ),
            Ok("FULFILLED_YIELD_VERIFIED")
        );
    }

    #[test]
    fn catches_41_of_42_completeness_gap() {
        let exp: Vec<String> = (0..42).map(|i| format!("asset-{i}")).collect();
        let exp_refs: Vec<&str> = exp.iter().map(String::as_str).collect();
        let cust_refs: Vec<&str> = exp_refs[..41].to_vec();
        let res = reconcile_inventory(&exp_refs, &cust_refs);
        assert!(!res.certified_complete);
        assert_eq!(res.missing_count, 1);
    }
}
