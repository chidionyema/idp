use ed25519_dalek::SigningKey;
use meridian_ledger::{BillingClass, BudgetLedger, LaneFitnessRecord, LaneStatus, RoutingState};
use meridian_legion::formations::{
    execute_formation, FormationKind, FormationPolicy, FormationSpec, FormationVerdict, ScopedTask,
    VerificationOracle, VerificationProof,
};
use meridian_legion::{DispatchReceipt, LaneExecutor, MissionRequest, WorkerExecResult};
use std::collections::HashMap;

fn routing(lanes: &[(&str, &str, BillingClass, u32)]) -> RoutingState {
    let sk = SigningKey::from_bytes(&[0x55; 32]);
    let mut rs = RoutingState::new(vec![hex::encode(sk.verifying_key().to_bytes())]);
    for (lane, model, class, p99) in lanes {
        let mut r = LaneFitnessRecord {
            schema: LaneFitnessRecord::SCHEMA_V1.to_string(),
            lane_id: (*lane).to_string(),
            provider: "p".to_string(),
            model: (*model).to_string(),
            secret_env: "SEED_X_API_KEY".to_string(),
            billing_class: *class,
            status: LaneStatus::Fit,
            checked_at_utc: 1_000,
            expires_at_utc: 9_999,
            p99_ms: *p99,
            golden_pass: true,
            reason: "PRE_EDIT_RED->FIX_GREEN".to_string(),
            signer_pubkey_hex: String::new(),
            signature_hex: String::new(),
        };
        r.sign(&sk);
        assert!(rs.upsert_signed(r).is_ok());
    }
    rs
}

fn task(id: &str, paths: &[&str], deps: &[&str]) -> ScopedTask {
    ScopedTask {
        task_id: id.to_string(),
        request: MissionRequest {
            instruction_id: format!("INS-{id}"),
            billing_class: BillingClass::ApiCredit,
            max_cost_minor_units: 100,
            currency: "GBP".to_string(),
            nonce_prefix: format!("nonce-{id}"),
        },
        write_paths: paths.iter().map(|s| (*s).to_string()).collect(),
        depends_on: deps.iter().map(|s| (*s).to_string()).collect(),
    }
}

struct AlternatingExec {
    fail_tasks: HashMap<String, String>,
    drain_after_first: bool,
    calls: usize,
}

impl AlternatingExec {
    fn ok() -> Self {
        Self {
            fail_tasks: HashMap::new(),
            drain_after_first: false,
            calls: 0,
        }
    }
}

impl LaneExecutor for AlternatingExec {
    fn execute(&mut self, _lane_id: &str, _model: &str, req: &MissionRequest) -> WorkerExecResult {
        self.calls += 1;
        if let Some(reason) = self.fail_tasks.get(&req.instruction_id) {
            return WorkerExecResult::Fault {
                reason: reason.clone(),
                drain_lane: false,
            };
        }
        if self.drain_after_first && self.calls == 2 {
            // Force failover to second distinct lane on second dispatch.
            return WorkerExecResult::Fault {
                reason: "FORCE_DISTINCT_EVALUATOR".to_string(),
                drain_lane: true,
            };
        }
        WorkerExecResult::Success {
            patch_sha: format!("sha256:{}", req.instruction_id),
            actual_cost_minor_units: 10,
        }
    }
}

struct ScriptOracle {
    proofs: HashMap<String, VerificationProof>,
    default: VerificationProof,
}

impl ScriptOracle {
    fn green() -> Self {
        Self {
            proofs: HashMap::new(),
            default: VerificationProof {
                red_before_green_after: true,
                exploit_reproduced: true,
                mutants_tested: 4,
                surviving_mutants_after: 0,
                score_bps: 9_500,
            },
        }
    }
}

impl VerificationOracle for ScriptOracle {
    fn verify(&mut self, task_id: &str, _receipt: &DispatchReceipt) -> VerificationProof {
        self.proofs
            .get(task_id)
            .cloned()
            .unwrap_or_else(|| self.default.clone())
    }
}

#[test]
fn all_eight_formations_are_enumerated_and_negative_control_blocks_no_worker() {
    assert_eq!(FormationKind::ALL.len(), 8);
    let mut rs = routing(&[]); // Zero FIT lanes -> negative control
    let mut l = BudgetLedger::new("GBP", BillingClass::ApiCredit, 1_000);
    let mut ex = AlternatingExec::ok();
    let mut or = ScriptOracle::green();

    let sniper = FormationPolicy::Leaf(FormationSpec::Sniper {
        task: task("s1", &["src/a.rs"], &[]),
    });
    let r = execute_formation(&sniper, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert_eq!(r.verdict, FormationVerdict::BlockedNoWorker);
    assert!(r.dispatch_receipts.is_empty());
}

#[test]
fn phalanx_disjoint_succeeds_and_overlapping_paths_are_refused_before_dispatch() {
    let mut rs = routing(&[("l1", "m1", BillingClass::ApiCredit, 100)]);
    let mut l = BudgetLedger::new("GBP", BillingClass::ApiCredit, 1_000);
    let mut ex = AlternatingExec::ok();
    let mut or = ScriptOracle::green();

    let bad = FormationPolicy::Leaf(FormationSpec::Phalanx {
        tasks: vec![
            task("p1", &["src/shared.rs", "src/a.rs"], &[]),
            task("p2", &["src/shared.rs", "src/b.rs"], &[]),
        ],
    });
    let bad_r = execute_formation(&bad, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert_eq!(
        bad_r.verdict,
        FormationVerdict::RefusedOverlap {
            conflicting_paths: vec!["src/shared.rs".to_string()]
        }
    );
    assert_eq!(ex.calls, 0, "overlapping phalanx must refuse before any worker runs");

    let good = FormationPolicy::Leaf(FormationSpec::Phalanx {
        tasks: vec![task("p1", &["src/a.rs"], &[]), task("p2", &["src/b.rs"], &[])],
    });
    let good_r = execute_formation(&good, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert_eq!(good_r.verdict, FormationVerdict::VerifiedYield);
    assert_eq!(good_r.completed_tasks, vec!["p1", "p2"]);
}

#[test]
fn pipeline_resumes_from_interrupted_stage_and_swarm_fences_stale_leases() {
    let mut rs = routing(&[("l1", "m1", BillingClass::ApiCredit, 100)]);
    let mut l = BudgetLedger::new("GBP", BillingClass::ApiCredit, 1_000);
    let mut ex = AlternatingExec::ok();
    let mut or = ScriptOracle::green();

    let pipe = FormationPolicy::Leaf(FormationSpec::Pipeline {
        stages: vec![
            task("spec", &["docs/s.md"], &[]),
            task("impl", &["src/x.rs"], &[]),
            task("verify", &["tests/x.rs"], &[]),
        ],
        resume_from_stage: 1,
    });
    let pr = execute_formation(&pipe, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert_eq!(pr.verdict, FormationVerdict::VerifiedYield);
    assert_eq!(pr.skipped_tasks, vec!["spec"]);
    assert_eq!(pr.completed_tasks, vec!["impl", "verify"]);

    // Ledger fencing token advanced after commits -> stale token 0 must be refused.
    let stale_swarm = FormationPolicy::Leaf(FormationSpec::Swarm {
        tasks: vec![task("w1", &["a.rs"], &[])],
        lease_fencing_token: 0,
    });
    let sr = execute_formation(&stale_swarm, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert!(matches!(sr.verdict, FormationVerdict::LeaseStale { .. }));

    // Fresh fencing token deduplicates duplicate task IDs with zero duplicate effect.
    let live_swarm = FormationPolicy::Leaf(FormationSpec::Swarm {
        tasks: vec![task("w1", &["a.rs"], &[]), task("w1", &["a.rs"], &[])],
        lease_fencing_token: l.fencing_token,
    });
    let lr = execute_formation(&live_swarm, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert_eq!(lr.verdict, FormationVerdict::VerifiedYield);
    assert_eq!(lr.completed_tasks, vec!["w1"]);
    assert_eq!(lr.skipped_tasks, vec!["w1"]);
}

#[test]
fn centurion_dag_withholds_downstream_on_upstream_failure_and_passes_when_all_green() {
    let mut rs = routing(&[("l1", "m1", BillingClass::ApiCredit, 100)]);
    let mut l = BudgetLedger::new("GBP", BillingClass::ApiCredit, 1_000);
    let mut ex = AlternatingExec::ok();
    ex.fail_tasks
        .insert("INS-root".to_string(), "BUILD_RED".to_string());
    let mut or = ScriptOracle::green();

    let dag = FormationPolicy::Leaf(FormationSpec::Centurion {
        dag_tasks: vec![
            task("leaf", &["b.rs"], &["root"]),
            task("root", &["a.rs"], &[]),
        ],
    });
    let r_fail = execute_formation(&dag, 1_100, &mut l, &mut rs, &mut ex, &mut or);
    assert!(matches!(r_fail.verdict, FormationVerdict::FailedStage { .. }));
    assert_eq!(r_fail.skipped_tasks, vec!["leaf"]);

    ex.fail_tasks.clear();
    let mut l_retry = BudgetLedger::new("GBP", BillingClass::ApiCredit, 1_000);
    let r_ok = execute_formation(&dag, 1_100, &mut l_retry, &mut rs, &mut ex, &mut or);
    assert_eq!(r_ok.verdict, FormationVerdict::VerifiedYield);
    assert_eq!(r_ok.completed_tasks, vec!["root", "leaf"]);
}

#[test]
fn adversarial_tournament_and_sieve_enforce_negative_controls_and_compose() {
    // 1. Sieve negative control: surviving mutant refused.
    let mut rs = routing(&[
        ("l1", "model-alpha", BillingClass::ApiCredit, 100),
        ("l2", "model-beta", BillingClass::ApiCredit, 200),
    ]);
    let mut l = BudgetLedger::new("GBP", BillingClass::ApiCredit, 2_000);
    let mut ex = AlternatingExec::ok();
    let mut or = ScriptOracle::green();
    or.proofs.insert(
        "mut-bad".to_string(),
        VerificationProof {
            red_before_green_after: true,
            exploit_reproduced: false,
            mutants_tested: 5,
            surviving_mutants_after: 1,
            score_bps: 0,
        },
    );
    let bad_sieve = FormationPolicy::Leaf(FormationSpec::Sieve {
        task: task("mut-bad", &["src/x.rs"], &[]),
    });
    assert_eq!(
        execute_formation(&bad_sieve, 1_100, &mut l, &mut rs, &mut ex, &mut or).verdict,
        FormationVerdict::RefusedSurvivingMutant {
            surviving: 1,
            tested: 5
        }
    );

    // 2. Tournament negative control: no-op falsifier cannot win.
    or.proofs.insert(
        "c1".to_string(),
        VerificationProof {
            red_before_green_after: false,
            exploit_reproduced: false,
            mutants_tested: 0,
            surviving_mutants_after: 0,
            score_bps: 10_000,
        },
    );
    or.proofs.insert(
        "c2".to_string(),
        VerificationProof {
            red_before_green_after: false,
            exploit_reproduced: false,
            mutants_tested: 0,
            surviving_mutants_after: 0,
            score_bps: 9_000,
        },
    );
    let noop_tourney = FormationPolicy::Leaf(FormationSpec::Tournament {
        candidates: vec![task("c1", &["a.rs"], &[]), task("c2", &["a.rs"], &[])],
    });
    assert_eq!(
        execute_formation(&noop_tourney, 1_100, &mut l, &mut rs, &mut ex, &mut or).verdict,
        FormationVerdict::RefusedNoOpWinner
    );

    // 3. Adversarial negative control: same actor lane refused.
    let adv = FormationPolicy::Leaf(FormationSpec::Adversarial {
        red_task: task("red", &["tests/sec.rs"], &[]),
        blue_task: task("blue", &["src/sec.rs"], &[]),
    });
    assert!(matches!(
        execute_formation(&adv, 1_100, &mut l, &mut rs, &mut ex, &mut or).verdict,
        FormationVerdict::RefusedSameActor { .. }
    ));

    // 4. Positive composite formation: Centurion -> Phalanx -> Adversarial (distinct lanes) -> Sieve
    let mut rs2 = routing(&[
        ("l1", "model-alpha", BillingClass::ApiCredit, 100),
        ("l2", "model-beta", BillingClass::ApiCredit, 200),
    ]);
    let mut l2 = BudgetLedger::new("GBP", BillingClass::ApiCredit, 5_000);
    let mut ex2 = AlternatingExec::ok();
    let mut or2 = ScriptOracle::green();

    // Verify heterogeneous tournament positive control
    ex2.drain_after_first = true;
    let good_tourney = FormationPolicy::Leaf(FormationSpec::Tournament {
        candidates: vec![task("t1", &["a.rs"], &[]), task("t2", &["a.rs"], &[])],
    });
    let tr = execute_formation(&good_tourney, 1_100, &mut l2, &mut rs2, &mut ex2, &mut or2);
    assert_eq!(tr.verdict, FormationVerdict::VerifiedYield);
    assert_eq!(tr.completed_tasks.len(), 1);

    // Composite: Phalanx -> Sieve
    let mut rs3 = routing(&[("l1", "model-alpha", BillingClass::ApiCredit, 100)]);
    let mut l3 = BudgetLedger::new("GBP", BillingClass::ApiCredit, 5_000);
    let mut ex3 = AlternatingExec::ok();
    let composite = FormationPolicy::Composite {
        name: "Centurion->Phalanx->Sieve".to_string(),
        steps: vec![
            FormationPolicy::Leaf(FormationSpec::Centurion {
                dag_tasks: vec![task("plan", &["spec.md"], &[])],
            }),
            FormationPolicy::Leaf(FormationSpec::Phalanx {
                tasks: vec![task("p1", &["a.rs"], &[]), task("p2", &["b.rs"], &[])],
            }),
            FormationPolicy::Leaf(FormationSpec::Sieve {
                task: task("sieve-1", &["tests/mut.rs"], &[]),
            }),
        ],
    };
    let cr = execute_formation(&composite, 1_100, &mut l3, &mut rs3, &mut ex3, &mut or2);
    assert_eq!(cr.verdict, FormationVerdict::VerifiedYield);
    assert_eq!(cr.children.len(), 3);
    assert_eq!(cr.dispatch_receipts.len(), 4);
}
