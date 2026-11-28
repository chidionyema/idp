//! Deterministic MITP Thinking-Packs Pre-Dispatch Brain mounted inside `meridian-beast-core`.
//!
//! Zero LLMs in the control path. Zero `.unwrap()` or `panic!()` in production code.
//! Every incoming task or CI failure passes through:
//!   1. `match_debug_pack` -- deterministic lookup against `docs/debugging-packs.json` rules.
//!   2. `classify_scenario` -- strict safety-precedence scenario classifier (`S1`..`S8`).
//!   3. `pre_dispatch_plan` -- validates exact file closure (`<=5` files, single subsystem, zero
//!      guarded paths), refuses LLM deliberation under `S4HostSurvivalCrisis`, and mints a
//!      bounded `PreDispatchContract` whose `footprint_hash` binds into `SovereignMark`.
//!   4. `PreToolUseGateway::evaluate_step` -- fail-closed step gate enforcing S4 LLM bypass,
//!      dependency closure, reproducer-before-patch, duplicate probe suppression, and bounds.
//!   5. `grade_worker_output` -- strict binary JSON schema enforcement stripping free-text
//!      commentary, blocker excuses, forbidden note paths, and out-of-closure edits.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

pub const MAX_PRE_DISPATCH_FILES: usize = 5;
pub const SINGLE_SHOT_MAX_TURNS: u32 = 1;
pub const SINGLE_SHOT_MAX_TOOL_CALLS: u32 = 6;

const GUARDED_PREFIXES: &[&str] = &[
    ".github/",
    ".githooks/",
    "crates/mitp-core/",
    "platform/policies/kyverno/",
];

const GUARDED_EXACT: &[&str] = &[
    "AGENTS.md",
    "catalog/dof-registry.json",
    "catalog/genesis-protocols.json",
    ".github/CODEOWNERS",
    "bin/idp-auth",
    "bin/idp-guarded-paths",
    "bin/idp-ci-guarded-paths",
];

const FORBIDDEN_NOTE_PREFIXES: &[&str] = &["docs/diagnoses/", "docs/notes/", ".growmos/"];
const FORBIDDEN_NOTE_SUBSTRINGS: &[&str] = &["handoff", "journal"];
const FORBIDDEN_TEXT_MARKERS: &[&str] = &[
    "blocker:",
    "outside this lane",
    "waiting on founder",
    "handed_off",
    "needs your seal",
    "cannot proceed",
    "human approval required",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EffectClass {
    R,
    I,
    C,
    P,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ThinkingPackId {
    TpRcaScm,
    TpBayesEig,
    TpFormalSmt,
    TpControlCbf,
    TpAgmFalsify,
    TpParetoMech,
    TpSearchMcts,
    TpConformalOod,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ScenarioClass {
    S1RoutineBounded,
    S2FirstFailureP0,
    S3CompoundMultiFault,
    S4HostSurvivalCrisis,
    S5RecurringRatchetBreach,
    S6HighRiskExternalPivot,
    S7AmbiguousUncataloged,
    S8ArchitecturalDesign,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EnforcementMode {
    PreActionGateAndAsyncCi,
    HardBlockingStateMachine,
    HardBlockingFleetPartition,
    AutonomicKernelReflex,
    SubsystemMergeFreeze,
    FailClosedPreAndPost3of3,
    BudgetedDiscoveryMode,
    ConceptionVaultQuarantine,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BoundingEnvelope {
    pub max_steps: u32,
    pub max_wall_sec: u64,
    pub max_cost_micro_usd: u64,
    pub max_depth: u32,
    pub min_net_voi: f64,
    pub max_attempts: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionConsumption {
    pub steps_used: u32,
    pub wall_sec_elapsed: u64,
    pub cost_micro_usd_used: u64,
    pub current_depth: u32,
    pub attempts_used: u32,
}

impl BoundingEnvelope {
    pub fn check_admissible(
        &self,
        used: &ExecutionConsumption,
        next_cost_micro: u64,
    ) -> Result<(), String> {
        if used.steps_used >= self.max_steps {
            return Err(format!(
                "ERR_STEP_BOUND_EXCEEDED: steps_used={} >= max_steps={}",
                used.steps_used, self.max_steps
            ));
        }
        if used.wall_sec_elapsed >= self.max_wall_sec {
            return Err(format!(
                "ERR_WALL_BOUND_EXCEEDED: wall_sec={} >= max_wall_sec={}",
                used.wall_sec_elapsed, self.max_wall_sec
            ));
        }
        if used.cost_micro_usd_used.saturating_add(next_cost_micro) > self.max_cost_micro_usd {
            return Err(format!(
                "ERR_COST_BOUND_EXCEEDED: projected={} > max_cost_micro_usd={}",
                used.cost_micro_usd_used.saturating_add(next_cost_micro),
                self.max_cost_micro_usd
            ));
        }
        if used.current_depth > self.max_depth {
            return Err(format!(
                "ERR_DEPTH_BOUND_EXCEEDED: depth={} > max_depth={}",
                used.current_depth, self.max_depth
            ));
        }
        if used.attempts_used >= self.max_attempts {
            return Err(format!(
                "ERR_ATTEMPT_BOUND_EXCEEDED: attempts={} >= max_attempts={}",
                used.attempts_used, self.max_attempts
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScenarioInput {
    pub effect_class: EffectClass,
    pub is_failure_event: bool,
    pub is_architectural_design: bool,
    pub simultaneous_failing_invariants: u32,
    pub previously_eradicated_recurrence: bool,
    pub uncataloged_error: bool,
    pub conformal_ambiguity_set_size: u32,
    pub host_disk_free_mb: i64,
    pub host_swap_used_mb: i64,
    pub host_load_1m: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReasoningContract {
    pub scenario: ScenarioClass,
    pub mandatory_packs: Vec<ThinkingPackId>,
    pub bounds: BoundingEnvelope,
    pub enforcement_mode: EnforcementMode,
    pub require_reproducer_before_mutation: bool,
    pub llm_deliberation_bypassed: bool,
}

pub fn classify_scenario(input: &ScenarioInput) -> ReasoningContract {
    if input.host_disk_free_mb < 1500
        || input.host_swap_used_mb > 1500
        || input.host_load_1m > 8.0
    {
        return ReasoningContract {
            scenario: ScenarioClass::S4HostSurvivalCrisis,
            mandatory_packs: vec![ThinkingPackId::TpControlCbf, ThinkingPackId::TpParetoMech],
            bounds: BoundingEnvelope {
                max_steps: 3,
                max_wall_sec: 30,
                max_cost_micro_usd: 50_000,
                max_depth: 1,
                min_net_voi: 0.0,
                max_attempts: 1,
            },
            enforcement_mode: EnforcementMode::AutonomicKernelReflex,
            require_reproducer_before_mutation: false,
            llm_deliberation_bypassed: true,
        };
    }

    if input.previously_eradicated_recurrence {
        return ReasoningContract {
            scenario: ScenarioClass::S5RecurringRatchetBreach,
            mandatory_packs: vec![
                ThinkingPackId::TpRcaScm,
                ThinkingPackId::TpFormalSmt,
                ThinkingPackId::TpConformalOod,
                ThinkingPackId::TpAgmFalsify,
            ],
            bounds: BoundingEnvelope {
                max_steps: 6,
                max_wall_sec: 120,
                max_cost_micro_usd: 1_500_000,
                max_depth: 4,
                min_net_voi: 0.01,
                max_attempts: 2,
            },
            enforcement_mode: EnforcementMode::SubsystemMergeFreeze,
            require_reproducer_before_mutation: true,
            llm_deliberation_bypassed: false,
        };
    }

    if input.simultaneous_failing_invariants >= 2 {
        return ReasoningContract {
            scenario: ScenarioClass::S3CompoundMultiFault,
            mandatory_packs: vec![
                ThinkingPackId::TpRcaScm,
                ThinkingPackId::TpFormalSmt,
                ThinkingPackId::TpControlCbf,
                ThinkingPackId::TpAgmFalsify,
            ],
            bounds: BoundingEnvelope {
                max_steps: 8,
                max_wall_sec: 90,
                max_cost_micro_usd: 1_000_000,
                max_depth: 4,
                min_net_voi: 0.01,
                max_attempts: 3,
            },
            enforcement_mode: EnforcementMode::HardBlockingFleetPartition,
            require_reproducer_before_mutation: true,
            llm_deliberation_bypassed: false,
        };
    }

    if matches!(input.effect_class, EffectClass::C | EffectClass::P) {
        return ReasoningContract {
            scenario: ScenarioClass::S6HighRiskExternalPivot,
            mandatory_packs: vec![
                ThinkingPackId::TpFormalSmt,
                ThinkingPackId::TpParetoMech,
                ThinkingPackId::TpConformalOod,
            ],
            bounds: BoundingEnvelope {
                max_steps: 5,
                max_wall_sec: 90,
                max_cost_micro_usd: 750_000,
                max_depth: 3,
                min_net_voi: 0.01,
                max_attempts: 2,
            },
            enforcement_mode: EnforcementMode::FailClosedPreAndPost3of3,
            require_reproducer_before_mutation: false,
            llm_deliberation_bypassed: false,
        };
    }

    if input.uncataloged_error || input.conformal_ambiguity_set_size >= 3 {
        return ReasoningContract {
            scenario: ScenarioClass::S7AmbiguousUncataloged,
            mandatory_packs: vec![
                ThinkingPackId::TpConformalOod,
                ThinkingPackId::TpBayesEig,
                ThinkingPackId::TpAgmFalsify,
            ],
            bounds: BoundingEnvelope {
                max_steps: 6,
                max_wall_sec: 120,
                max_cost_micro_usd: 800_000,
                max_depth: 3,
                min_net_voi: 0.02,
                max_attempts: 2,
            },
            enforcement_mode: EnforcementMode::BudgetedDiscoveryMode,
            require_reproducer_before_mutation: true,
            llm_deliberation_bypassed: false,
        };
    }

    if input.is_failure_event {
        return ReasoningContract {
            scenario: ScenarioClass::S2FirstFailureP0,
            mandatory_packs: vec![
                ThinkingPackId::TpRcaScm,
                ThinkingPackId::TpBayesEig,
                ThinkingPackId::TpAgmFalsify,
            ],
            bounds: BoundingEnvelope {
                max_steps: 6,
                max_wall_sec: 90,
                max_cost_micro_usd: 500_000,
                max_depth: 3,
                min_net_voi: 0.01,
                max_attempts: 2,
            },
            enforcement_mode: EnforcementMode::HardBlockingStateMachine,
            require_reproducer_before_mutation: true,
            llm_deliberation_bypassed: false,
        };
    }

    if input.is_architectural_design {
        return ReasoningContract {
            scenario: ScenarioClass::S8ArchitecturalDesign,
            mandatory_packs: vec![ThinkingPackId::TpFormalSmt, ThinkingPackId::TpParetoMech],
            bounds: BoundingEnvelope {
                max_steps: 5,
                max_wall_sec: 120,
                max_cost_micro_usd: 500_000,
                max_depth: 2,
                min_net_voi: 0.0,
                max_attempts: 2,
            },
            enforcement_mode: EnforcementMode::ConceptionVaultQuarantine,
            require_reproducer_before_mutation: false,
            llm_deliberation_bypassed: false,
        };
    }

    ReasoningContract {
        scenario: ScenarioClass::S1RoutineBounded,
        mandatory_packs: vec![ThinkingPackId::TpFormalSmt],
        bounds: BoundingEnvelope {
            max_steps: SINGLE_SHOT_MAX_TOOL_CALLS,
            max_wall_sec: 120,
            max_cost_micro_usd: 250_000,
            max_depth: 2,
            min_net_voi: 0.0,
            max_attempts: 1,
        },
        enforcement_mode: EnforcementMode::PreActionGateAndAsyncCi,
        require_reproducer_before_mutation: false,
        llm_deliberation_bypassed: false,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HostBarrierState {
    pub disk_free_mb: f64,
    pub disk_delta_mb_per_min: f64,
    pub swap_used_mb: f64,
    pub swap_delta_mb_per_min: f64,
    pub load_1m: f64,
    pub active_heavy_sessions: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CbfConfig {
    pub disk_floor_mb: f64,
    pub swap_ceiling_mb: f64,
    pub load_ceiling: f64,
    pub alpha: f64,
}

impl Default for CbfConfig {
    fn default() -> Self {
        Self {
            disk_floor_mb: 1500.0,
            swap_ceiling_mb: 1500.0,
            load_ceiling: 8.0,
            alpha: 0.5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CbfVerdict {
    pub safe_for_local_heavy_work: bool,
    pub h_disk: f64,
    pub h_swap: f64,
    pub required_reflex: String,
}

pub fn evaluate_cbf(host: &HostBarrierState, cfg: &CbfConfig) -> CbfVerdict {
    let h_disk = host.disk_free_mb - cfg.disk_floor_mb;
    let h_swap = cfg.swap_ceiling_mb - host.swap_used_mb;
    let disk_margin = host.disk_delta_mb_per_min + cfg.alpha * h_disk;
    let swap_margin = (-host.swap_delta_mb_per_min) + cfg.alpha * h_swap;

    let safe = h_disk >= 0.0
        && h_swap >= 0.0
        && disk_margin >= 0.0
        && swap_margin >= 0.0
        && host.load_1m <= cfg.load_ceiling;

    let required_reflex = if h_disk < 0.0 || disk_margin < 0.0 {
        "RECLAIM_DISK_AND_OFFLOAD_CI".to_string()
    } else if h_swap < 0.0 || swap_margin < 0.0 {
        "SHED_MEMORY_AND_OFFLOAD_CI".to_string()
    } else if host.load_1m > cfg.load_ceiling {
        "THROTTLE_CONCURRENCY_OFFLOAD_CI".to_string()
    } else {
        "NONE".to_string()
    };

    CbfVerdict {
        safe_for_local_heavy_work: safe,
        h_disk,
        h_swap,
        required_reflex,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolStepProposal {
    pub tool_name: String,
    pub target_resource: String,
    pub is_mutating: bool,
    pub is_local_heavy_build: bool,
    pub is_zero_disk_coordination_or_repair: bool,
    pub estimated_cost_micro_usd: u64,
    pub expected_net_voi: f64,
    pub reproducer_verified: bool,
    pub target_in_dependency_closure: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum StepAction {
    AllowExecute,
    AllowZeroDiskReflex,
    RefuseRetryOrReroute,
    OffloadToCloudCi,
    TransitionToActionStopProbing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GatewayDecision {
    pub action: StepAction,
    pub error_code: String,
    pub detail: String,
}

pub struct PreToolUseGateway;

impl PreToolUseGateway {
    pub fn evaluate_step(
        contract: &ReasoningContract,
        consumption: &ExecutionConsumption,
        host: &HostBarrierState,
        cbf_cfg: &CbfConfig,
        seen_probe_keys: &BTreeSet<String>,
        proposal: &ToolStepProposal,
    ) -> GatewayDecision {
        // Explicit zero-disk host survival repair (e.g. disk-reclaim) never deadlocks.
        if proposal.is_zero_disk_coordination_or_repair {
            return GatewayDecision {
                action: StepAction::AllowZeroDiskReflex,
                error_code: "OK_ZERO_DISK_BYPASS".to_string(),
                detail: "Zero-disk self-repair exempted from local barrier deadlock.".to_string(),
            };
        }

        // Fail closed under S4 Host Survival Crisis: LLM deliberation is bypassed, never fail-open.
        if contract.llm_deliberation_bypassed {
            return GatewayDecision {
                action: StepAction::OffloadToCloudCi,
                error_code: "ERR_S4_HOST_CRISIS_LLM_BYPASSED".to_string(),
                detail: "S4 Host Survival Crisis forbids LLM tool steps; run zero-disk reflex or offload to Cloud CI.".to_string(),
            };
        }

        let cbf = evaluate_cbf(host, cbf_cfg);
        if proposal.is_local_heavy_build && !cbf.safe_for_local_heavy_work {
            return GatewayDecision {
                action: StepAction::OffloadToCloudCi,
                error_code: "ERR_CBF_OFFLOAD_CLOUD_CI".to_string(),
                detail: format!(
                    "CBF reflex={} (h_disk={:.1}MB, h_swap={:.1}MB); offload build/test to CI.",
                    cbf.required_reflex, cbf.h_disk, cbf.h_swap
                ),
            };
        }

        if let Err(err) = contract
            .bounds
            .check_admissible(consumption, proposal.estimated_cost_micro_usd)
        {
            return GatewayDecision {
                action: StepAction::RefuseRetryOrReroute,
                error_code: err
                    .split(':')
                    .next()
                    .unwrap_or("ERR_BOUND_EXCEEDED")
                    .to_string(),
                detail: err,
            };
        }

        if proposal.is_mutating && !proposal.target_in_dependency_closure {
            return GatewayDecision {
                action: StepAction::RefuseRetryOrReroute,
                error_code: "ERR_OUT_OF_CLOSURE_MUTATION".to_string(),
                detail: format!(
                    "Mutating target '{}' is outside declared PreDispatchContract dependency closure.",
                    proposal.target_resource
                ),
            };
        }

        if proposal.is_mutating
            && contract.require_reproducer_before_mutation
            && !proposal.reproducer_verified
        {
            return GatewayDecision {
                action: StepAction::RefuseRetryOrReroute,
                error_code: "ERR_SPECULATIVE_PATCH_BEFORE_REPRO".to_string(),
                detail: format!(
                    "Scenario {:?} forbids mutating '{}' before deterministic failing reproducer is verified.",
                    contract.scenario, proposal.target_resource
                ),
            };
        }

        if !proposal.is_mutating {
            let probe_key = format!("{}:{}", proposal.tool_name, proposal.target_resource);
            if seen_probe_keys.contains(&probe_key) {
                return GatewayDecision {
                    action: StepAction::RefuseRetryOrReroute,
                    error_code: "ERR_ZERO_EIG_DUPLICATE_PROBE".to_string(),
                    detail: format!("Probe '{probe_key}' already executed; EIG = 0."),
                };
            }
            if proposal.expected_net_voi <= contract.bounds.min_net_voi
                && contract.bounds.min_net_voi > 0.0
            {
                return GatewayDecision {
                    action: StepAction::TransitionToActionStopProbing,
                    error_code: "STOP_PROBING_VOI_FLOOR".to_string(),
                    detail: format!(
                        "Net VOI {:.4} <= floor {:.4}; stop probing and execute deterministic action.",
                        proposal.expected_net_voi, contract.bounds.min_net_voi
                    ),
                };
            }
        }

        GatewayDecision {
            action: StepAction::AllowExecute,
            error_code: "OK".to_string(),
            detail: format!(
                "Admitted under {:?} ({:?}).",
                contract.scenario, contract.enforcement_mode
            ),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DebugPackRule {
    pub id: String,
    pub symptom: String,
    pub cause: String,
    pub falsifier: String,
    pub remedy: String,
}

pub fn match_debug_pack<'a>(
    symptom_text: &str,
    rules: &'a [DebugPackRule],
) -> Option<&'a DebugPackRule> {
    let hay = symptom_text.to_ascii_lowercase();
    let mut best: Option<(usize, &'a DebugPackRule)> = None;
    for rule in rules {
        let id_low = rule.id.to_ascii_lowercase();
        let sym_low = rule.symptom.to_ascii_lowercase();
        let mut score = 0usize;
        if !id_low.is_empty() && hay.contains(&id_low) {
            score += 100;
        }
        if sym_low.len() >= 8 && hay.contains(&sym_low) {
            score += 50;
        }
        if score >= 50 {
            if let Some((best_score, _)) = best {
                if score > best_score {
                    best = Some((score, rule));
                }
            } else {
                best = Some((score, rule));
            }
        }
    }
    best.map(|(_, r)| r)
}

pub fn normalize_rel_path(raw: &str) -> String {
    let mut p = raw.trim().replace('\\', "/");
    while let Some(stripped) = p.strip_prefix("./") {
        p = stripped.to_string();
    }
    p
}

pub fn validate_exact_scope(paths: &[String]) -> Result<Vec<String>, String> {
    let mut cleaned: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for raw in paths {
        let p = normalize_rel_path(raw);
        if p.is_empty() {
            continue;
        }
        if p.starts_with('/')
            || p.contains('*')
            || p.contains('?')
            || p.contains('[')
            || p.contains(']')
            || p.contains('{')
            || p.contains('}')
            || p.split('/').any(|seg| seg == "..")
        {
            return Err(format!("ERR_SCOPE_NOT_EXACT:{p}"));
        }
        if GUARDED_EXACT.contains(&p.as_str())
            || GUARDED_PREFIXES.iter().any(|pref| p.starts_with(pref))
        {
            return Err(format!("ERR_GUARDED_PATH:{p}"));
        }
        let low = p.to_ascii_lowercase();
        if FORBIDDEN_NOTE_PREFIXES.iter().any(|pref| low.starts_with(pref))
            || FORBIDDEN_NOTE_SUBSTRINGS.iter().any(|sub| low.contains(sub))
        {
            return Err(format!("ERR_FORBIDDEN_NOTE_PATH:{p}"));
        }
        if seen.insert(p.clone()) {
            cleaned.push(p);
        }
    }
    if cleaned.is_empty() {
        return Err("ERR_SCOPE_EMPTY".to_string());
    }
    if cleaned.len() > MAX_PRE_DISPATCH_FILES {
        return Err(format!(
            "ERR_SCOPE_LIMIT:{}>{}",
            cleaned.len(),
            MAX_PRE_DISPATCH_FILES
        ));
    }
    let mut subsystems: BTreeSet<String> = BTreeSet::new();
    for p in &cleaned {
        if !p.starts_with("tests/") {
            let sub = p.split('/').next().unwrap_or("").to_string();
            subsystems.insert(sub);
        }
    }
    if subsystems.len() > 1 {
        return Err(format!("ERR_CROSS_SUBSYSTEM:{subsystems:?}"));
    }
    cleaned.sort();
    Ok(cleaned)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PreDispatchSpec {
    pub instruction_id: String,
    pub task_summary: String,
    pub error_line: String,
    pub allowed_paths: Vec<String>,
    pub scenario_input: ScenarioInput,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PreDispatchContract {
    pub decision_id: String,
    pub instruction_id: String,
    pub contract: ReasoningContract,
    pub allowed_paths: Vec<String>,
    pub matched_debug_pack_id: Option<String>,
    pub footprint_hash: String,
    pub max_turns: u32,
    pub max_tool_calls: u32,
}

pub fn pre_dispatch_plan(
    spec: &PreDispatchSpec,
    rules: &[DebugPackRule],
) -> Result<PreDispatchContract, String> {
    if spec.instruction_id.trim().is_empty() {
        return Err("ERR_MISSING_INSTRUCTION_ID".to_string());
    }
    let allowed_paths = validate_exact_scope(&spec.allowed_paths)?;
    let contract = classify_scenario(&spec.scenario_input);
    if contract.llm_deliberation_bypassed {
        return Err("ERR_S4_HOST_CRISIS_LLM_BYPASSED".to_string());
    }
    let combined = format!("{}\n{}", spec.task_summary, spec.error_line);
    let matched = match_debug_pack(&combined, rules).map(|r| r.id.clone());

    let mut fp_hasher = Sha256::new();
    fp_hasher.update(spec.instruction_id.as_bytes());
    fp_hasher.update(b"|");
    fp_hasher.update(allowed_paths.join(",").as_bytes());
    let fp_hex = hex::encode(fp_hasher.finalize());
    let footprint_hash = format!("sha256:{fp_hex}");

    let mut dec_hasher = Sha256::new();
    dec_hasher.update(format!("DEC|{}|{footprint_hash}|{:?}", spec.instruction_id, contract.scenario).as_bytes());
    let dec_hex = hex::encode(dec_hasher.finalize());
    let decision_id = format!("DEC-{}", &dec_hex[..16]);

    Ok(PreDispatchContract {
        decision_id,
        instruction_id: spec.instruction_id.clone(),
        contract,
        allowed_paths,
        matched_debug_pack_id: matched,
        footprint_hash,
        max_turns: SINGLE_SHOT_MAX_TURNS,
        max_tool_calls: SINGLE_SHOT_MAX_TOOL_CALLS,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerOutputEnvelope {
    pub decision_id: String,
    pub status: String,
    pub touched_files: Vec<String>,
    pub diff_sha256: String,
    pub falsifier_rc: i32,
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn grade_worker_output(
    raw_output: &str,
    contract: &PreDispatchContract,
) -> Result<WorkerOutputEnvelope, String> {
    let trimmed = raw_output.trim();
    if trimmed.is_empty() {
        return Err("ERR_EMPTY_WORKER_OUTPUT".to_string());
    }
    let low = trimmed.to_ascii_lowercase();
    for bad in FORBIDDEN_TEXT_MARKERS {
        if low.contains(bad) {
            return Err(format!("ERR_FORBIDDEN_BLOCKER_EXCUSE:{bad}"));
        }
    }
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return Err("ERR_OFF_SCHEMA_PROSE_COMMENTARY".to_string());
    }
    let env: WorkerOutputEnvelope =
        serde_json::from_str(trimmed).map_err(|e| format!("ERR_OFF_SCHEMA_INVALID_JSON:{e}"))?;
    if env.decision_id != contract.decision_id {
        return Err("ERR_DECISION_ID_MISMATCH".to_string());
    }
    if env.status != "PATCH_APPLIED" && env.status != "VERIFIED_NOOP" {
        return Err(format!("ERR_INVALID_STATUS:{}", env.status));
    }
    if env.status == "PATCH_APPLIED" && !is_hex64(&env.diff_sha256) {
        return Err("ERR_INVALID_DIFF_SHA256".to_string());
    }
    if env.falsifier_rc != 0 {
        return Err(format!("ERR_FALSIFIER_FAILED:rc={}", env.falsifier_rc));
    }
    let allowed: BTreeSet<String> = contract
        .allowed_paths
        .iter()
        .map(|p| normalize_rel_path(p))
        .collect();
    for touched in &env.touched_files {
        let norm = normalize_rel_path(touched);
        let tlow = norm.to_ascii_lowercase();
        if FORBIDDEN_NOTE_PREFIXES.iter().any(|pref| tlow.starts_with(pref))
            || FORBIDDEN_NOTE_SUBSTRINGS.iter().any(|sub| tlow.contains(sub))
        {
            return Err(format!("ERR_FORBIDDEN_NOTE_PATH:{touched}"));
        }
        if !allowed.contains(&norm) {
            return Err(format!("ERR_OUT_OF_CLOSURE_OUTPUT:{touched}"));
        }
    }
    Ok(env)
}
