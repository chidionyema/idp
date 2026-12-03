//! Unified `meridian` Binary — All 4 Core Engines Interconnected.
//!
//! Subcommands:
//!   - `meridian --optimus` : Executes full 4-engine interconnected canary + fault injection
//!                            (BudgetLedgerDO -> Battalion -> Legion Failover -> Greenlane 3/3 + Auto-Recovery)
//!                            and prints `optimus.estate.four_engines_interconnected=<0|1>`.
//!   - `meridian presubmit` : Validates SHIP-CONTRACT from stdin before merge (exit 0 or 2).

use ed25519_dalek::SigningKey;
use meridian_battalion::{qualify_pool, CandidateLaneSpec, GoldenMissionProber, ProbeOutcome};
use meridian_control::{
    identify_linear_dynamics, reconcile_observation, simulate_mpc_horizon, supervise_estate,
    AttentionDomainState, CbfConfig, ControlInput, DeliveryDomainState, Disturbance,
    EconomicsDomainState, EstateState, HostBarrierState, IntentDomainState, KnowledgeDomainState,
    WorkforceDomainState,
};
use meridian_greenlane::{
    parse_and_validate_contract_presubmit, settle_or_auto_recover, verify_presubmit_parity,
    BlackboxProbeRound, PresubmitError, ReleaseVerdict,
};
use meridian_ledger::{BillingClass, BudgetLedger, RoutingState};
use meridian_legion::{dispatch_with_failover, LaneExecutor, MissionRequest, WorkerExecResult};
use std::env;
use std::io::{self, Read};
use std::process::ExitCode;

struct CanaryProber;
impl GoldenMissionProber for CanaryProber {
    fn probe_lane(&self, lane: &CandidateLaneSpec) -> ProbeOutcome {
        match lane.lane_id.as_str() {
            "deepseek-api" => ProbeOutcome::GoldenPass { p99_ms: 380 },
            "minimax-api" => ProbeOutcome::GoldenPass { p99_ms: 520 },
            "glm-free" => ProbeOutcome::EmptyOrFailedPatch {
                p99_ms: 900,
                detail: "exit_2_empty_diff".to_string(),
            },
            "claude-sub" => ProbeOutcome::GoldenPass { p99_ms: 310 },
            _ => ProbeOutcome::SecretBoundary { http_status: 401 },
        }
    }
}

struct FailoverExecutor {
    injected_fault_fired: bool,
}
impl LaneExecutor for FailoverExecutor {
    fn execute(&mut self, lane_id: &str, _model: &str, _req: &MissionRequest) -> WorkerExecResult {
        if lane_id == "deepseek-api" && !self.injected_fault_fired {
            self.injected_fault_fired = true;
            return WorkerExecResult::Fault {
                reason: "INJECTED_HTTP_429_MID_FLIGHT".to_string(),
                drain_lane: true,
            };
        }
        WorkerExecResult::Success {
            patch_sha: "sha256:9f8e7d6c5b4a".to_string(),
            actual_cost_minor_units: 120,
        }
    }
}

fn run_four_engine_canary() -> ExitCode {
    let signer = SigningKey::from_bytes(&[0x77; 32]);
    let pk_hex = hex::encode(signer.verifying_key().to_bytes());

    // Engine 4: Linearizable BudgetLedger + RoutingState
    let mut ledger = BudgetLedger::new("GBP", BillingClass::ApiCredit, 1_000);
    let mut routing = RoutingState::new(vec![pk_hex]);

    // Engine 3a: Battalion qualifies heterogeneous pool & rejects empty-patch + 401 lanes
    let pool = vec![
        CandidateLaneSpec {
            lane_id: "deepseek-api".to_string(),
            provider: "deepseek".to_string(),
            model: "deepseek-chat".to_string(),
            secret_env: "SEED_DEEPSEEK_API_KEY".to_string(),
            billing_class: BillingClass::ApiCredit,
            ttl_secs: 43_200,
        },
        CandidateLaneSpec {
            lane_id: "minimax-api".to_string(),
            provider: "minimax".to_string(),
            model: "MiniMax-M3".to_string(),
            secret_env: "SEED_MINIMAX_API_KEY".to_string(),
            billing_class: BillingClass::ApiCredit,
            ttl_secs: 43_200,
        },
        CandidateLaneSpec {
            lane_id: "glm-free".to_string(),
            provider: "zhipu".to_string(),
            model: "glm-5".to_string(),
            secret_env: "SEED_ZAI_API_KEY".to_string(),
            billing_class: BillingClass::ApiCredit,
            ttl_secs: 43_200,
        },
        CandidateLaneSpec {
            lane_id: "claude-sub".to_string(),
            provider: "anthropic".to_string(),
            model: "claude-opus".to_string(),
            secret_env: "CLAUDE_SUB_OAUTH".to_string(),
            billing_class: BillingClass::MonthlySubscription,
            ttl_secs: 43_200,
        },
    ];
    let q = match qualify_pool(&pool, &CanaryProber, &signer, 1_000, &mut routing, None) {
        Ok(r) => r,
        Err(_) => {
            println!("optimus.estate.four_engines_interconnected=0");
            return ExitCode::from(1);
        }
    };
    let battalion_ok = q.fit_lanes.len() == 3 && q.unfit_lanes == vec!["glm-free".to_string()];

    // Engine 3b: Legion picks deepseek-api (lowest p99 in API_CREDIT), hits injected 429,
    //            refuses cross-class jump to faster claude-sub (MONTHLY_SUBSCRIPTION),
    //            and fails over cleanly to minimax-api (API_CREDIT) with zero double-spend.
    let req = MissionRequest {
        instruction_id: "INS-CANARY-01".to_string(),
        billing_class: BillingClass::ApiCredit,
        max_cost_minor_units: 300,
        currency: "GBP".to_string(),
        nonce_prefix: "canary-nonce".to_string(),
    };
    let mut exec = FailoverExecutor { injected_fault_fired: false };
    let legion_ok = match dispatch_with_failover(&req, 1_100, &mut ledger, &mut routing, &mut exec) {
        Ok(rcpt) => {
            rcpt.winning_lane_id == "minimax-api"
                && rcpt.failed_over_from == vec!["deepseek-api".to_string()]
                && ledger.spent_minor_units == 120
                && ledger.total_reserved() == 0
        }
        Err(_) => false,
    };

    // Engine 1 & 2: Greenlane presubmit rejects proxy URL + zero-delta + UNKNOWN, accepts real contract,
    //               verifies 3/3 blackbox probes, and auto-triggers dof-gate freeze + epoch bump on fault.
    let bad_proxy = matches!(
        parse_and_validate_contract_presubmit(
            "SHIP-CONTRACT\naccept: GET https://api.github.com/repos/chidionyema/idp/commits/main expect 200 within 30m\noptimus: a baseline=0 target=1\nfailure-classes: x\ndebug-pack: DBG-001\n"
        ),
        Err(PresubmitError::ProxyGreenSubstitution { .. })
    );
    let good_sc = parse_and_validate_contract_presubmit(
        "SHIP-CONTRACT\naccept: GET https://llm.meridianlabs.cloud/health expect 200 within 30m\noptimus: estate.four_engines_interconnected baseline=0 target=1\nfailure-classes: proxy-green-bypass,no-fit-lane\ndebug-pack: DBG-001\n",
    );
    let presubmit_ok = match good_sc {
        Ok(sc) => {
            let rejects_unknown = matches!(
                verify_presubmit_parity(&sc, "optimus.estate.four_engines_interconnected=UNKNOWN", true, &[("bin/legion-admit", 0o755)]),
                Err(PresubmitError::OptimusMeasureUnknown { .. })
            );
            let rejects_mode644 = matches!(
                verify_presubmit_parity(&sc, "optimus.estate.four_engines_interconnected=1", true, &[("bin/idp-estate-capacity", 0o644)]),
                Err(PresubmitError::NonExecutableBinScript { .. })
            );
            let accepts_good = verify_presubmit_parity(&sc, "optimus.estate.four_engines_interconnected=1", true, &[("bin/legion-admit", 0o755)]).is_ok();
            bad_proxy && rejects_unknown && rejects_mode644 && accepts_good
        }
        Err(_) => false,
    };

    let good_rounds = vec![
        BlackboxProbeRound { http_status: 200, zone_header: "zone-b-cloudflare-edge".to_string(), deployed_sha: "ea201e7".to_string(), latency_ms: 42 },
        BlackboxProbeRound { http_status: 200, zone_header: "zone-b-cloudflare-edge".to_string(), deployed_sha: "ea201e7".to_string(), latency_ms: 48 },
        BlackboxProbeRound { http_status: 200, zone_header: "zone-b-cloudflare-edge".to_string(), deployed_sha: "ea201e7".to_string(), latency_ms: 45 },
    ];
    let op_ok = matches!(
        settle_or_auto_recover("idp#8455", "ea201e7", "9b4d68d", 250, &good_rounds, &mut ledger),
        ReleaseVerdict::Operational { rounds_passed: 3, .. }
    );

    let bad_rounds = vec![
        BlackboxProbeRound { http_status: 525, zone_header: "origin-dead".to_string(), deployed_sha: "none".to_string(), latency_ms: 1200 },
        BlackboxProbeRound { http_status: 525, zone_header: "origin-dead".to_string(), deployed_sha: "none".to_string(), latency_ms: 1200 },
        BlackboxProbeRound { http_status: 525, zone_header: "origin-dead".to_string(), deployed_sha: "none".to_string(), latency_ms: 1200 },
    ];
    let rec_ok = matches!(
        settle_or_auto_recover("idp#8455", "ea201e7", "9b4d68d", 250, &bad_rounds, &mut ledger),
        ReleaseVerdict::AutoRecoveryTriggered(ref lease) if lease.dof_freeze_active && lease.new_revocation_epoch == 2
    );

    // Engine 7: Whole-Estate Control Theory Supervisor (CBF + Lyapunov + Queue rho<1 +
    //           Obligation Conservation + Kalman Divergence + System ID + MPC Rollout)
    let nominal_state = EstateState {
        intent: IntentDomainState {
            u_prev: 1,
            n_accepted: 1,
            s_settled: 1,
            c_cancelled: 0,
            u_actual: 1,
        },
        knowledge: KnowledgeDomainState {
            freshness_ratio: 0.98,
            blind_fraction: 0.0,
            contradiction_count: 0,
        },
        workforce: WorkforceDomainState {
            active_agents: 2,
            stagnant_agents: 0,
            fit_lanes: q.fit_lanes.len() as u32,
        },
        resources: HostBarrierState {
            disk_free_mb: 5000.0,
            disk_delta_mb_per_min: -50.0,
            swap_used_mb: 200.0,
            swap_delta_mb_per_min: 5.0,
            load_1m: 2.0,
            active_heavy_sessions: 1,
        },
        delivery: DeliveryDomainState {
            arrival_rate_per_hr: 4.0,
            certifier_service_rate_per_hr: 8.0,
            prev_defect_potential: 5.0,
            curr_defect_potential: 2.0,
            min_lyapunov_drop: 1.0,
        },
        economics: EconomicsDomainState {
            budget_remaining_minor: ledger.ceiling_minor_units - ledger.spent_minor_units,
            burn_rate_minor_per_hr: 120.0,
            billing_class_collisions: 0,
        },
        attention: AttentionDomainState {
            pending_founder_interrupts: 0,
            max_founder_interrupts: 3,
        },
        cloud_provider_count: 2,
    };
    let sup_ok = supervise_estate(&nominal_state, &CbfConfig::default()).overall_status == "SAFE";
    let obs_ok = reconcile_observation(0.5, 0.25, 1.0, 0.5, 0.0, 0.01, 0.2)
        .map(|r| r.epistemic_divergence && r.estimated_state < 0.05)
        .unwrap_or(false);
    let sysid_ok = identify_linear_dynamics(&[(0.0, 5000.0), (1.0, 4950.0), (2.0, 4900.0)])
        .map(|d| (d.slope_per_unit_t + 50.0).abs() < 1e-9)
        .unwrap_or(false);
    let mpc_ok = simulate_mpc_horizon(
        &nominal_state.resources,
        4.0,
        8.0,
        &ControlInput {
            disk_reclaim_mb_per_min: 0.0,
            swap_relief_mb_per_min: 0.0,
            arrival_throttle_fraction: 0.0,
            dt_minutes: 1.0,
        },
        &Disturbance {
            extra_disk_burn_mb_per_min: 0.0,
            extra_swap_growth_mb_per_min: 0.0,
            certifier_rate_multiplier: 1.0,
        },
        &CbfConfig::default(),
        5,
    )
    .map(|v| v.horizon_safe)
    .unwrap_or(false);
    let control_ok = sup_ok && obs_ok && sysid_ok && mpc_ok;

    let all_ok = battalion_ok && legion_ok && presubmit_ok && op_ok && rec_ok && control_ok;
    println!("optimus.estate.four_engines_interconnected={}", if all_ok { 1 } else { 0 });
    if all_ok { ExitCode::SUCCESS } else { ExitCode::from(1) }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    match args.get(1).map(String::as_str).unwrap_or("") {
        "--optimus" => run_four_engine_canary(),
        "control" => {
            let mut raw = String::new();
            if io::stdin().read_to_string(&mut raw).is_err() {
                return ExitCode::from(2);
            }
            match serde_json::from_str::<EstateState>(&raw) {
                Ok(state) => {
                    let decision = supervise_estate(&state, &CbfConfig::default());
                    if let Ok(j) = serde_json::to_string_pretty(&decision) {
                        println!("{j}");
                    }
                    match decision.overall_status.as_str() {
                        "SAFE" => ExitCode::SUCCESS,
                        "BLIND" => ExitCode::from(2),
                        _ => ExitCode::from(1),
                    }
                }
                Err(e) => {
                    eprintln!("BLIND: invalid EstateState JSON: {e}");
                    ExitCode::from(2)
                }
            }
        }
        "presubmit" => {
            let mut raw = String::new();
            if io::stdin().read_to_string(&mut raw).is_err() {
                return ExitCode::from(2);
            }
            match parse_and_validate_contract_presubmit(&raw) {
                Ok(sc) => {
                    if let Ok(j) = serde_json::to_string(&sc) {
                        println!("{j}");
                    }
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    if let Ok(j) = serde_json::to_string(&e) {
                        eprintln!("{j}");
                    }
                    ExitCode::from(2)
                }
            }
        }
        _ => {
            eprintln!("usage: meridian <--optimus|presubmit>");
            ExitCode::from(2)
        }
    }
}
