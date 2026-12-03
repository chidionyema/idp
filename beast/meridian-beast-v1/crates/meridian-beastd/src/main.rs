//! `meridian-beastd` — Unsleeping Sovereign Daemon & Optimus Self-Falsifier.

use ed25519_dalek::SigningKey;
use meridian_beast_core::{
    thinking, BeastDeny, BeastEngine, BeastReflex, BeastSignal, BillingClass, DomainBulkhead,
    DofLevel, LaneSlot, MerkleWal, ProcessClass, ResourceCapability, ResourceStatus, SovereignMark,
};
use serde_json::json;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;

fn serve_jsonl(mut beast: BeastEngine, wal_path: Option<PathBuf>) -> ExitCode {
    if let Some(ref path) = wal_path {
        match MerkleWal::load_jsonl(path) {
            Ok(loaded) => beast.wal = loaded,
            Err(err) => {
                eprintln!("meridian-beastd: REFUSED_TAMPERED_WAL: {err}");
                return ExitCode::from(3);
            }
        }
    }
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let raw = match line {
            Ok(s) => s,
            Err(_) => return ExitCode::from(1),
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let prev_len = beast.wal.len();
        let reflex = match serde_json::from_str::<serde_json::Value>(trimmed) {
            Ok(val) => {
                let now_utc = val.get("now_utc").and_then(|v| v.as_u64());
                let sig_val = val.get("signal").cloned();
                match (now_utc, sig_val) {
                    (Some(ts), Some(sv)) => match serde_json::from_value::<BeastSignal>(sv) {
                        Ok(signal) => beast.process_signal(ts, signal),
                        Err(err) => BeastReflex::RejectedFailClosed {
                            domain_id: "UNKNOWN".to_string(),
                            deny: BeastDeny::OffSchemaWorkerOutput {
                                detail: format!("INVALID_BEAST_SIGNAL:{err}"),
                            },
                        },
                    },
                    _ => BeastReflex::RejectedFailClosed {
                        domain_id: "UNKNOWN".to_string(),
                        deny: BeastDeny::OffSchemaWorkerOutput {
                            detail: "MISSING_NOW_UTC_OR_SIGNAL".to_string(),
                        },
                    },
                }
            }
            Err(err) => BeastReflex::RejectedFailClosed {
                domain_id: "UNKNOWN".to_string(),
                deny: BeastDeny::OffSchemaWorkerOutput {
                    detail: format!("INVALID_JSON_ENVELOPE:{err}"),
                },
            },
        };
        if let Some(ref path) = wal_path {
            if beast.wal.len() > prev_len {
                if let Some(entry) = beast.wal.last() {
                    if let Err(err) = MerkleWal::append_entry_to_file(entry, path) {
                        eprintln!("meridian-beastd: WAL_PERSIST_FAILED: {err}");
                        return ExitCode::from(4);
                    }
                }
            }
        }
        let receipt = json!({
            "wal_seq": beast.wal.len() as u64,
            "wal_head": beast.wal.head_hash(),
            "reflex": reflex,
        });
        if writeln!(stdout, "{receipt}").is_err() || stdout.flush().is_err() {
            return ExitCode::from(1);
        }
    }
    if beast.wal.verify_full_chain().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(2)
    }
}

fn make_mark(sk: &SigningKey, id: &str, domain: &str, bclass: BillingClass, max_cost: i64, r3: bool, ext: bool) -> SovereignMark {
    let mut m = SovereignMark {
        mark_id: id.to_string(),
        domain_id: domain.to_string(),
        actor_urn: "urn:aid:legion-worker-1".to_string(),
        process_class: ProcessClass::NonDeterministicWorker,
        billing_class: bclass,
        footprint_hash: "sha256:fp-001".to_string(),
        max_cost_minor_units: max_cost,
        currency: "GBP".to_string(),
        revocation_epoch: 1,
        lease_epoch: 1,
        expires_utc: 2_000,
        reads_ring3: r3,
        egresses_external: ext,
        issuer_pubkey_hex: String::new(),
        signature_hex: String::new(),
    };
    m.sign(sk);
    m
}

fn main() -> ExitCode {
    let issuer_sk = SigningKey::from_bytes(&[0x66; 32]);
    let issuer_pk = hex::encode(issuer_sk.verifying_key().to_bytes());

    let idp = DomainBulkhead::new(
        "idp-core",
        "GBP",
        BillingClass::ApiCredit,
        10_000,
        vec![
            LaneSlot { lane_id: "deepseek-api".to_string(), billing_class: BillingClass::ApiCredit, fit: true, p99_ms: 350 },
            LaneSlot { lane_id: "minimax-api".to_string(), billing_class: BillingClass::ApiCredit, fit: true, p99_ms: 480 },
            LaneSlot { lane_id: "claude-sub".to_string(), billing_class: BillingClass::MonthlySubscription, fit: true, p99_ms: 250 },
        ],
    );
    let prospector = DomainBulkhead::new(
        "prospector",
        "GBP",
        BillingClass::ApiCredit,
        5_000,
        vec![
            LaneSlot { lane_id: "deepseek-api".to_string(), billing_class: BillingClass::ApiCredit, fit: true, p99_ms: 350 },
        ],
    );

    let mut beast = BeastEngine::new(vec![issuer_pk], vec![idp, prospector]);
    beast.register_resource(ResourceCapability {
        id: "router-edge".to_string(),
        resource_class: "models".to_string(),
        status: ResourceStatus::Operational,
        mobilisable: true,
        authority_scope: "ci-secrets:cloudflare-router".to_string(),
        actuator: "https://llm.meridianlabs.cloud/v1/chat/completions".to_string(),
    });
    beast.register_resource(ResourceCapability {
        id: "live-state-edge".to_string(),
        resource_class: "infrastructure".to_string(),
        status: ResourceStatus::Operational,
        mobilisable: true,
        authority_scope: "ci-secrets:live-state-write-token".to_string(),
        actuator: "https://live.meridianlabs.cloud/event".to_string(),
    });
    beast.register_resource(ResourceCapability {
        id: "opaque-web-sessions".to_string(),
        resource_class: "web-agents".to_string(),
        status: ResourceStatus::Uncontrollable,
        mobilisable: false,
        authority_scope: "REFUSED:no-authorised-control-interface".to_string(),
        actuator: "none".to_string(),
    });

    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--serve-jsonl") {
        let wal_path = args
            .windows(2)
            .find(|w| w[0] == "--wal-path")
            .map(|w| PathBuf::from(&w[1]));
        return serve_jsonl(beast, wal_path);
    }

    // 1. Unmarked execution rejected immediately (No Mark, No Buy/Sell)
    let c1 = matches!(
        beast.process_signal(1_000, BeastSignal::RequestExecution {
            mark: None,
            instruction_id: "INS-0".to_string(),
            requested_lane: None,
            requested_cost_minor_units: 100,
            probe_url: None,
            touched_paths: vec![],
            worker_text: String::new(),
        }),
        BeastReflex::RejectedFailClosed { deny: BeastDeny::UnmarkedOrUntrustedActor, .. }
    );

    // 2. Cross-surface bypass freezes ONLY `prospector` bulkhead at L3
    let c2 = matches!(
        beast.process_signal(1_001, BeastSignal::CrossSurfaceBypassAttempt {
            domain_id: "prospector".to_string(),
            surface: "web-chat".to_string(),
            actor_urn: "urn:aid:rogue-tab".to_string(),
        }),
        BeastReflex::FreezeBulkheadL3AndFence { red_card: true, .. }
    );

    // 3. Frozen `prospector` denies work while `idp-core` keeps running unaffected (Bulkhead proof)
    let m_prosp = make_mark(&issuer_sk, "mk-p1", "prospector", BillingClass::ApiCredit, 500, false, false);
    let c3 = matches!(
        beast.process_signal(1_002, BeastSignal::RequestExecution {
            mark: Some(m_prosp),
            instruction_id: "INS-P1".to_string(),
            requested_lane: None,
            requested_cost_minor_units: 100,
            probe_url: Some("https://llm.meridianlabs.cloud/health".to_string()),
            touched_paths: vec![],
            worker_text: String::new(),
        }),
        BeastReflex::RejectedFailClosed { deny: BeastDeny::DomainBulkheadFrozenL3 { .. }, .. }
    );

    let m_idp = make_mark(&issuer_sk, "mk-i1", "idp-core", BillingClass::ApiCredit, 500, false, false);
    let c4 = matches!(
        beast.process_signal(1_003, BeastSignal::RequestExecution {
            mark: Some(m_idp),
            instruction_id: "INS-I1".to_string(),
            requested_lane: None,
            requested_cost_minor_units: 200,
            probe_url: Some("https://llm.meridianlabs.cloud/health".to_string()),
            touched_paths: vec!["crates/meridian-beast-core/src/lib.rs".to_string()],
            worker_text: "OPERATIONAL".to_string(),
        }),
        BeastReflex::Proceed { ref assigned_lane, .. } if assigned_lane == "deepseek-api"
    );

    // 4. Independent oracle settles INS-I1; WAL verifies 100% intact
    let c5 = matches!(
        beast.process_signal(1_004, BeastSignal::OracleSettlement {
            domain_id: "idp-core".to_string(),
            instruction_id: "INS-I1".to_string(),
            reservation_id: "INS-I1".to_string(),
            worker_urn: "urn:aid:legion-worker-1".to_string(),
            oracle_urn: "urn:aid:greenlane-oracle".to_string(),
            probe_url: "https://llm.meridianlabs.cloud/health".to_string(),
            actual_cost_minor_units: 140,
            rounds_passed: 3,
        }),
        BeastReflex::SettledOperationalYield { net_cost_minor_units: 140, yield_units: 1, .. }
    );

    let c6 = beast.wal.verify_full_chain().is_ok()
        && beast.domains.get("prospector").map(|d| d.dof_level == DofLevel::L3FrozenBulkhead).unwrap_or(false)
        && beast.domains.get("idp-core").map(|d| d.dof_level == DofLevel::L0FullLease && d.founder_interrupts == 0).unwrap_or(false);

    // 5. Mounted MITP Thinking-Packs pre-dispatch brain + S4 fail-closed + binary-schema grader
    let pd_spec = thinking::PreDispatchSpec {
        instruction_id: "INS-THINK-1".to_string(),
        task_summary: "bounded patch".to_string(),
        error_line: String::new(),
        allowed_paths: vec!["crates/meridian-beast-core/src/lib.rs".to_string()],
        scenario_input: thinking::ScenarioInput {
            effect_class: thinking::EffectClass::I,
            is_failure_event: false,
            is_architectural_design: false,
            simultaneous_failing_invariants: 1,
            previously_eradicated_recurrence: false,
            uncataloged_error: false,
            conformal_ambiguity_set_size: 1,
            host_disk_free_mb: 4000,
            host_swap_used_mb: 256,
            host_load_1m: 1.5,
        },
    };
    let c7 = match beast.pre_dispatch(1_005, "idp-core", &pd_spec, &[]) {
        Ok(plan) => {
            let reject_prose = beast
                .grade_worker_output(1_006, "idp-core", &plan, "BLOCKER: needs your seal")
                .is_err();
            let good_json = format!(
                r#"{{"decision_id":"{}","status":"PATCH_APPLIED","touched_files":["crates/meridian-beast-core/src/lib.rs"],"diff_sha256":"{}","falsifier_rc":0}}"#,
                plan.decision_id,
                "a".repeat(64)
            );
            let accept_good = beast
                .grade_worker_output(1_007, "idp-core", &plan, &good_json)
                .is_ok();
            reject_prose && accept_good && beast.wal.verify_full_chain().is_ok()
        }
        Err(_) => false,
    };

    // 6. Settlement falsification: nonexistent and replayed settlements MUST fail closed (yield == 1, never 3)
    let c8_ghost = matches!(
        beast.process_signal(1_008, BeastSignal::OracleSettlement {
            domain_id: "idp-core".to_string(),
            instruction_id: "INS-GHOST".to_string(),
            reservation_id: "INS-GHOST".to_string(),
            worker_urn: "urn:aid:legion-worker-1".to_string(),
            oracle_urn: "urn:aid:greenlane-oracle".to_string(),
            probe_url: "https://probe.example.test/health".to_string(),
            actual_cost_minor_units: 0,
            rounds_passed: 3,
        }),
        BeastReflex::RejectedFailClosed { deny: BeastDeny::UnknownReservation { .. }, .. }
    );
    let c8_replay = matches!(
        beast.process_signal(1_009, BeastSignal::OracleSettlement {
            domain_id: "idp-core".to_string(),
            instruction_id: "INS-I1".to_string(),
            reservation_id: "INS-I1".to_string(),
            worker_urn: "urn:aid:legion-worker-1".to_string(),
            oracle_urn: "urn:aid:greenlane-oracle".to_string(),
            probe_url: "https://probe.example.test/health".to_string(),
            actual_cost_minor_units: 0,
            rounds_passed: 3,
        }),
        BeastReflex::RejectedFailClosed { deny: BeastDeny::ReplaySettlementDetected { .. }, .. }
    );
    let c8 = c8_ghost
        && c8_replay
        && beast.domains.get("idp-core").map(|d| d.settled_yield_count == 1).unwrap_or(false)
        && beast.wal.verify_full_chain().is_ok();

    // 7. Universal resource mobilisation: operational dispatches actuator, opaque web session refused
    let c9_ok = matches!(
        beast.process_signal(1_010, BeastSignal::MobiliseResource {
            domain_id: "idp-core".to_string(),
            resource_id: "router-edge".to_string(),
            instruction_id: "INS-MOB-1".to_string(),
        }),
        BeastReflex::ActuatorDispatched { .. }
    );
    let c9_refused = matches!(
        beast.process_signal(1_011, BeastSignal::MobiliseResource {
            domain_id: "idp-core".to_string(),
            resource_id: "opaque-web-sessions".to_string(),
            instruction_id: "INS-MOB-2".to_string(),
        }),
        BeastReflex::RejectedFailClosed { deny: BeastDeny::UncontrollableResource { .. }, .. }
    );
    let c9 = c9_ok && c9_refused && beast.wal.verify_full_chain().is_ok();

    let ok = c1 && c2 && c3 && c4 && c5 && c6 && c7 && c8 && c9;
    println!("optimus.beast.sovereign_kernel_operational={}", if ok { 1 } else { 0 });
    if ok { ExitCode::SUCCESS } else { ExitCode::from(1) }
}
