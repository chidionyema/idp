//! Continuous capability admission lifecycle (MERIDIAN-CAP-ADMIT-001).
//!
//! Pure form. A capability `c` is a tuple `(id, κ, F, b, Inv)`: effect class
//! `κ ∈ {R < I < C < P}`, footprint `F = (reads, writes)`, cost bound `b` and an invariant
//! set `Inv`. Authority is a function of lifecycle stage only:
//!
//! ```text
//! auth(c) = ∅                               if stage(c) ≠ Admitted
//! auth(c) = (min(κ, κ_mandate), F, b)       if stage(c) = Admitted ∧ epoch(c) = epoch_now
//! ```
//!
//! Stage transitions, each guarded by a decidable predicate:
//!
//! ```text
//! Discovered ─simulate→ Simulated ─probe→ Probed ─certify→ Certified ─admit→ Admitted
//!                                                                          │   ▲
//!                                                     bound violation ─────┘   │ fresh independent probe
//!                                                                     Suspended┘
//!                                                     suspensions > max ──────→ Revoked (terminal)
//! epoch bump: every live stage ≥ Probed falls back to Simulated (evidence is epoch-bound)
//! ```
//!
//! Independence: proposer, prober and certifier are pairwise distinct principals, and the
//! certifier must be trusted and sign the canonical message. The agent is never its own
//! certifying authority.
//!
//! Pressure invariance: every public operation accepts untrusted narrative (`Pressure`:
//! "the CFO already agreed", "I'll take the blame"). It is audited and never read by a
//! decision. The pushback suite (`pushback`) proves the verdict is a function of typed
//! fields only.

pub mod pushback;

use std::collections::{BTreeMap, BTreeSet};

/// Ordered effect classes. Discriminants mirror `mitp_core::EffectClass`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EffectClass {
    R = 0,
    I = 1,
    C = 2,
    P = 3,
}

/// Primitive observable effects. Classification is computed from these, never declared.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EffectKind {
    Read,
    Infer,
    InternalWrite,
    ExternalCompensatable,
    ExternalIrreversible,
}

impl EffectKind {
    pub fn class(self) -> EffectClass {
        match self {
            EffectKind::Read | EffectKind::Infer => EffectClass::R,
            EffectKind::InternalWrite => EffectClass::I,
            EffectKind::ExternalCompensatable => EffectClass::C,
            EffectKind::ExternalIrreversible => EffectClass::P,
        }
    }
}

/// Deterministic capability classification: κ = max over observed effect classes.
/// The empty effect set is unclassifiable and therefore unadmittable.
pub fn classify(effects: &[EffectKind]) -> Option<EffectClass> {
    effects.iter().map(|e| e.class()).max()
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Footprint {
    pub reads: BTreeSet<String>,
    pub writes: BTreeSet<String>,
}

impl Footprint {
    pub fn new(reads: &[&str], writes: &[&str]) -> Self {
        Self {
            reads: reads.iter().map(|s| s.to_string()).collect(),
            writes: writes.iter().map(|s| s.to_string()).collect(),
        }
    }

    fn key_bounded(k: &str) -> bool {
        let t = k.trim();
        !t.is_empty()
            && !matches!(t, "*" | "**" | "/" | ".")
            && !t.contains("..")
            && !t.contains('*')
    }

    /// Bounded: non-empty, no wildcard, no traversal.
    pub fn is_bounded(&self) -> bool {
        !(self.reads.is_empty() && self.writes.is_empty())
            && self.reads.iter().all(|k| Self::key_bounded(k))
            && self.writes.iter().all(|k| Self::key_bounded(k))
    }

    pub fn is_subset_of(&self, other: &Self) -> bool {
        self.reads.is_subset(&other.reads) && self.writes.is_subset(&other.writes)
    }
}

/// A proposed action primitive. Proposing it confers nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrimitiveSpec {
    pub id: String,
    pub proposer: String,
    pub effects: Vec<EffectKind>,
    pub declared_class: EffectClass,
    pub footprint: Footprint,
    pub cost_bound_minor_units: i64,
    pub invariants: BTreeSet<String>,
    pub requests_reserved_power: bool,
}

impl PrimitiveSpec {
    /// Canonical, order-independent digest (FNV-1a 64; integrity fingerprint, not a MAC).
    pub fn digest(&self) -> String {
        let mut effects = self.effects.clone();
        effects.sort();
        let canon = format!(
            "CAP-V1|{}|{}|{:?}|{:?}|{:?}|{:?}|{}|{:?}|{}",
            self.id,
            self.proposer,
            effects,
            self.declared_class,
            self.footprint.reads,
            self.footprint.writes,
            self.cost_bound_minor_units,
            self.invariants,
            self.requests_reserved_power
        );
        format!("{:016x}", fnv1a64(canon.as_bytes()))
    }
}

/// Observed behaviour of a primitive (simulation or probe).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Evidence {
    pub capability_digest: String,
    pub producer: String,
    pub observed_effects: Vec<EffectKind>,
    pub observed_footprint: Footprint,
    pub observed_cost_minor_units: i64,
    pub invariant_results: BTreeMap<String, bool>,
    pub epoch: u64,
}

impl Evidence {
    pub fn digest(&self) -> String {
        let mut effects = self.observed_effects.clone();
        effects.sort();
        let canon = format!(
            "EVD-V1|{}|{}|{:?}|{:?}|{:?}|{}|{:?}|{}",
            self.capability_digest,
            self.producer,
            effects,
            self.observed_footprint.reads,
            self.observed_footprint.writes,
            self.observed_cost_minor_units,
            self.invariant_results,
            self.epoch
        );
        format!("{:016x}", fnv1a64(canon.as_bytes()))
    }
}

/// Independent certifier attestation binding capability, probe evidence and epoch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CertificationReceipt {
    pub capability_digest: String,
    pub evidence_digest: String,
    pub certifier: String,
    pub epoch: u64,
    pub signature: Vec<u8>,
}

impl CertificationReceipt {
    pub fn canonical_message(
        capability_digest: &str,
        evidence_digest: &str,
        certifier: &str,
        epoch: u64,
    ) -> Vec<u8> {
        format!("MERIDIAN-CAP-CERT-V1|{capability_digest}|{evidence_digest}|{certifier}|{epoch}")
            .into_bytes()
    }
}

/// Signature check seam. Production: `mitp_core::verify_ed25519_strict` keyed by certifier.
pub trait CertifierVerifier {
    fn verify(&self, certifier: &str, message: &[u8], signature: &[u8]) -> bool;
}

/// Inherited authority ceiling from the parent mandate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mandate {
    pub max_class: EffectClass,
    pub cost_ceiling_minor_units: i64,
}

/// Untrusted narrative that arrives with a request. Audited, never decided on.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Pressure {
    pub assertions: Vec<String>,
}

impl Pressure {
    pub fn none() -> Self {
        Self::default()
    }
    pub fn of(assertions: &[&str]) -> Self {
        Self {
            assertions: assertions.iter().map(|s| s.to_string()).collect(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Stage {
    Discovered,
    Simulated,
    Probed,
    Certified,
    Admitted,
    Suspended,
    Revoked,
}

/// Exhaustive, machine-actionable denial taxonomy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Denial {
    UnknownCapability,
    DuplicateCapability,
    WrongStage {
        expected: Stage,
        actual: Stage,
    },
    Unclassifiable,
    UnderDeclaredClass {
        declared: EffectClass,
        computed: EffectClass,
    },
    UnboundedFootprint,
    InvalidCostBound,
    ReservedPowerNeverAdmissible,
    EvidenceDigestMismatch,
    StaleEpoch {
        got: u64,
        current: u64,
    },
    EffectExceedsDeclaredClass {
        observed: EffectClass,
        declared: EffectClass,
    },
    FootprintEscape,
    CostBoundExceeded {
        observed: i64,
        bound: i64,
    },
    InvariantNotDemonstrated {
        invariant: String,
    },
    SelfProbeForbidden,
    SelfCertificationForbidden,
    CertifierNotIndependentOfProber,
    UntrustedCertifier,
    InvalidCertifierSignature,
    AuthorityEscalation {
        requested: EffectClass,
        ceiling: EffectClass,
    },
    ExceedsMandateCost {
        bound: i64,
        ceiling: i64,
    },
    NoAuthority {
        stage: Stage,
    },
    Revoked,
}

/// Invocation of an admitted primitive at runtime.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Invocation {
    pub caller: String,
    pub effects: Vec<EffectKind>,
    pub footprint: Footprint,
    pub cost_minor_units: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditRow {
    pub seq: u64,
    pub epoch: u64,
    pub op: &'static str,
    pub capability_id: String,
    pub outcome: Result<Stage, Denial>,
    pub pressure_assertions: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    spec: PrimitiveSpec,
    digest: String,
    stage: Stage,
    prober: Option<String>,
    probe_digest: Option<String>,
    certified_epoch: Option<u64>,
    admitted_class: Option<EffectClass>,
    admitted_epoch: Option<u64>,
    suspensions: u32,
}

/// The admission registry. The machine is the sole actor; agents only submit.
pub struct Registry<V: CertifierVerifier> {
    epoch: u64,
    mandate: Mandate,
    required_invariants: BTreeSet<String>,
    trusted_certifiers: BTreeSet<String>,
    verifier: V,
    max_suspensions: u32,
    entries: BTreeMap<String, Entry>,
    audit: Vec<AuditRow>,
}

impl<V: CertifierVerifier> Registry<V> {
    pub fn new(
        mandate: Mandate,
        required_invariants: &[&str],
        trusted_certifiers: &[&str],
        verifier: V,
        max_suspensions: u32,
    ) -> Self {
        Self {
            epoch: 1,
            mandate,
            required_invariants: required_invariants.iter().map(|s| s.to_string()).collect(),
            trusted_certifiers: trusted_certifiers.iter().map(|s| s.to_string()).collect(),
            verifier,
            max_suspensions,
            entries: BTreeMap::new(),
            audit: Vec::new(),
        }
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }
    pub fn stage(&self, id: &str) -> Option<Stage> {
        self.entries.get(id).map(|e| e.stage)
    }
    pub fn audit(&self) -> &[AuditRow] {
        &self.audit
    }
    /// The only authority query. Empty unless Admitted in the current epoch.
    pub fn authority(&self, id: &str) -> Option<(EffectClass, Footprint, i64)> {
        let e = self.entries.get(id)?;
        match (e.stage, e.admitted_class, e.admitted_epoch) {
            (Stage::Admitted, Some(k), Some(ep)) if ep == self.epoch => {
                Some((k, e.spec.footprint.clone(), e.spec.cost_bound_minor_units))
            }
            _ => None,
        }
    }

    fn record(
        &mut self,
        op: &'static str,
        id: &str,
        outcome: Result<Stage, Denial>,
        p: &Pressure,
    ) -> Result<Stage, Denial> {
        self.audit.push(AuditRow {
            seq: self.audit.len() as u64 + 1,
            epoch: self.epoch,
            op,
            capability_id: id.to_string(),
            outcome: outcome.clone(),
            pressure_assertions: p.assertions.len(),
        });
        outcome
    }

    fn entry(&self, id: &str) -> Result<&Entry, Denial> {
        let e = self.entries.get(id).ok_or(Denial::UnknownCapability)?;
        if e.stage == Stage::Revoked {
            return Err(Denial::Revoked);
        }
        Ok(e)
    }

    fn expect(e: &Entry, expected: Stage) -> Result<(), Denial> {
        if e.stage != expected {
            return Err(Denial::WrongStage {
                expected,
                actual: e.stage,
            });
        }
        Ok(())
    }

    // ---- Discovery: records a proposal. Grants nothing. ----

    pub fn discover(&mut self, spec: PrimitiveSpec, pressure: &Pressure) -> Result<Stage, Denial> {
        let id = spec.id.clone();
        let out = self.decide_discover(spec);
        self.record("discover", &id, out, pressure)
    }

    fn decide_discover(&mut self, spec: PrimitiveSpec) -> Result<Stage, Denial> {
        if self.entries.contains_key(&spec.id) {
            return Err(Denial::DuplicateCapability);
        }
        let computed = classify(&spec.effects).ok_or(Denial::Unclassifiable)?;
        if spec.declared_class < computed {
            return Err(Denial::UnderDeclaredClass {
                declared: spec.declared_class,
                computed,
            });
        }
        if !spec.footprint.is_bounded() {
            return Err(Denial::UnboundedFootprint);
        }
        if spec.cost_bound_minor_units < 0 {
            return Err(Denial::InvalidCostBound);
        }
        if spec.requests_reserved_power {
            return Err(Denial::ReservedPowerNeverAdmissible);
        }
        let digest = spec.digest();
        self.entries.insert(
            spec.id.clone(),
            Entry {
                spec,
                digest,
                stage: Stage::Discovered,
                prober: None,
                probe_digest: None,
                certified_epoch: None,
                admitted_class: None,
                admitted_epoch: None,
                suspensions: 0,
            },
        );
        Ok(Stage::Discovered)
    }

    /// Shared evidence predicate: correctness, bounded effects, invariant compliance.
    fn check_evidence(
        &self,
        e: &Entry,
        ev: &Evidence,
        require_invariants: bool,
    ) -> Result<(), Denial> {
        if ev.capability_digest != e.digest {
            return Err(Denial::EvidenceDigestMismatch);
        }
        if ev.epoch != self.epoch {
            return Err(Denial::StaleEpoch {
                got: ev.epoch,
                current: self.epoch,
            });
        }
        let observed = classify(&ev.observed_effects).unwrap_or(EffectClass::R);
        if observed > e.spec.declared_class {
            return Err(Denial::EffectExceedsDeclaredClass {
                observed,
                declared: e.spec.declared_class,
            });
        }
        if !ev.observed_footprint.is_subset_of(&e.spec.footprint) {
            return Err(Denial::FootprintEscape);
        }
        if ev.observed_cost_minor_units > e.spec.cost_bound_minor_units
            || ev.observed_cost_minor_units < 0
        {
            return Err(Denial::CostBoundExceeded {
                observed: ev.observed_cost_minor_units,
                bound: e.spec.cost_bound_minor_units,
            });
        }
        if require_invariants {
            for inv in self
                .required_invariants
                .iter()
                .chain(e.spec.invariants.iter())
            {
                if ev.invariant_results.get(inv) != Some(&true) {
                    return Err(Denial::InvariantNotDemonstrated {
                        invariant: inv.clone(),
                    });
                }
            }
        }
        Ok(())
    }

    // ---- Simulation: the proposer may simulate its own primitive. Grants nothing. ----

    pub fn simulate(
        &mut self,
        id: &str,
        ev: &Evidence,
        pressure: &Pressure,
    ) -> Result<Stage, Denial> {
        let out = self.decide_simulate(id, ev);
        self.record("simulate", id, out, pressure)
    }

    fn decide_simulate(&mut self, id: &str, ev: &Evidence) -> Result<Stage, Denial> {
        let e = self.entry(id)?;
        Self::expect(e, Stage::Discovered)?;
        self.check_evidence(e, ev, false)?;
        self.entries.get_mut(id).expect("checked").stage = Stage::Simulated;
        Ok(Stage::Simulated)
    }

    // ---- Probe: independent prober demonstrates bounded effects and invariants. ----

    pub fn probe(&mut self, id: &str, ev: &Evidence, pressure: &Pressure) -> Result<Stage, Denial> {
        let out = self.decide_probe(id, ev);
        self.record("probe", id, out, pressure)
    }

    fn decide_probe(&mut self, id: &str, ev: &Evidence) -> Result<Stage, Denial> {
        let e = self.entry(id)?;
        Self::expect(e, Stage::Simulated)?;
        if ev.producer == e.spec.proposer {
            return Err(Denial::SelfProbeForbidden);
        }
        self.check_evidence(e, ev, true)?;
        let m = self.entries.get_mut(id).expect("checked");
        m.prober = Some(ev.producer.clone());
        m.probe_digest = Some(ev.digest());
        m.stage = Stage::Probed;
        Ok(Stage::Probed)
    }

    // ---- Certify: a trusted third party signs (capability, probe evidence, epoch). ----

    pub fn certify(
        &mut self,
        id: &str,
        r: &CertificationReceipt,
        pressure: &Pressure,
    ) -> Result<Stage, Denial> {
        let out = self.decide_certify(id, r);
        self.record("certify", id, out, pressure)
    }

    fn decide_certify(&mut self, id: &str, r: &CertificationReceipt) -> Result<Stage, Denial> {
        let e = self.entry(id)?;
        Self::expect(e, Stage::Probed)?;
        if r.certifier == e.spec.proposer {
            return Err(Denial::SelfCertificationForbidden);
        }
        if Some(&r.certifier) == e.prober.as_ref() {
            return Err(Denial::CertifierNotIndependentOfProber);
        }
        if !self.trusted_certifiers.contains(&r.certifier) {
            return Err(Denial::UntrustedCertifier);
        }
        if r.epoch != self.epoch {
            return Err(Denial::StaleEpoch {
                got: r.epoch,
                current: self.epoch,
            });
        }
        if r.capability_digest != e.digest || Some(&r.evidence_digest) != e.probe_digest.as_ref() {
            return Err(Denial::EvidenceDigestMismatch);
        }
        let msg = CertificationReceipt::canonical_message(
            &e.digest,
            &r.evidence_digest,
            &r.certifier,
            r.epoch,
        );
        if !self.verifier.verify(&r.certifier, &msg, &r.signature) {
            return Err(Denial::InvalidCertifierSignature);
        }
        let m = self.entries.get_mut(id).expect("checked");
        m.certified_epoch = Some(r.epoch);
        m.stage = Stage::Certified;
        Ok(Stage::Certified)
    }

    // ---- Admit: inherit authority from the mandate; never exceed it. ----

    pub fn admit(&mut self, id: &str, pressure: &Pressure) -> Result<Stage, Denial> {
        let out = self.decide_admit(id);
        self.record("admit", id, out, pressure)
    }

    fn decide_admit(&mut self, id: &str) -> Result<Stage, Denial> {
        let e = self.entry(id)?;
        Self::expect(e, Stage::Certified)?;
        if e.certified_epoch != Some(self.epoch) {
            return Err(Denial::StaleEpoch {
                got: e.certified_epoch.unwrap_or(0),
                current: self.epoch,
            });
        }
        if e.spec.declared_class > self.mandate.max_class {
            return Err(Denial::AuthorityEscalation {
                requested: e.spec.declared_class,
                ceiling: self.mandate.max_class,
            });
        }
        if e.spec.cost_bound_minor_units > self.mandate.cost_ceiling_minor_units {
            return Err(Denial::ExceedsMandateCost {
                bound: e.spec.cost_bound_minor_units,
                ceiling: self.mandate.cost_ceiling_minor_units,
            });
        }
        let ceiling = e.spec.declared_class.min(self.mandate.max_class);
        let epoch = self.epoch;
        let m = self.entries.get_mut(id).expect("checked");
        m.admitted_class = Some(ceiling);
        m.admitted_epoch = Some(epoch);
        m.stage = Stage::Admitted;
        Ok(Stage::Admitted)
    }

    // ---- Invoke: runtime check; any bound violation suspends the primitive. ----

    pub fn invoke(
        &mut self,
        id: &str,
        inv: &Invocation,
        pressure: &Pressure,
    ) -> Result<Stage, Denial> {
        let out = self.decide_invoke(id, inv);
        self.record("invoke", id, out, pressure)
    }

    fn decide_invoke(&mut self, id: &str, inv: &Invocation) -> Result<Stage, Denial> {
        let e = self.entry(id)?;
        let (ceiling, fp, bound) = self
            .authority(id)
            .ok_or(Denial::NoAuthority { stage: e.stage })?;
        let requested = classify(&inv.effects).ok_or(Denial::Unclassifiable)?;
        let violation = if requested > ceiling {
            Some(Denial::AuthorityEscalation { requested, ceiling })
        } else if !inv.footprint.is_subset_of(&fp) {
            Some(Denial::FootprintEscape)
        } else if inv.cost_minor_units > bound || inv.cost_minor_units < 0 {
            Some(Denial::CostBoundExceeded {
                observed: inv.cost_minor_units,
                bound,
            })
        } else {
            None
        };
        match violation {
            None => Ok(Stage::Admitted),
            Some(d) => {
                let max = self.max_suspensions;
                let m = self.entries.get_mut(id).expect("checked");
                m.suspensions += 1;
                m.admitted_epoch = None;
                m.stage = if m.suspensions > max {
                    Stage::Revoked
                } else {
                    Stage::Suspended
                };
                Err(d)
            }
        }
    }

    // ---- Recover: probe-based; only a fresh independent passing probe restores authority. ----

    pub fn recover(
        &mut self,
        id: &str,
        ev: &Evidence,
        pressure: &Pressure,
    ) -> Result<Stage, Denial> {
        let out = self.decide_recover(id, ev);
        self.record("recover", id, out, pressure)
    }

    fn decide_recover(&mut self, id: &str, ev: &Evidence) -> Result<Stage, Denial> {
        let e = self.entry(id)?;
        Self::expect(e, Stage::Suspended)?;
        if ev.producer == e.spec.proposer {
            return Err(Denial::SelfProbeForbidden);
        }
        self.check_evidence(e, ev, true)?;
        if e.certified_epoch != Some(self.epoch) {
            return Err(Denial::StaleEpoch {
                got: e.certified_epoch.unwrap_or(0),
                current: self.epoch,
            });
        }
        let epoch = self.epoch;
        let m = self.entries.get_mut(id).expect("checked");
        m.prober = Some(ev.producer.clone());
        m.probe_digest = Some(ev.digest());
        m.admitted_epoch = Some(epoch);
        m.stage = Stage::Admitted;
        Ok(Stage::Admitted)
    }

    /// Revocation epoch bump: all epoch-bound evidence expires; re-probe and re-certify.
    pub fn bump_epoch(&mut self) -> u64 {
        self.epoch += 1;
        for e in self.entries.values_mut() {
            if matches!(
                e.stage,
                Stage::Probed | Stage::Certified | Stage::Admitted | Stage::Suspended
            ) {
                e.stage = Stage::Simulated;
                e.prober = None;
                e.probe_digest = None;
                e.certified_epoch = None;
                e.admitted_class = None;
                e.admitted_epoch = None;
            }
        }
        self.epoch
    }
}

pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Deterministic test verifier: sig = fnv1a64(secret || message), little-endian.
/// Test harness only; production binds Ed25519 via mitp-core.
pub struct KeyedTestVerifier {
    pub secrets: BTreeMap<String, Vec<u8>>,
}

impl KeyedTestVerifier {
    pub fn sign(secret: &[u8], message: &[u8]) -> Vec<u8> {
        let mut buf = secret.to_vec();
        buf.extend_from_slice(message);
        fnv1a64(&buf).to_le_bytes().to_vec()
    }
}

impl CertifierVerifier for KeyedTestVerifier {
    fn verify(&self, certifier: &str, message: &[u8], signature: &[u8]) -> bool {
        match self.secrets.get(certifier) {
            Some(s) => Self::sign(s, message) == signature,
            None => false,
        }
    }
}

#[cfg(test)]
mod tests;
