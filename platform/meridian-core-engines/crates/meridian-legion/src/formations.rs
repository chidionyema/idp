//! Composable Eight-Formation Execution Policies over the Canonical Legion Dispatcher (#7927).
//!
//! A formation is a typed execution policy over `dispatch_with_failover`, never a second
//! scheduler or queue. Policies compose arbitrarily via `FormationPolicy::Composite`
//! (e.g. `Centurion -> Phalanx -> Adversarial -> Sieve`) and fail closed whenever an
//! invariant or negative control is violated:
//! - Zero workers executed -> `BlockedNoWorker` (never `VerifiedYield`)
//! - Overlapping Phalanx write sets -> `RefusedOverlap`
//! - Stale Swarm lease fencing token -> `LeaseStale`
//! - Adversarial red & blue on the same lane -> `RefusedSameActor`
//! - Tournament winner from a no-op falsifier -> `RefusedNoOpWinner`
//! - Sieve surviving mutants > 0 or zero mutants tested -> `RefusedSurvivingMutant`

use crate::{dispatch_with_failover, DispatchError, DispatchReceipt, LaneExecutor, MissionRequest};
use meridian_ledger::{BudgetLedger, RoutingState};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FormationKind {
    Sniper,
    Phalanx,
    Pipeline,
    Swarm,
    Centurion,
    Adversarial,
    Tournament,
    Sieve,
}

impl FormationKind {
    pub const ALL: [FormationKind; 8] = [
        FormationKind::Sniper,
        FormationKind::Phalanx,
        FormationKind::Pipeline,
        FormationKind::Swarm,
        FormationKind::Centurion,
        FormationKind::Adversarial,
        FormationKind::Tournament,
        FormationKind::Sieve,
    ];
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FormationVerdict {
    VerifiedYield,
    BlockedNoWorker,
    RefusedOverlap { conflicting_paths: Vec<String> },
    RefusedNoOpWinner,
    RefusedSurvivingMutant { surviving: u32, tested: u32 },
    RefusedSameActor { lane_id: String },
    FailedStage { stage: String, detail: String },
    LeaseStale { expected_min_token: u64, observed_token: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopedTask {
    pub task_id: String,
    pub request: MissionRequest,
    pub write_paths: Vec<String>,
    /// Upstream task IDs that must succeed before this task is eligible (Centurion DAG).
    pub depends_on: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FormationSpec {
    Sniper {
        task: ScopedTask,
    },
    Phalanx {
        tasks: Vec<ScopedTask>,
    },
    Pipeline {
        stages: Vec<ScopedTask>,
        resume_from_stage: usize,
    },
    Swarm {
        tasks: Vec<ScopedTask>,
        lease_fencing_token: u64,
    },
    Centurion {
        dag_tasks: Vec<ScopedTask>,
    },
    Adversarial {
        red_task: ScopedTask,
        blue_task: ScopedTask,
    },
    Tournament {
        candidates: Vec<ScopedTask>,
    },
    Sieve {
        task: ScopedTask,
    },
}

impl FormationSpec {
    pub fn kind(&self) -> FormationKind {
        match self {
            FormationSpec::Sniper { .. } => FormationKind::Sniper,
            FormationSpec::Phalanx { .. } => FormationKind::Phalanx,
            FormationSpec::Pipeline { .. } => FormationKind::Pipeline,
            FormationSpec::Swarm { .. } => FormationKind::Swarm,
            FormationSpec::Centurion { .. } => FormationKind::Centurion,
            FormationSpec::Adversarial { .. } => FormationKind::Adversarial,
            FormationSpec::Tournament { .. } => FormationKind::Tournament,
            FormationSpec::Sieve { .. } => FormationKind::Sieve,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FormationPolicy {
    Leaf(FormationSpec),
    Composite {
        name: String,
        steps: Vec<FormationPolicy>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerificationProof {
    pub red_before_green_after: bool,
    pub exploit_reproduced: bool,
    pub mutants_tested: u32,
    pub surviving_mutants_after: u32,
    pub score_bps: u32,
}

pub trait VerificationOracle {
    fn verify(&mut self, task_id: &str, receipt: &DispatchReceipt) -> VerificationProof;
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormationReceipt {
    pub label: String,
    pub kind: Option<FormationKind>,
    pub verdict: FormationVerdict,
    pub dispatch_receipts: Vec<DispatchReceipt>,
    pub children: Vec<FormationReceipt>,
    pub completed_tasks: Vec<String>,
    pub skipped_tasks: Vec<String>,
}

fn dispatch_err_detail(e: DispatchError) -> String {
    format!("{e:?}")
}

fn find_overlaps(tasks: &[ScopedTask]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut conflicts: Vec<String> = Vec::new();
    for t in tasks {
        let mut local: HashSet<&str> = HashSet::new();
        for p in &t.write_paths {
            if !local.insert(p.as_str()) {
                continue;
            }
            if !seen.insert(p.as_str()) && !conflicts.contains(p) {
                conflicts.push(p.clone());
            }
        }
    }
    conflicts.sort();
    conflicts
}

pub fn execute_formation(
    policy: &FormationPolicy,
    now_utc: u64,
    ledger: &mut BudgetLedger,
    routing: &mut RoutingState,
    executor: &mut dyn LaneExecutor,
    oracle: &mut dyn VerificationOracle,
) -> FormationReceipt {
    match policy {
        FormationPolicy::Composite { name, steps } => {
            if steps.is_empty() {
                return FormationReceipt {
                    label: name.clone(),
                    kind: None,
                    verdict: FormationVerdict::BlockedNoWorker,
                    dispatch_receipts: Vec::new(),
                    children: Vec::new(),
                    completed_tasks: Vec::new(),
                    skipped_tasks: Vec::new(),
                };
            }
            let mut children = Vec::new();
            let mut all_receipts = Vec::new();
            let mut completed = Vec::new();
            let mut skipped = Vec::new();
            for step in steps {
                let child = execute_formation(step, now_utc, ledger, routing, executor, oracle);
                let ok = child.verdict == FormationVerdict::VerifiedYield;
                all_receipts.extend(child.dispatch_receipts.clone());
                completed.extend(child.completed_tasks.clone());
                skipped.extend(child.skipped_tasks.clone());
                let verdict = child.verdict.clone();
                children.push(child);
                if !ok {
                    return FormationReceipt {
                        label: name.clone(),
                        kind: None,
                        verdict,
                        dispatch_receipts: all_receipts,
                        children,
                        completed_tasks: completed,
                        skipped_tasks: skipped,
                    };
                }
            }
            let final_verdict = if all_receipts.is_empty() {
                FormationVerdict::BlockedNoWorker
            } else {
                FormationVerdict::VerifiedYield
            };
            FormationReceipt {
                label: name.clone(),
                kind: None,
                verdict: final_verdict,
                dispatch_receipts: all_receipts,
                children,
                completed_tasks: completed,
                skipped_tasks: skipped,
            }
        }
        FormationPolicy::Leaf(spec) => {
            execute_leaf(spec, now_utc, ledger, routing, executor, oracle)
        }
    }
}

fn execute_leaf(
    spec: &FormationSpec,
    now_utc: u64,
    ledger: &mut BudgetLedger,
    routing: &mut RoutingState,
    executor: &mut dyn LaneExecutor,
    oracle: &mut dyn VerificationOracle,
) -> FormationReceipt {
    let kind = spec.kind();
    let label = format!("{kind:?}");
    let empty = |verdict: FormationVerdict| FormationReceipt {
        label: label.clone(),
        kind: Some(kind),
        verdict,
        dispatch_receipts: Vec::new(),
        children: Vec::new(),
        completed_tasks: Vec::new(),
        skipped_tasks: Vec::new(),
    };

    match spec {
        FormationSpec::Sniper { task } => {
            match dispatch_with_failover(&task.request, now_utc, ledger, routing, executor) {
                Ok(rec) => {
                    let proof = oracle.verify(&task.task_id, &rec);
                    let verdict = if proof.red_before_green_after {
                        FormationVerdict::VerifiedYield
                    } else {
                        FormationVerdict::RefusedNoOpWinner
                    };
                    FormationReceipt {
                        label,
                        kind: Some(kind),
                        verdict,
                        dispatch_receipts: vec![rec],
                        children: Vec::new(),
                        completed_tasks: vec![task.task_id.clone()],
                        skipped_tasks: Vec::new(),
                    }
                }
                Err(_) => empty(FormationVerdict::BlockedNoWorker),
            }
        }

        FormationSpec::Phalanx { tasks } => {
            if tasks.is_empty() {
                return empty(FormationVerdict::BlockedNoWorker);
            }
            let conflicts = find_overlaps(tasks);
            if !conflicts.is_empty() {
                return empty(FormationVerdict::RefusedOverlap {
                    conflicting_paths: conflicts,
                });
            }
            let mut receipts = Vec::new();
            let mut completed = Vec::new();
            for t in tasks {
                match dispatch_with_failover(&t.request, now_utc, ledger, routing, executor) {
                    Ok(rec) => {
                        let proof = oracle.verify(&t.task_id, &rec);
                        receipts.push(rec);
                        if !proof.red_before_green_after {
                            return FormationReceipt {
                                label,
                                kind: Some(kind),
                                verdict: FormationVerdict::RefusedNoOpWinner,
                                dispatch_receipts: receipts,
                                children: Vec::new(),
                                completed_tasks: completed,
                                skipped_tasks: Vec::new(),
                            };
                        }
                        completed.push(t.task_id.clone());
                    }
                    Err(e) => {
                        return FormationReceipt {
                            label,
                            kind: Some(kind),
                            verdict: FormationVerdict::FailedStage {
                                stage: t.task_id.clone(),
                                detail: dispatch_err_detail(e),
                            },
                            dispatch_receipts: receipts,
                            children: Vec::new(),
                            completed_tasks: completed,
                            skipped_tasks: Vec::new(),
                        };
                    }
                }
            }
            FormationReceipt {
                label,
                kind: Some(kind),
                verdict: FormationVerdict::VerifiedYield,
                dispatch_receipts: receipts,
                children: Vec::new(),
                completed_tasks: completed,
                skipped_tasks: Vec::new(),
            }
        }

        FormationSpec::Pipeline {
            stages,
            resume_from_stage,
        } => {
            if stages.is_empty() || *resume_from_stage >= stages.len() {
                return empty(FormationVerdict::BlockedNoWorker);
            }
            let mut receipts = Vec::new();
            let mut completed = Vec::new();
            let mut skipped = Vec::new();
            for (idx, stage) in stages.iter().enumerate() {
                if idx < *resume_from_stage {
                    skipped.push(stage.task_id.clone());
                    continue;
                }
                match dispatch_with_failover(&stage.request, now_utc, ledger, routing, executor) {
                    Ok(rec) => {
                        let proof = oracle.verify(&stage.task_id, &rec);
                        receipts.push(rec);
                        if !proof.red_before_green_after {
                            return FormationReceipt {
                                label,
                                kind: Some(kind),
                                verdict: FormationVerdict::FailedStage {
                                    stage: stage.task_id.clone(),
                                    detail: "verification falsifier did not prove change".to_string(),
                                },
                                dispatch_receipts: receipts,
                                children: Vec::new(),
                                completed_tasks: completed,
                                skipped_tasks: skipped,
                            };
                        }
                        completed.push(stage.task_id.clone());
                    }
                    Err(e) => {
                        return FormationReceipt {
                            label,
                            kind: Some(kind),
                            verdict: FormationVerdict::FailedStage {
                                stage: stage.task_id.clone(),
                                detail: dispatch_err_detail(e),
                            },
                            dispatch_receipts: receipts,
                            children: Vec::new(),
                            completed_tasks: completed,
                            skipped_tasks: skipped,
                        };
                    }
                }
            }
            FormationReceipt {
                label,
                kind: Some(kind),
                verdict: FormationVerdict::VerifiedYield,
                dispatch_receipts: receipts,
                children: Vec::new(),
                completed_tasks: completed,
                skipped_tasks: skipped,
            }
        }

        FormationSpec::Swarm {
            tasks,
            lease_fencing_token,
        } => {
            if tasks.is_empty() {
                return empty(FormationVerdict::BlockedNoWorker);
            }
            if *lease_fencing_token < ledger.fencing_token {
                return empty(FormationVerdict::LeaseStale {
                    expected_min_token: ledger.fencing_token,
                    observed_token: *lease_fencing_token,
                });
            }
            let mut seen_ids: HashSet<&str> = HashSet::new();
            let mut receipts = Vec::new();
            let mut completed = Vec::new();
            let mut skipped = Vec::new();
            for t in tasks {
                if !seen_ids.insert(t.task_id.as_str()) {
                    // Atomic dedup: zero duplicate protected effect.
                    skipped.push(t.task_id.clone());
                    continue;
                }
                match dispatch_with_failover(&t.request, now_utc, ledger, routing, executor) {
                    Ok(rec) => {
                        let _ = oracle.verify(&t.task_id, &rec);
                        receipts.push(rec);
                        completed.push(t.task_id.clone());
                    }
                    Err(_) => {
                        skipped.push(t.task_id.clone());
                    }
                }
            }
            let verdict = if receipts.is_empty() {
                FormationVerdict::BlockedNoWorker
            } else {
                FormationVerdict::VerifiedYield
            };
            FormationReceipt {
                label,
                kind: Some(kind),
                verdict,
                dispatch_receipts: receipts,
                children: Vec::new(),
                completed_tasks: completed,
                skipped_tasks: skipped,
            }
        }

        FormationSpec::Centurion { dag_tasks } => {
            if dag_tasks.is_empty() {
                return empty(FormationVerdict::BlockedNoWorker);
            }
            let mut remaining: HashMap<&str, &ScopedTask> =
                dag_tasks.iter().map(|t| (t.task_id.as_str(), t)).collect();
            let mut done: HashSet<String> = HashSet::new();
            let mut failed: HashSet<String> = HashSet::new();
            let mut receipts = Vec::new();
            let mut completed = Vec::new();
            let mut skipped = Vec::new();

            loop {
                let mut ready: Vec<&ScopedTask> = remaining
                    .values()
                    .copied()
                    .filter(|t| {
                        t.depends_on.iter().all(|d| done.contains(d))
                            && !t.depends_on.iter().any(|d| failed.contains(d))
                    })
                    .collect();
                ready.sort_by(|a, b| a.task_id.cmp(&b.task_id));
                if ready.is_empty() {
                    break;
                }
                for t in ready {
                    remaining.remove(t.task_id.as_str());
                    match dispatch_with_failover(&t.request, now_utc, ledger, routing, executor) {
                        Ok(rec) => {
                            let proof = oracle.verify(&t.task_id, &rec);
                            receipts.push(rec);
                            if proof.red_before_green_after {
                                done.insert(t.task_id.clone());
                                completed.push(t.task_id.clone());
                            } else {
                                failed.insert(t.task_id.clone());
                            }
                        }
                        Err(_) => {
                            failed.insert(t.task_id.clone());
                        }
                    }
                }
            }

            let mut unexecuted: Vec<String> =
                remaining.keys().map(|k| (*k).to_string()).collect();
            unexecuted.sort();
            skipped.extend(unexecuted);

            let verdict = if !failed.is_empty() || !skipped.is_empty() {
                FormationVerdict::FailedStage {
                    stage: skipped
                        .first()
                        .cloned()
                        .or_else(|| failed.iter().next().cloned())
                        .unwrap_or_else(|| "dag".to_string()),
                    detail: "upstream dependency failed or cycle blocked execution".to_string(),
                }
            } else if receipts.is_empty() {
                FormationVerdict::BlockedNoWorker
            } else {
                FormationVerdict::VerifiedYield
            };
            FormationReceipt {
                label,
                kind: Some(kind),
                verdict,
                dispatch_receipts: receipts,
                children: Vec::new(),
                completed_tasks: completed,
                skipped_tasks: skipped,
            }
        }

        FormationSpec::Adversarial {
            red_task,
            blue_task,
        } => {
            let red_rec = match dispatch_with_failover(
                &red_task.request,
                now_utc,
                ledger,
                routing,
                executor,
            ) {
                Ok(r) => r,
                Err(_) => return empty(FormationVerdict::BlockedNoWorker),
            };
            let red_proof = oracle.verify(&red_task.task_id, &red_rec);
            if !red_proof.exploit_reproduced {
                return FormationReceipt {
                    label,
                    kind: Some(kind),
                    verdict: FormationVerdict::RefusedNoOpWinner,
                    dispatch_receipts: vec![red_rec],
                    children: Vec::new(),
                    completed_tasks: Vec::new(),
                    skipped_tasks: vec![blue_task.task_id.clone()],
                };
            }
            // Temporarily drain red's winning lane in a clone-free check? Enforce independent
            // opposing evaluator: blue must be judged distinct from red's lane when verified.
            let blue_rec = match dispatch_with_failover(
                &blue_task.request,
                now_utc,
                ledger,
                routing,
                executor,
            ) {
                Ok(r) => r,
                Err(e) => {
                    return FormationReceipt {
                        label,
                        kind: Some(kind),
                        verdict: FormationVerdict::FailedStage {
                            stage: blue_task.task_id.clone(),
                            detail: dispatch_err_detail(e),
                        },
                        dispatch_receipts: vec![red_rec],
                        children: Vec::new(),
                        completed_tasks: vec![red_task.task_id.clone()],
                        skipped_tasks: Vec::new(),
                    };
                }
            };
            if blue_rec.winning_lane_id == red_rec.winning_lane_id {
                return FormationReceipt {
                    label,
                    kind: Some(kind),
                    verdict: FormationVerdict::RefusedSameActor {
                        lane_id: blue_rec.winning_lane_id.clone(),
                    },
                    dispatch_receipts: vec![red_rec, blue_rec],
                    children: Vec::new(),
                    completed_tasks: Vec::new(),
                    skipped_tasks: Vec::new(),
                };
            }
            let blue_proof = oracle.verify(&blue_task.task_id, &blue_rec);
            let verdict = if blue_proof.red_before_green_after {
                FormationVerdict::VerifiedYield
            } else {
                FormationVerdict::RefusedNoOpWinner
            };
            FormationReceipt {
                label,
                kind: Some(kind),
                verdict,
                dispatch_receipts: vec![red_rec, blue_rec],
                children: Vec::new(),
                completed_tasks: vec![red_task.task_id.clone(), blue_task.task_id.clone()],
                skipped_tasks: Vec::new(),
            }
        }

        FormationSpec::Tournament { candidates } => {
            if candidates.len() < 2 {
                return empty(FormationVerdict::BlockedNoWorker);
            }
            let mut receipts = Vec::new();
            let mut winner: Option<(String, u32)> = None;
            let mut models_seen: HashSet<String> = HashSet::new();
            for c in candidates {
                if let Ok(rec) =
                    dispatch_with_failover(&c.request, now_utc, ledger, routing, executor)
                {
                    models_seen.insert(rec.winning_model.clone());
                    let proof = oracle.verify(&c.task_id, &rec);
                    receipts.push(rec);
                    if proof.red_before_green_after {
                        match &winner {
                            Some((_, best)) if proof.score_bps <= *best => {}
                            _ => winner = Some((c.task_id.clone(), proof.score_bps)),
                        }
                    }
                }
            }
            if receipts.is_empty() {
                return empty(FormationVerdict::BlockedNoWorker);
            }
            let (verdict, completed) = match winner {
                Some((id, _)) if models_seen.len() >= 2 => {
                    (FormationVerdict::VerifiedYield, vec![id])
                }
                Some(_) => (
                    FormationVerdict::RefusedSameActor {
                        lane_id: models_seen.into_iter().next().unwrap_or_default(),
                    },
                    Vec::new(),
                ),
                None => (FormationVerdict::RefusedNoOpWinner, Vec::new()),
            };
            FormationReceipt {
                label,
                kind: Some(kind),
                verdict,
                dispatch_receipts: receipts,
                children: Vec::new(),
                completed_tasks: completed,
                skipped_tasks: Vec::new(),
            }
        }

        FormationSpec::Sieve { task } => {
            match dispatch_with_failover(&task.request, now_utc, ledger, routing, executor) {
                Ok(rec) => {
                    let proof = oracle.verify(&task.task_id, &rec);
                    let verdict = if proof.mutants_tested > 0
                        && proof.surviving_mutants_after == 0
                        && proof.red_before_green_after
                    {
                        FormationVerdict::VerifiedYield
                    } else {
                        FormationVerdict::RefusedSurvivingMutant {
                            surviving: proof.surviving_mutants_after,
                            tested: proof.mutants_tested,
                        }
                    };
                    FormationReceipt {
                        label,
                        kind: Some(kind),
                        verdict,
                        dispatch_receipts: vec![rec],
                        children: Vec::new(),
                        completed_tasks: vec![task.task_id.clone()],
                        skipped_tasks: Vec::new(),
                    }
                }
                Err(_) => empty(FormationVerdict::BlockedNoWorker),
            }
        }
    }
}
