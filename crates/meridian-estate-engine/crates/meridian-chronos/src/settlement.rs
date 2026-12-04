//! 7-condition QUAD-bound settlement predicate and Live Proof Observatory.
//!
//! Enforces:
//! - Exhaustive 7-condition fail-closed settlement (only `0b1111111` accepted across 128 states).
//! - Model-based evaluators NEVER override failed deterministic invariants.
//! - Rejection of self-certification (`verifier_id == subject_id`), stale/revoked authority,
//!   and duplicate logical settlement.
//! - Universal QUAD-bound admission certificates across all 10 Founder Surface certification domains.

use crate::time::ChronosTime;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

/// The 10 Founder Surface certification domains exposed by OPTIMUS / QUAD Live Proof Observatory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum CertificationSurface {
    BrowserAgents,
    CliDesktopHarnesses,
    LegionCloudWorkers,
    McpApiDoors,
    SynapsePeerComms,
    MemoryMutations,
    ChronosObligations,
    ProductionDeployments,
    AutonomousRecovery,
    IndependentEvaluators,
}

impl CertificationSurface {
    pub const ALL: [CertificationSurface; 10] = [
        Self::BrowserAgents,
        Self::CliDesktopHarnesses,
        Self::LegionCloudWorkers,
        Self::McpApiDoors,
        Self::SynapsePeerComms,
        Self::MemoryMutations,
        Self::ChronosObligations,
        Self::ProductionDeployments,
        Self::AutonomousRecovery,
        Self::IndependentEvaluators,
    ];
}

/// Seven necessary and jointly sufficient Boolean invariants for settling an obligation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettlementConditions {
    pub quad_identity_bound: bool,
    pub independent_verifier_distinct: bool,
    pub authority_fresh_and_unrevoked: bool,
    pub deterministic_invariants_passed: bool,
    pub evidence_receipt_authentic: bool,
    pub within_temporal_bound: bool,
    pub logical_settlement_unique: bool,
}

impl SettlementConditions {
    pub fn from_bitmask(mask: u8) -> Self {
        Self {
            quad_identity_bound: (mask & (1 << 0)) != 0,
            independent_verifier_distinct: (mask & (1 << 1)) != 0,
            authority_fresh_and_unrevoked: (mask & (1 << 2)) != 0,
            deterministic_invariants_passed: (mask & (1 << 3)) != 0,
            evidence_receipt_authentic: (mask & (1 << 4)) != 0,
            within_temporal_bound: (mask & (1 << 5)) != 0,
            logical_settlement_unique: (mask & (1 << 6)) != 0,
        }
    }

    pub fn is_accepted(&self) -> bool {
        self.quad_identity_bound
            && self.independent_verifier_distinct
            && self.authority_fresh_and_unrevoked
            && self.deterministic_invariants_passed
            && self.evidence_receipt_authentic
            && self.within_temporal_bound
            && self.logical_settlement_unique
    }

    pub fn failing_reasons(&self) -> Vec<&'static str> {
        let mut out = Vec::new();
        if !self.quad_identity_bound {
            out.push("QUAD_IDENTITY_UNBOUND");
        }
        if !self.independent_verifier_distinct {
            out.push("SELF_CERTIFICATION_REFUSED");
        }
        if !self.authority_fresh_and_unrevoked {
            out.push("AUTHORITY_STALE_OR_REVOKED");
        }
        if !self.deterministic_invariants_passed {
            out.push("DETERMINISTIC_INVARIANT_FAILED");
        }
        if !self.evidence_receipt_authentic {
            out.push("EVIDENCE_RECEIPT_INVALID");
        }
        if !self.within_temporal_bound {
            out.push("DEADLINE_EXCEEDED");
        }
        if !self.logical_settlement_unique {
            out.push("DUPLICATE_LOGICAL_SETTLEMENT");
        }
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SettlementClaim {
    pub logical_id: String,
    pub obligation_id: String,
    pub subject_quad_id: String,
    pub verifier_quad_id: String,
    pub authority_revoked: bool,
    pub authority_expires_at: ChronosTime,
    pub deterministic_invariants_passed: bool,
    /// Optional model-based evaluator score. Cannot override failed deterministic invariants.
    pub model_evaluator_approved: bool,
    pub evidence_sha256: String,
    pub settled_at: ChronosTime,
    pub deadline: ChronosTime,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettlementVerdict {
    pub accepted: bool,
    pub conditions: SettlementConditions,
    pub reasons: Vec<String>,
    pub receipt_hash: Option<String>,
}

/// Fail-closed stateful ledger that prevents duplicate logical settlement, self-certification,
/// stale/revoked authority, and model overrides of deterministic failures.
#[derive(Debug, Default)]
pub struct SettlementLedger {
    settled_logical_ids: HashSet<String>,
    accepted_count: u64,
    rejected_count: u64,
}

impl SettlementLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn settle(&mut self, claim: &SettlementClaim) -> SettlementVerdict {
        let quad_identity_bound =
            !claim.subject_quad_id.trim().is_empty() && !claim.verifier_quad_id.trim().is_empty();
        let independent_verifier_distinct =
            quad_identity_bound && claim.subject_quad_id.trim() != claim.verifier_quad_id.trim();
        let authority_fresh_and_unrevoked =
            !claim.authority_revoked && claim.settled_at < claim.authority_expires_at;
        // Constitutional law: model-based evaluators NEVER override failed deterministic invariants.
        let deterministic_invariants_passed = claim.deterministic_invariants_passed;
        let evidence_receipt_authentic = is_valid_sha256_hex(&claim.evidence_sha256);
        let within_temporal_bound = claim.settled_at <= claim.deadline;
        let logical_settlement_unique =
            !claim.logical_id.trim().is_empty() && !self.settled_logical_ids.contains(&claim.logical_id);

        let conditions = SettlementConditions {
            quad_identity_bound,
            independent_verifier_distinct,
            authority_fresh_and_unrevoked,
            deterministic_invariants_passed,
            evidence_receipt_authentic,
            within_temporal_bound,
            logical_settlement_unique,
        };

        if conditions.is_accepted() {
            self.settled_logical_ids.insert(claim.logical_id.clone());
            self.accepted_count += 1;
            let mut h = Sha256::new();
            h.update(claim.logical_id.as_bytes());
            h.update(b"|");
            h.update(claim.obligation_id.as_bytes());
            h.update(b"|");
            h.update(claim.subject_quad_id.as_bytes());
            h.update(b"|");
            h.update(claim.verifier_quad_id.as_bytes());
            h.update(b"|");
            h.update(claim.evidence_sha256.as_bytes());
            let receipt = hex::encode(h.finalize());
            SettlementVerdict {
                accepted: true,
                conditions,
                reasons: Vec::new(),
                receipt_hash: Some(receipt),
            }
        } else {
            self.rejected_count += 1;
            SettlementVerdict {
                accepted: false,
                conditions,
                reasons: conditions
                    .failing_reasons()
                    .into_iter()
                    .map(String::from)
                    .collect(),
                receipt_hash: None,
            }
        }
    }

    pub fn accepted_count(&self) -> u64 {
        self.accepted_count
    }

    pub fn rejected_count(&self) -> u64 {
        self.rejected_count
    }
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Independent QUAD-bound admission certificate required before any agent or surface
/// may exercise production freedom.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuadAdmissionCertificate {
    pub surface: CertificationSurface,
    pub subject_quad_id: String,
    pub capability: String,
    pub model: String,
    pub harness: String,
    pub policy_revision: String,
    pub verifier_quad_id: String,
    pub evidence_sha256: String,
    pub latency_ms: u64,
    pub deterministic_passed: bool,
    pub issued_at: ChronosTime,
    pub expires_at: ChronosTime,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SurfaceStatus {
    Certified,
    Uncertified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SurfaceObservatoryRow {
    pub surface: CertificationSurface,
    pub status: SurfaceStatus,
    pub certified_count: usize,
    pub latest_revision: Option<String>,
    pub latest_verifier: Option<String>,
    pub freshest_latency_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObservatorySnapshot {
    pub certified_agents: usize,
    pub live_evaluations: usize,
    pub proof_coverage_pct: f64,
    pub surfaces: Vec<SurfaceObservatoryRow>,
}

/// Universal QUAD-bound Live Proof Observatory covering all 10 Founder Surface certification domains.
#[derive(Debug, Default)]
pub struct LiveProofObservatory {
    certificates: Vec<QuadAdmissionCertificate>,
}

impl LiveProofObservatory {
    pub fn new() -> Self {
        Self::default()
    }

    /// Admit a certificate only if it passes independent verification, SHA-256 evidence,
    /// deterministic invariants, non-empty QUAD/model/harness/revision bindings, and valid TTL.
    pub fn record_certificate(&mut self, cert: QuadAdmissionCertificate) -> Result<(), &'static str> {
        if cert.subject_quad_id.trim().is_empty() || cert.verifier_quad_id.trim().is_empty() {
            return Err("QUAD_IDENTITY_MISSING");
        }
        if cert.subject_quad_id.trim() == cert.verifier_quad_id.trim() {
            return Err("SELF_CERTIFICATION_REFUSED");
        }
        if cert.capability.trim().is_empty()
            || cert.model.trim().is_empty()
            || cert.harness.trim().is_empty()
            || cert.policy_revision.trim().is_empty()
        {
            return Err("ADMISSION_BINDING_INCOMPLETE");
        }
        if !cert.deterministic_passed {
            return Err("DETERMINISTIC_INVARIANT_FAILED");
        }
        if !is_valid_sha256_hex(&cert.evidence_sha256) {
            return Err("EVIDENCE_SHA256_INVALID");
        }
        if cert.expires_at <= cert.issued_at {
            return Err("CERTIFICATE_TTL_INVALID");
        }
        self.certificates.push(cert);
        Ok(())
    }

    /// Universal admission predicate: requires a non-expired independent certificate matching
    /// exact `(quad_identity, capability, model, harness, policy_revision)`.
    pub fn is_admitted(
        &self,
        subject_quad_id: &str,
        capability: &str,
        model: &str,
        harness: &str,
        policy_revision: &str,
        now: ChronosTime,
    ) -> bool {
        self.certificates.iter().any(|c| {
            c.subject_quad_id == subject_quad_id
                && c.capability == capability
                && c.model == model
                && c.harness == harness
                && c.policy_revision == policy_revision
                && c.deterministic_passed
                && now >= c.issued_at
                && now < c.expires_at
        })
    }

    /// Project the live Founder Surface snapshot across all 10 surfaces at timestamp `now`.
    /// Unknown, stale, or missing assurance always projects as `Uncertified`.
    pub fn snapshot(&self, now: ChronosTime, required_policy_revision: &str) -> ObservatorySnapshot {
        let mut by_surface: BTreeMap<CertificationSurface, Vec<&QuadAdmissionCertificate>> =
            BTreeMap::new();
        for s in CertificationSurface::ALL {
            by_surface.insert(s, Vec::new());
        }

        let mut certified_agent_ids = HashSet::new();
        let mut live_evaluations = 0usize;

        for cert in &self.certificates {
            if cert.deterministic_passed
                && cert.policy_revision == required_policy_revision
                && now >= cert.issued_at
                && now < cert.expires_at
            {
                live_evaluations += 1;
                certified_agent_ids.insert(cert.subject_quad_id.clone());
                if let Some(list) = by_surface.get_mut(&cert.surface) {
                    list.push(cert);
                }
            }
        }

        let mut certified_surfaces = 0usize;
        let mut rows = Vec::with_capacity(CertificationSurface::ALL.len());
        for s in CertificationSurface::ALL {
            let list = by_surface.get(&s).map(Vec::as_slice).unwrap_or(&[]);
            let status = if list.is_empty() {
                SurfaceStatus::Uncertified
            } else {
                certified_surfaces += 1;
                SurfaceStatus::Certified
            };
            let latest = list.iter().max_by_key(|c| c.issued_at);
            rows.push(SurfaceObservatoryRow {
                surface: s,
                status,
                certified_count: list.len(),
                latest_revision: latest.map(|c| c.policy_revision.clone()),
                latest_verifier: latest.map(|c| c.verifier_quad_id.clone()),
                freshest_latency_ms: latest.map(|c| c.latency_ms),
            });
        }

        let proof_coverage_pct =
            (certified_surfaces as f64 / CertificationSurface::ALL.len() as f64) * 100.0;

        ObservatorySnapshot {
            certified_agents: certified_agent_ids.len(),
            live_evaluations,
            proof_coverage_pct,
            surfaces: rows,
        }
    }
}
