//! CHRONOS Extreme Temporal Obligation Matrix: 102 contracts across 18 functional domains.
//!
//! Spans 12 temporal horizon tiers from 1 millisecond to 1,000 years:
//! 43 recurring contracts + 59 event-triggered contracts = 102 total.

use crate::settlement::CertificationSurface;
use crate::time::{NS_PER_DAY, NS_PER_HOUR, NS_PER_MIN, NS_PER_MS, NS_PER_SEC, NS_PER_YEAR};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum HorizonTier {
    Ms1,
    Ms10,
    Ms100,
    Sec1,
    Sec30,
    Min10,
    Hours24,
    Days30,
    Year1,
    Years10,
    Years100,
    Years1000,
}

impl HorizonTier {
    pub fn bound_ns(self) -> u128 {
        match self {
            Self::Ms1 => NS_PER_MS,
            Self::Ms10 => 10 * NS_PER_MS,
            Self::Ms100 => 100 * NS_PER_MS,
            Self::Sec1 => NS_PER_SEC,
            Self::Sec30 => 30 * NS_PER_SEC,
            Self::Min10 => 10 * NS_PER_MIN,
            Self::Hours24 => 24 * NS_PER_HOUR,
            Self::Days30 => 30 * NS_PER_DAY,
            Self::Year1 => NS_PER_YEAR,
            Self::Years10 => 10 * NS_PER_YEAR,
            Self::Years100 => 100 * NS_PER_YEAR,
            Self::Years1000 => 1_000 * NS_PER_YEAR,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ObligationCadence {
    Recurring { interval_ns: u128 },
    EventTriggered { max_response_ns: u128 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TemporalObligation {
    pub id: String,
    pub domain: String,
    pub title: String,
    pub cadence: ObligationCadence,
    pub horizon: HorizonTier,
    pub tolerance_ns: u128,
    pub recovery_trajectory: String,
    pub verification_plane: String,
    pub fault_domain: String,
    pub surface: CertificationSurface,
}

impl TemporalObligation {
    pub fn is_recurring(&self) -> bool {
        matches!(self.cadence, ObligationCadence::Recurring { .. })
    }

    pub fn recurring_interval_ns(&self) -> Option<u128> {
        match self.cadence {
            ObligationCadence::Recurring { interval_ns } => Some(interval_ns),
            ObligationCadence::EventTriggered { .. } => None,
        }
    }
}

struct DomainSpec {
    code: &'static str,
    domain: &'static str,
    surface: CertificationSurface,
    fault_domain: &'static str,
    verification_plane: &'static str,
    /// `(title_suffix, is_recurring, horizon_tier, interval_override_ns)`
    entries: &'static [(&'static str, bool, HorizonTier)],
}

const DOMAIN_SPECS: &[DomainSpec] = &[
    DomainSpec {
        code: "IDAUTH",
        domain: "01-identity-effect-authorization",
        surface: CertificationSurface::McpApiDoors,
        fault_domain: "cloudflare-edge-auth",
        verification_plane: "quad-spiffe-ed25519",
        entries: &[
            ("effect-boundary-capability-check", false, HorizonTier::Ms1),
            ("quad-identity-token-verify", false, HorizonTier::Ms1),
            ("zero-trust-secret-scope-fence", false, HorizonTier::Ms1),
            ("passkey-challenge-nonce-bind", false, HorizonTier::Ms10),
            ("auth-key-rotation-heartbeat", true, HorizonTier::Hours24),
            ("auth-revocation-crl-sync", true, HorizonTier::Min10),
        ],
    },
    DomainSpec {
        code: "DELEG",
        domain: "02-delegation-fencing-leases",
        surface: CertificationSurface::LegionCloudWorkers,
        fault_domain: "durable-object-lease",
        verification_plane: "dof-lease-fencing",
        entries: &[
            ("single-strike-lease-revoke", false, HorizonTier::Ms10),
            ("fencing-token-monotonic-check", false, HorizonTier::Ms10),
            ("delegated-scope-attenuation", false, HorizonTier::Ms10),
            ("in-flight-custody-handoff", false, HorizonTier::Ms100),
            ("stale-lease-reaper-sweep", true, HorizonTier::Sec30),
            ("lease-expiry-audit-reconcile", true, HorizonTier::Min10),
        ],
    },
    DomainSpec {
        code: "POLICY",
        domain: "03-policy-propagation-verification",
        surface: CertificationSurface::McpApiDoors,
        fault_domain: "cloudflare-edge-policy",
        verification_plane: "deterministic-gate-ci",
        entries: &[
            ("policy-revision-broadcast", false, HorizonTier::Ms100),
            ("constitutional-law-violation-halt", false, HorizonTier::Ms100),
            ("signed-event-receipt-verify", false, HorizonTier::Ms100),
            ("telegram-one-tap-gate-enforce", false, HorizonTier::Ms100),
            ("policy-hash-drift-check", true, HorizonTier::Min10),
            ("branch-ruleset-drift-audit", true, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "MEMSYNC",
        domain: "04-memory-sync-failure-detection",
        surface: CertificationSurface::MemoryMutations,
        fault_domain: "live-state-spine-do",
        verification_plane: "aevum-hash-chain",
        entries: &[
            ("memory-mutation-receipt-append", false, HorizonTier::Sec1),
            ("knowledge-graph-fact-sync", false, HorizonTier::Sec1),
            ("blind-observer-fail-closed", false, HorizonTier::Sec1),
            ("live-state-spine-heartbeat", true, HorizonTier::Sec30),
            ("memory-replica-checksum-audit", true, HorizonTier::Min10),
            ("memory-compaction-integrity-proof", false, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "RECOVER",
        domain: "05-worker-takeover-service-recovery",
        surface: CertificationSurface::AutonomousRecovery,
        fault_domain: "multi-region-failover",
        verification_plane: "survivability-probe",
        entries: &[
            ("failed-worker-obligation-takeover", false, HorizonTier::Sec30),
            ("model-provider-route-failover", false, HorizonTier::Sec30),
            ("public-site-origin-failover", false, HorizonTier::Sec30),
            ("stateless-api-instance-eject", false, HorizonTier::Sec1),
            ("recovery-readiness-canary", true, HorizonTier::Min10),
            ("failover-domain-independence-check", true, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "CONT",
        domain: "06-continuity-substantive-progress",
        surface: CertificationSurface::CliDesktopHarnesses,
        fault_domain: "continuity-kernel",
        verification_plane: "checkpoint-ledger",
        entries: &[
            ("no-progress-600s-watchdog-trigger", false, HorizonTier::Min10),
            ("checkpoint-custody-seal", false, HorizonTier::Sec30),
            ("stalled-session-reassignment", false, HorizonTier::Min10),
            ("continuity-kernel-liveness-tick", true, HorizonTier::Min10),
            ("orphan-work-audit-sweep", true, HorizonTier::Hours24),
            ("mission-ledger-replay-verify", false, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "VERIFY",
        domain: "07-independent-verification-firewall",
        surface: CertificationSurface::IndependentEvaluators,
        fault_domain: "independent-verifier-plane",
        verification_plane: "epistemic-firewall",
        entries: &[
            ("pre-merge-independent-verifier", false, HorizonTier::Min10),
            ("epistemic-firewall-trajectory-grade", false, HorizonTier::Min10),
            ("self-certification-attempt-block", false, HorizonTier::Ms10),
            ("deterministic-falsifier-execution", false, HorizonTier::Min10),
            ("verifier-meta-evaluation-audit", true, HorizonTier::Hours24),
            ("firewall-rule-coverage-sweep", true, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "QUADEVAL",
        domain: "08-quad-continuous-assurance",
        surface: CertificationSurface::IndependentEvaluators,
        fault_domain: "quad-eval-plane",
        verification_plane: "inspect-ai-otel-trace",
        entries: &[
            ("pre-execution-quad-admission", false, HorizonTier::Ms100),
            ("mid-flight-trajectory-grade", false, HorizonTier::Sec30),
            ("post-execution-outcome-certify", false, HorizonTier::Min10),
            ("otel-genai-trace-export", false, HorizonTier::Sec1),
            ("continuous-eval-freshness-sweep", true, HorizonTier::Min10),
            ("surface-certification-projection", true, HorizonTier::Min10),
        ],
    },
    DomainSpec {
        code: "WORKFORCE",
        domain: "09-workforce-recertification-twins",
        surface: CertificationSurface::CliDesktopHarnesses,
        fault_domain: "agent-fleet-runtime",
        verification_plane: "helm-behavioural-twins",
        entries: &[
            ("post-ejection-recertification-gate", false, HorizonTier::Min10),
            ("model-route-swap-regrade", false, HorizonTier::Min10),
            ("harness-upgrade-compat-proof", false, HorizonTier::Min10),
            ("daily-workforce-recertification", true, HorizonTier::Hours24),
            ("behavioural-twin-counterfactual-run", true, HorizonTier::Hours24),
            ("fleet-distillation-sync", false, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "FINANCE",
        domain: "10-financial-cost-live-yield",
        surface: CertificationSurface::ChronosObligations,
        fault_domain: "optimus-cost-plane",
        verification_plane: "optimus-metric-registry",
        entries: &[
            ("quota-exhaustion-forecast-reroute", false, HorizonTier::Sec30),
            ("runaway-spend-circuit-breaker", false, HorizonTier::Sec1),
            ("budget-ceiling-enforcement", false, HorizonTier::Ms100),
            ("daily-financial-reconciliation", true, HorizonTier::Hours24),
            ("live-yield-optimus-snapshot", true, HorizonTier::Min10),
            ("vendor-unit-economics-audit", true, HorizonTier::Days30),
        ],
    },
    DomainSpec {
        code: "DELIVERY",
        domain: "11-delivery-release-truth-witness",
        surface: CertificationSurface::ProductionDeployments,
        fault_domain: "lightspeed-promoter",
        verification_plane: "production-effect-witness",
        entries: &[
            ("lightspeed-candidate-admission", false, HorizonTier::Sec30),
            ("production-effect-http-witness", false, HorizonTier::Min10),
            ("deployment-rollback-on-probe-fail", false, HorizonTier::Sec30),
            ("merge-to-prod-sla-audit", true, HorizonTier::Min10),
            ("public-sites-content-truth-watch", true, HorizonTier::Min10),
            ("release-provenance-cosign-audit", false, HorizonTier::Hours24),
        ],
    },
    DomainSpec {
        code: "SECURITY",
        domain: "12-security-secrets-aevum",
        surface: CertificationSurface::McpApiDoors,
        fault_domain: "aevum-secret-vault",
        verification_plane: "multi-plane-attest",
        entries: &[
            ("aevum-receipt-authenticity-check", false, HorizonTier::Ms100),
            ("secret-leak-prepush-block", false, HorizonTier::Sec1),
            ("atomic-batch-grant-auto-revoke", false, HorizonTier::Ms100),
            ("sops-age-vault-integrity-audit", true, HorizonTier::Hours24),
            ("tls-cert-expiry-watch", true, HorizonTier::Hours24),
            ("supply-chain-trivy-cve-sweep", true, HorizonTier::Days30),
        ],
    },
    DomainSpec {
        code: "BROWSER",
        domain: "13-browser-and-synapse-surfaces",
        surface: CertificationSurface::BrowserAgents,
        fault_domain: "browser-sandbox-plane",
        verification_plane: "playwright-trace-proof",
        entries: &[
            ("browser-action-isolation-fence", false, HorizonTier::Ms100),
            ("synapse-peer-message-attest", false, HorizonTier::Ms100),
            ("ui-proof-dom-and-a11y-verify", false, HorizonTier::Min10),
            ("founder-surface-live-probe", true, HorizonTier::Min10),
            ("synapse-bus-liveness-heartbeat", true, HorizonTier::Min10),
        ],
    },
    DomainSpec {
        code: "DRSURV",
        domain: "14-disaster-recovery-survivability",
        surface: CertificationSurface::AutonomousRecovery,
        fault_domain: "cross-cloud-dr",
        verification_plane: "chaos-ejection-drill",
        entries: &[
            ("single-region-blackout-failover", false, HorizonTier::Sec30),
            ("backup-restore-byte-truth-verify", false, HorizonTier::Min10),
            ("monthly-dr-survivability-drill", true, HorizonTier::Days30),
            ("off-laptop-sovereignty-drill", true, HorizonTier::Days30),
            ("economic-viability-stress-review", true, HorizonTier::Days30),
        ],
    },
    DomainSpec {
        code: "TRUST",
        domain: "15-trust-renewal-constitutional-dof",
        surface: CertificationSurface::ChronosObligations,
        fault_domain: "constitutional-root-ca",
        verification_plane: "dof-v2-constitutional-audit",
        entries: &[
            ("dof-controller-self-audit-trigger", false, HorizonTier::Sec30),
            ("emergency-constitutional-freeze", false, HorizonTier::Ms100),
            ("annual-trust-root-renewal", true, HorizonTier::Year1),
            ("annual-constitutional-dof-review", true, HorizonTier::Year1),
            ("annual-cryptographic-agility-audit", true, HorizonTier::Year1),
        ],
    },
    DomainSpec {
        code: "TECHMIG",
        domain: "16-technology-migration-continuity",
        surface: CertificationSurface::ChronosObligations,
        fault_domain: "decadal-substrate-archive",
        verification_plane: "cleanroom-rebuild-proof",
        entries: &[
            ("runtime-deprecation-migration-trigger", false, HorizonTier::Days30),
            ("vendor-exit-portability-trigger", false, HorizonTier::Days30),
            ("decadal-substrate-migration-drill", true, HorizonTier::Years10),
            ("decadal-institutional-continuity-audit", true, HorizonTier::Years10),
            ("decadal-post-quantum-key-rekey", true, HorizonTier::Years10),
        ],
    },
    DomainSpec {
        code: "SUCCESS",
        domain: "17-succession-provenance-preservation",
        surface: CertificationSurface::MemoryMutations,
        fault_domain: "centennial-provenance-vault",
        verification_plane: "merkle-provenance-verify",
        entries: &[
            ("governance-succession-activation", false, HorizonTier::Hours24),
            ("provenance-tamper-quarantine", false, HorizonTier::Sec1),
            ("centennial-succession-rehearsal", true, HorizonTier::Years100),
            ("centennial-provenance-rehash", true, HorizonTier::Years100),
            ("centennial-media-refresh-verify", true, HorizonTier::Years100),
        ],
    },
    DomainSpec {
        code: "MILLEN",
        domain: "18-foundational-knowledge-semantics",
        surface: CertificationSurface::MemoryMutations,
        fault_domain: "millennial-semantic-archive",
        verification_plane: "canonical-ontology-proof",
        entries: &[
            ("semantic-drift-correction-trigger", false, HorizonTier::Year1),
            ("archive-bitrot-scrub-repair", false, HorizonTier::Days30),
            ("millennial-foundational-knowledge-seal", true, HorizonTier::Years1000),
            ("millennial-semantic-decoding-proof", true, HorizonTier::Years1000),
            ("millennial-epoch-clock-calibration", true, HorizonTier::Years1000),
        ],
    },
];

/// Build the canonical 102-contract Chronos obligation matrix across 18 domains.
pub fn canonical_obligation_matrix() -> Vec<TemporalObligation> {
    let mut out = Vec::with_capacity(102);
    for spec in DOMAIN_SPECS {
        for (idx, (suffix, is_recurring, tier)) in spec.entries.iter().enumerate() {
            let bound = tier.bound_ns();
            let cadence = if *is_recurring {
                ObligationCadence::Recurring { interval_ns: bound }
            } else {
                ObligationCadence::EventTriggered {
                    max_response_ns: bound,
                }
            };
            out.push(TemporalObligation {
                id: format!("CHR-{}-{:02}", spec.code, idx + 1),
                domain: spec.domain.to_string(),
                title: (*suffix).to_string(),
                cadence,
                horizon: *tier,
                tolerance_ns: bound,
                recovery_trajectory: format!(
                    "eject-component -> failover({}) -> recertify({})",
                    spec.fault_domain, spec.verification_plane
                ),
                verification_plane: spec.verification_plane.to_string(),
                fault_domain: spec.fault_domain.to_string(),
                surface: spec.surface,
            });
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatrixAuditSummary {
    pub total_contracts: usize,
    pub domain_count: usize,
    pub recurring_count: usize,
    pub event_triggered_count: usize,
    pub horizon_tiers_covered: usize,
    pub valid: bool,
    pub errors: Vec<String>,
}

/// Deterministic structural audit of a Chronos obligation matrix.
pub fn audit_matrix(contracts: &[TemporalObligation]) -> MatrixAuditSummary {
    let mut errors = Vec::new();
    let mut ids = HashSet::new();
    let mut domains = BTreeSet::new();
    let mut tiers = BTreeSet::new();
    let mut recurring_count = 0usize;
    let mut event_triggered_count = 0usize;

    for c in contracts {
        if !ids.insert(c.id.as_str()) {
            errors.push(format!("duplicate obligation id: {}", c.id));
        }
        domains.insert(c.domain.as_str());
        tiers.insert(c.horizon);
        if c.is_recurring() {
            recurring_count += 1;
        } else {
            event_triggered_count += 1;
        }
        if c.tolerance_ns < NS_PER_MS {
            errors.push(format!("obligation {} tolerance below 1ms", c.id));
        }
        if c.recovery_trajectory.trim().is_empty() {
            errors.push(format!("obligation {} missing recovery_trajectory", c.id));
        }
    }

    MatrixAuditSummary {
        total_contracts: contracts.len(),
        domain_count: domains.len(),
        recurring_count,
        event_triggered_count,
        horizon_tiers_covered: tiers.len(),
        valid: errors.is_empty(),
        errors,
    }
}
