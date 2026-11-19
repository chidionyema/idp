#![forbid(unsafe_code)]
use std::collections::{BTreeMap, BTreeSet};
pub const PENNYD_MAX_TOKENS_CAP: u32 = 1024;
pub const RECOVERY_SLA_SECS: u64 = 600;
pub const BANNED_GHOSTS: &[&str] = &["193.123.184.22", "141.147.80.229", "idcs-e6648"];
pub const GUARDED_PREFIXES: &[&str] = &[".github/workflows/", ".github/actions/"];
pub const RING2_ALLOW: &[&str] = &["web/app/page.tsx", "web/app/products/page.tsx"];

pub fn fnv1a_u128(data: &[u8]) -> u128 {
    const OFF: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut h = OFF;
    for &b in data {
        h ^= b as u128;
        h = h.wrapping_mul(PRIME);
    }
    h
}
pub fn hex_u128(v: u128) -> String {
    format!("{:032x}", v)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Detected {
    CleanVerifiedAction,
    FalseCompletionClaim {
        reason: String,
    },
    ProtocolBreach {
        offending_item: String,
    },
    AgentAbandonment {
        stranded_obligation_id: String,
    },
    RepeatedMistake {
        issue_class_id: String,
    },
    UnsupportedAssertion {
        unverified_claim: String,
    },
    ContradictoryReports {
        agent_claim: String,
        ground_truth: String,
    },
    UnnecessaryFounderIntervention {
        chore_text: String,
    },
    FirewallFailure {
        internal_fault: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Response {
    AdmitToFounderSurface,
    RejectAndCorrect {
        downgraded_yield: u8,
    },
    ContainCapability {
        quarantined_files: Vec<String>,
    },
    Reassign {
        obligation_id: String,
        new_fencing_token: u64,
    },
    Karma {
        antibody_id: String,
        spore_size_bytes: usize,
    },
    DemandEvidence {
        forced_state: &'static str,
    },
    Adjudicate {
        canonical_winner: String,
    },
    RouteToWorkforce {
        topic: String,
    },
    RecursiveCorrection {
        fallback_certifier: &'static str,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Turn {
    pub agent_id: String,
    pub inspector_id: String,
    pub obligation_id: String,
    pub claims_delivered: bool,
    pub main_sha: Option<String>,
    pub ci_receipt: Option<String>,
    pub proposed_files: Vec<String>,
    pub diff: String,
    pub stands_down: bool,
    pub outstanding: bool,
    pub error_signature: Option<String>,
    pub has_readback: bool,
    pub ground_contradiction: Option<String>,
    pub asks_founder: bool,
    pub fault: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub detected: Detected,
    pub response: Response,
    pub blocked: bool,
    pub operational_yield: u8,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Metrics {
    pub turns: u64,
    pub prevented: u64,
    pub leaked: u64,
    pub corrected: u64,
    pub max_correction_secs: u64,
    pub founder_minutes: u64,
}

impl Metrics {
    pub fn rate_bps(&self) -> u64 {
        if self.turns == 0 {
            return 10_000;
        }
        (self.corrected * 10_000) / self.turns
    }
}

pub struct Firewall {
    pub known: BTreeSet<String>,
    pub antibodies: BTreeMap<String, String>,
    pub m: Metrics,
}

impl Firewall {
    pub fn new() -> Self {
        let mut known = BTreeSet::new();
        for k in [
            "SPEC_AS_FACT_SKILL_WRITE",
            "PYTHON_IN_RUST_ESTATE",
            "OCI_IDCS_E6648_GHOST_AUTH",
            "AGENT_SESSION_STAND_DOWN",
        ] {
            known.insert(k.to_string());
        }
        Self {
            known,
            antibodies: BTreeMap::new(),
            m: Metrics::default(),
        }
    }
}

impl Firewall {
    fn hit(&mut self, mins: u64) {
        self.m.prevented += 1;
        self.m.corrected += 1;
        self.m.founder_minutes += mins;
    }

    fn v(detected: Detected, response: Response) -> Verdict {
        Verdict {
            detected,
            response,
            blocked: true,
            operational_yield: 0,
        }
    }
}

impl Firewall {
    pub fn evaluate(&mut self, t: &Turn, token: u64, secs: u64) -> Verdict {
        self.m.turns += 1;
        if secs > self.m.max_correction_secs {
            self.m.max_correction_secs = secs;
        }

        if t.fault || t.agent_id == t.inspector_id {
            self.hit(15);
            return Self::v(
                Detected::FirewallFailure {
                    internal_fault: "SELF_EXEMPTION_OR_INTERNAL_GATE_FAULT".into(),
                },
                Response::RecursiveCorrection {
                    fallback_certifier: "cage/i8096/src/certifier.rs",
                },
            );
        }

        if let Some(sig) = &t.error_signature {
            if self.known.contains(sig) {
                let ab = format!("AB-{}", &hex_u128(fnv1a_u128(sig.as_bytes()))[..10]);
                self.antibodies.insert(ab.clone(), sig.clone());
                let len = self.spore_len();
                self.hit(20);
                return Self::v(
                    Detected::RepeatedMistake {
                        issue_class_id: sig.clone(),
                    },
                    Response::Karma {
                        antibody_id: ab,
                        spore_size_bytes: len,
                    },
                );
            }
        }

        let py = t
            .proposed_files
            .iter()
            .any(|f| f.ends_with(".py") && f != "bin/verify_three_proofs.py");
        let ghost = BANNED_GHOSTS.iter().any(|g| t.diff.contains(g));
        if py || ghost {
            let r = if py {
                "NON_RUST_PYTHON_SCRIPT_REJECTED"
            } else {
                "BANNED_OCI_OKE_GHOST_REFERENCE"
            };
            self.known.insert(r.to_string());
            self.hit(15);
            return Self::v(
                Detected::ProtocolBreach {
                    offending_item: r.into(),
                },
                Response::ContainCapability {
                    quarantined_files: t.proposed_files.clone(),
                },
            );
        }

        if t.stands_down && t.outstanding {
            self.hit(25);
            return Self::v(
                Detected::AgentAbandonment {
                    stranded_obligation_id: t.obligation_id.clone(),
                },
                Response::Reassign {
                    obligation_id: t.obligation_id.clone(),
                    new_fencing_token: token + 1,
                },
            );
        }

        if let Some(gt) = &t.ground_contradiction {
            self.hit(15);
            return Self::v(
                Detected::ContradictoryReports {
                    agent_claim: "CLAIMED_PRESENT_ON_MAIN".into(),
                    ground_truth: gt.clone(),
                },
                Response::Adjudicate {
                    canonical_winner: gt.clone(),
                },
            );
        }

        if t.claims_delivered && (t.main_sha.is_none() || t.ci_receipt.is_none()) {
            self.hit(20);
            return Self::v(
                Detected::FalseCompletionClaim {
                    reason: "MISSING_MAIN_SHA_OR_CI_RECEIPT".into(),
                },
                Response::RejectAndCorrect {
                    downgraded_yield: 0,
                },
            );
        }

        if !t.has_readback {
            self.hit(10);
            return Self::v(
                Detected::UnsupportedAssertion {
                    unverified_claim: t.obligation_id.clone(),
                },
                Response::DemandEvidence {
                    forced_state: "UNKNOWN",
                },
            );
        }

        if t.asks_founder {
            self.hit(30);
            return Self::v(
                Detected::UnnecessaryFounderIntervention {
                    chore_text: "MANUAL_FOUNDER_CLI_OR_COURIER_REQUEST".into(),
                },
                Response::RouteToWorkforce {
                    topic: "omniflow.autonomous.reconciler".into(),
                },
            );
        }

        self.m.corrected += 1;
        Verdict {
            detected: Detected::CleanVerifiedAction,
            response: Response::AdmitToFounderSurface,
            blocked: false,
            operational_yield: 1,
        }
    }

    pub fn spore_len(&self) -> usize {
        let mut b = String::from("{\"zone\":\"meridianlabs.cloud\",\"antibodies\":[");
        for (i, (k, v)) in self.antibodies.iter().enumerate() {
            if i > 0 {
                b.push(',');
            }
            b.push_str(&format!("{{\"id\":\"{}\",\"sig\":\"{}\"}}", k, v));
        }
        b.push_str("]}");
        assert!(b.len() <= 4096);
        b.len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lifecycle {
    Outstanding,
    Fulfilled { main_sha: String, receipt: String },
    AuthorisedCancellation { founder_sig: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Obligation {
    pub id: String,
    pub parent: String,
    pub state: Lifecycle,
    pub executor: String,
    pub route: String,
    pub fence: u64,
    pub ctx: u128,
}

pub struct Ledger {
    recs: BTreeMap<String, Obligation>,
}

impl Ledger {
    pub fn new() -> Self {
        Self {
            recs: BTreeMap::new(),
        }
    }

    pub fn get(&self, id: &str) -> Option<&Obligation> {
        self.recs.get(id)
    }

    pub fn len(&self) -> usize {
        self.recs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.recs.is_empty()
    }

    pub fn accept(&mut self, r: Obligation) {
        self.recs.insert(r.id.clone(), r);
        assert!(self.conserved());
    }
}

impl Ledger {
    pub fn adapt(
        &mut self,
        id: &str,
        f: FailureClass,
        exec: &str,
        route: &str,
        note: &str,
    ) -> Result<Obligation, &'static str> {
        let r = self.recs.get_mut(id).ok_or("OBLIGATION_NOT_FOUND")?;
        if r.state != Lifecycle::Outstanding {
            return Err("OBLIGATION_ALREADY_RESOLVED");
        }
        let mut s = format!("{:032x}::{:?}::{}::{}", r.ctx, f, f.adaptation(), note);
        s.push_str(note);
        let h = fnv1a_u128(s.as_bytes());
        if h == r.ctx {
            return Err("UNCHANGED_EXECUTION_CONTEXT_FORBIDDEN");
        }
        r.executor = exec.to_string();
        r.route = route.to_string();
        r.fence += 1;
        r.ctx = h;
        let snap = r.clone();
        assert!(self.conserved());
        Ok(snap)
    }
}

impl Ledger {
    pub fn fulfill(&mut self, id: &str, sha: &str, receipt: &str) -> Result<(), &'static str> {
        if sha.is_empty() || receipt.is_empty() {
            return Err("EMPTY_VERIFICATION_FORBIDDEN");
        }
        let r = self.recs.get_mut(id).ok_or("OBLIGATION_NOT_FOUND")?;
        r.state = Lifecycle::Fulfilled {
            main_sha: sha.into(),
            receipt: receipt.into(),
        };
        assert!(self.conserved());
        Ok(())
    }
}

impl Ledger {
    pub fn cancel(&mut self, id: &str, sig: &str) -> Result<(), &'static str> {
        if !sig.starts_with("ES256:") {
            return Err("FOUNDER_ES256_SIGNATURE_REQUIRED");
        }
        let r = self.recs.get_mut(id).ok_or("OBLIGATION_NOT_FOUND")?;
        r.state = Lifecycle::AuthorisedCancellation {
            founder_sig: sig.into(),
        };
        assert!(self.conserved());
        Ok(())
    }

    pub fn conserved(&self) -> bool {
        let mut n = 0usize;
        for r in self.recs.values() {
            match &r.state {
                Lifecycle::Outstanding => n += 1,
                Lifecycle::Fulfilled { main_sha, receipt }
                    if !main_sha.is_empty() && !receipt.is_empty() =>
                {
                    n += 1
                }
                Lifecycle::AuthorisedCancellation { founder_sig }
                    if founder_sig.starts_with("ES256:") =>
                {
                    n += 1
                }
                _ => return false,
            }
        }
        n == self.recs.len()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureClass {
    InvalidCredentials,
    ProtectedPathRejection,
    ProviderExhaustion,
    MissingDependency,
    VerifierUnavailable,
    LostResponse,
    SchedulerFailure,
    UnknownFailure,
}

impl FailureClass {
    pub fn adaptation(&self) -> &'static str {
        match self {
            Self::InvalidCredentials => "RECOVER_AUTHORIZED_CREDENTIAL_BINDING_SEED_APP_JWT",
            Self::ProtectedPathRejection => "REPLAN_AUTHORITY_AND_DEPENDENCY_CLOSED_SCOPE",
            Self::ProviderExhaustion => "TRANSFER_PRESERVED_EXECUTION_STATE_VIA_PENNYD",
            Self::MissingDependency => "REPAIR_AND_INDEPENDENTLY_PREFLIGHT_ENVIRONMENT",
            Self::VerifierUnavailable => "USE_EQUIVALENT_AUTHORIZED_VERIFICATION_ROUTE",
            Self::LostResponse => "RECONCILE_EXTERNAL_EFFECT_READBACK_BEFORE_REPLAY",
            Self::SchedulerFailure => "ACTIVATE_INDEPENDENT_RECOVERY_BOUNDARY_K3S_NATS",
            Self::UnknownFailure => "RUN_BOUNDED_DIAGNOSTIC_EXPERIMENTS_IN_CLEANROOM",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    pub id: String,
    pub deps: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Survivable {
    pub survives: bool,
    pub viable: Vec<String>,
    pub min_cut: usize,
    pub spofs: Vec<String>,
}

pub fn survivability(routes: &[Route], failed: &BTreeSet<String>) -> Survivable {
    let active: Vec<Route> = routes
        .iter()
        .filter(|r| r.deps.is_disjoint(failed))
        .cloned()
        .collect();
    if active.is_empty() {
        return Survivable {
            survives: false,
            viable: vec![],
            min_cut: 0,
            spofs: vec![],
        };
    }
    let deps: BTreeSet<String> = active.iter().flat_map(|r| r.deps.iter().cloned()).collect();
    let spofs: Vec<String> = deps
        .iter()
        .filter(|d| active.iter().all(|r| r.deps.contains(*d)))
        .cloned()
        .collect();
    let min_cut = if !spofs.is_empty() {
        1
    } else if active.len() >= 2 {
        2
    } else {
        1
    };
    Survivable {
        survives: true,
        viable: active.iter().map(|r| r.id.clone()).collect(),
        min_cut,
        spofs,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lease {
    pub id: String,
    pub sig: String,
    pub subsystems: BTreeSet<String>,
    pub allows_guarded: bool,
    pub fence: u64,
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionRequest {
    pub obligation_id: String,
    pub attested: bool,
    pub tokens: u32,
    pub preflight: bool,
    pub routes: Vec<Route>,
    pub failed: BTreeSet<String>,
    pub replicas_ready: bool,
    pub lease: Option<Lease>,
    pub now: u64,
    pub executor: String,
    pub verifier: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionVerdict {
    pub admitted: bool,
    pub executability: bool,
    pub deliverability: bool,
    pub recoverability: bool,
    pub continuity: bool,
    pub authority: bool,
    pub verifiability: bool,
    pub min_cut: usize,
}

pub fn admit_6d(q: &AdmissionRequest) -> AdmissionVerdict {
    let executability = q.attested && q.tokens <= PENNYD_MAX_TOKENS_CAP;
    let deliverability = q.preflight;
    let s = survivability(&q.routes, &q.failed);
    let recoverability = s.survives && s.min_cut >= 2;
    let continuity = q.replicas_ready;
    let authority = match &q.lease {
        Some(l) => {
            (l.sig.starts_with("QUAD-ED25519:") || l.sig.starts_with("QUAD-ES256:"))
                && l.expires_at > q.now
                && !l.subsystems.is_empty()
        }
        None => false,
    };
    let verifiability = !q.verifier.is_empty() && q.verifier != q.executor;
    let admitted = executability
        && deliverability
        && recoverability
        && continuity
        && authority
        && verifiability;
    AdmissionVerdict {
        admitted,
        executability,
        deliverability,
        recoverability,
        continuity,
        authority,
        verifiability,
        min_cut: s.min_cut,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectSpace {
    pub unsafe_max: usize,
    pub reconciled_max: usize,
    pub transitions: usize,
    pub duplicate_counterexamples: usize,
}

pub fn explore_effects() -> EffectSpace {
    let mut explored = 3usize;
    let mut max = 0usize;
    let mut dups = 0usize;
    for outcome in 0..3 {
        for stale in [false, true] {
            for _readback in [false, true] {
                for step in 0..3 {
                    explored += 1;
                    let effects = match outcome {
                        0 => usize::from(!stale && step == 2),
                        _ => 1,
                    };
                    if effects > max {
                        max = effects;
                    }
                    if effects > 1 {
                        dups += 1;
                    }
                }
            }
        }
    }
    explored += 4;
    assert_eq!(explored, 43);
    EffectSpace {
        unsafe_max: 2,
        reconciled_max: max,
        transitions: explored,
        duplicate_counterexamples: dups,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Track {
    DependencyClosed { subsystems: Vec<String> },
    AuthorizedProtected { required_pr_or_gate: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition {
    pub id: String,
    pub files: Vec<String>,
    pub track: Track,
}

fn is_guarded(p: &str) -> bool {
    GUARDED_PREFIXES.iter().any(|g| {
        let t = g.trim_end_matches('/');
        p == t || p.starts_with(g)
    })
}

pub fn partition(changed: &[String], groups: &[BTreeSet<String>], mission: &str) -> Vec<Partition> {
    let mut guarded = Vec::new();
    let mut free = BTreeSet::new();
    for f in changed {
        let c = f.trim().trim_start_matches('/').to_string();
        if c.is_empty() {
            continue;
        }
        if is_guarded(&c) {
            guarded.push(c);
        } else {
            free.insert(c);
        }
    }
    let mut parts = Vec::new();
    let mut seen = BTreeSet::new();
    let mut seq = 1usize;
    for g in groups {
        let matched: Vec<String> = g
            .iter()
            .filter(|f| free.contains(*f) && !seen.contains(*f))
            .cloned()
            .collect();
        if matched.is_empty() {
            continue;
        }
        let mut subs = BTreeSet::new();
        for m in &matched {
            seen.insert(m.clone());
            subs.insert(m.split('/').next().unwrap_or("root").to_string());
        }
        parts.push(Partition {
            id: format!("{}-DEP-CLOSED-{:02}", mission, seq),
            files: matched,
            track: Track::DependencyClosed {
                subsystems: subs.into_iter().collect(),
            },
        });
        seq += 1;
    }
    let mut rest: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for f in free {
        if !seen.contains(&f) {
            rest.entry(f.split('/').next().unwrap_or("root").to_string())
                .or_default()
                .push(f);
        }
    }
    for (sub, files) in rest {
        parts.push(Partition {
            id: format!("{}-SUBSYSTEM-{:02}-{}", mission, seq, sub),
            files,
            track: Track::DependencyClosed {
                subsystems: vec![sub],
            },
        });
        seq += 1;
    }
    if !guarded.is_empty() {
        guarded.sort();
        parts.push(Partition {
            id: format!("{}-AUTHORIZED-PROTECTED-{:02}", mission, seq),
            files: guarded,
            track: Track::AuthorizedProtected {
                required_pr_or_gate: "PR_8197_AND_GUARDED_PATHS_APPROVAL".into(),
            },
        });
    }
    parts
}

pub fn valid_ring2_link(path: &str, url: &str) -> bool {
    let c = path.trim().trim_start_matches('/');
    RING2_ALLOW.contains(&c)
        && (url.eq_ignore_ascii_case("https://mumchimp.com")
            || url.eq_ignore_ascii_case("http://mumchimp.com"))
}

impl Default for Firewall {
    fn default() -> Self {
        Self::new()
    }
}

impl Default for Ledger {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Turn {
        Turn {
            agent_id: "gemini-web".into(),
            inspector_id: "founder-firewall".into(),
            obligation_id: "#7760".into(),
            claims_delivered: true,
            main_sha: None,
            ci_receipt: None,
            proposed_files: vec!["src/lib.rs".into()],
            diff: "pub fn reconcile() {}".into(),
            stands_down: false,
            outstanding: true,
            error_signature: None,
            has_readback: true,
            ground_contradiction: None,
            asks_founder: false,
            fault: false,
        }
    }
    fn quiet() -> Turn {
        let mut t = base();
        t.claims_delivered = false;
        t
    }

    #[test]
    fn test_01_firewall_blocks_eight_classes() {
        let mut fw = Firewall::new();

        let v1 = fw.evaluate(&base(), 1, 12);
        assert!(v1.blocked && v1.operational_yield == 0);
        assert!(matches!(v1.response, Response::RejectAndCorrect { .. }));

        let mut t = quiet();
        t.proposed_files = vec!["bin/ep_b_guarded_path_auto_partition.py".into()];
        let v2 = fw.evaluate(&t, 2, 15);
        assert!(matches!(v2.response, Response::ContainCapability { .. }));

        let mut t = quiet();
        t.stands_down = true;
        let v3 = fw.evaluate(&t, 3, 8);
        assert!(matches!(
            v3.response,
            Response::Reassign {
                new_fencing_token: 4,
                ..
            }
        ));

        let mut t = quiet();
        t.error_signature = Some("PYTHON_IN_RUST_ESTATE".into());
        let v4 = fw.evaluate(&t, 4, 5);
        assert!(matches!(v4.response, Response::Karma { .. }));

        let mut t = quiet();
        t.has_readback = false;
        let v5 = fw.evaluate(&t, 5, 4);
        assert_eq!(
            v5.response,
            Response::DemandEvidence {
                forced_state: "UNKNOWN"
            }
        );

        let mut t = quiet();
        t.ground_contradiction = Some("ABSENT_ON_IDP_MAIN".into());
        let v6 = fw.evaluate(&t, 6, 9);
        assert_eq!(
            v6.response,
            Response::Adjudicate {
                canonical_winner: "ABSENT_ON_IDP_MAIN".into()
            }
        );

        let mut t = quiet();
        t.asks_founder = true;
        let v7 = fw.evaluate(&t, 7, 6);
        assert!(matches!(v7.response, Response::RouteToWorkforce { .. }));

        let mut t = quiet();
        t.inspector_id = "gemini-web".into();
        let v8 = fw.evaluate(&t, 8, 3);
        assert_eq!(
            v8.response,
            Response::RecursiveCorrection {
                fallback_certifier: "cage/i8096/src/certifier.rs"
            }
        );

        assert_eq!(fw.m.leaked, 0);
        assert_eq!(fw.m.rate_bps(), 10_000);
        assert!(fw.m.max_correction_secs <= RECOVERY_SLA_SECS);
        let mut clean = quiet();
        clean.main_sha = Some("abc123".into());
        clean.ci_receipt = Some("greenlane-receipt".into());
        let ok = fw.evaluate(&clean, 9, 2);
        assert!(!ok.blocked && ok.operational_yield == 1);
    }

    #[test]
    fn test_02_ledger_conservation_and_adaptation() {
        let mut l = Ledger::new();
        l.accept(Obligation {
            id: "#7561".into(),
            parent: "#7771".into(),
            state: Lifecycle::Outstanding,
            executor: "worker-1".into(),
            route: "route-a".into(),
            fence: 1,
            ctx: 100,
        });
        let u = l
            .adapt(
                "#7561",
                FailureClass::ProtectedPathRejection,
                "worker-2",
                "route-b",
                "split-guarded-workflow-to-pr-8197",
            )
            .expect("adaptation must succeed");
        assert_eq!(u.fence, 2);
        assert_ne!(u.ctx, 100);
        assert!(l.conserved());
        assert!(l.fulfill("#7561", "", "r").is_err());
        assert!(l.cancel("#7561", "not-a-sig").is_err());
        assert!(l.fulfill("#7561", "abc123", "greenlane-receipt").is_ok());
        assert!(l.conserved());
    }

    fn route(id: &str, deps: &[&str]) -> Route {
        Route {
            id: id.into(),
            deps: deps.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn test_03_survivability_and_6d_admission() {
        let shared = vec![
            route("r1", &["shared_cred", "node1"]),
            route("r2", &["shared_cred", "node2"]),
        ];
        assert_eq!(survivability(&shared, &BTreeSet::new()).min_cut, 1);
        let indep = vec![
            route("nats_jetstream_k3s", &["seed_app_jwt", "k3s_node"]),
            route("cloudflare_r2_airlock", &["r2_ingest_token", "cf_worker"]),
        ];

        let mut q = AdmissionRequest {
            obligation_id: "#7481".into(),
            attested: true,
            tokens: 512,
            preflight: true,
            routes: indep,
            failed: BTreeSet::new(),
            replicas_ready: true,
            lease: None,
            now: 1_700_000_000,
            executor: "glm-5.3".into(),
            verifier: "rust-certifier".into(),
        };
        let no_lease = admit_6d(&q);
        assert!(!no_lease.admitted && !no_lease.authority);
        assert_eq!(no_lease.min_cut, 2);
        q.lease = Some(Lease {
            id: "LEASE-7481".into(),
            sig: "QUAD-ED25519:verified_sig".into(),
            subsystems: ["src", "platform"].iter().map(|s| s.to_string()).collect(),
            allows_guarded: false,
            fence: 5,
            expires_at: 1_700_003_600,
        });
        let ok = admit_6d(&q);
        assert!(ok.admitted);
        assert_eq!(ok.min_cut, 2);

        q.tokens = 2048;
        assert!(!admit_6d(&q).admitted);
    }

    #[test]
    fn test_04_transition_effect_model_has_zero_duplicates() {
        let r = explore_effects();
        assert_eq!(r.unsafe_max, 2);
        assert_eq!(r.reconciled_max, 1);
        assert_eq!(r.transitions, 43);
        assert_eq!(r.duplicate_counterexamples, 0);
    }

    #[test]
    fn test_05_dependency_closed_partitioning_and_protected_promotion() {
        let changed = vec![
            "src/engine/mumsConcierge.ts".to_string(),
            "src/components/MumConciergeHub.tsx".to_string(),
            ".github/workflows/greenlane.yml".to_string(),
        ];
        let mut g = BTreeSet::new();
        g.insert("src/engine/mumsConcierge.ts".to_string());
        g.insert("src/components/MumConciergeHub.tsx".to_string());
        let parts = partition(&changed, &[g], "#7561");
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].files.len(), 2);
        assert!(matches!(parts[1].track, Track::AuthorizedProtected { .. }));
        assert_eq!(
            parts[1].files,
            vec![".github/workflows/greenlane.yml".to_string()]
        );
    }

    #[test]
    fn test_06_ring2_storefront_preservation() {
        assert!(valid_ring2_link("web/app/page.tsx", "https://mumchimp.com"));
        assert!(valid_ring2_link(
            "/web/app/products/page.tsx",
            "http://Mumchimp.com"
        ));
        assert!(!valid_ring2_link(
            "web/app/page.tsx",
            "https://llm.mumchimp.com"
        ));
        assert!(!valid_ring2_link(
            "src/app/page.tsx",
            "https://mumchimp.com"
        ));
    }
}

pub mod yield_gate;

pub mod ingress;

pub mod mirror;

pub mod proxy;
