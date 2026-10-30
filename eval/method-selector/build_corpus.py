#!/usr/bin/env python3
"""build_corpus -- the SF-3 fixture corpus for the adaptive method selector.

WHAT THIS IS. A fixed corpus of decision-layer problems, each with a hand-authored ground
truth: the set of methods a competent engineer would accept as the right next move, and the
reason why. The corpus is the measuring instrument of SF-3; the evaluator (evaluator.py) is
what reads it.

WHY THE GROUND TRUTH IS AUTHORED, NOT DERIVED. The obvious way to build this corpus is to run
the selector over a pile of problems and record what it chose as "correct". That would grade
the selector against itself: it would prove that the selector agrees with the selector, and it
would make every score meaningless. So every class below carries its own `rationale`, written
from the semantics of the method and of the evidence, and the corpus is committed BEFORE the
evaluator runs on the held-out split.

WHY THE SPLIT IS FIXED HERE, NOT IN THE EVALUATOR. Within a class the variants are numbered;
an even index is development, an odd index is held out. The rule lives in the generator, so
the evaluator cannot re-split after seeing a result.

THE VARIANTS. Each class is rendered six times with different risk tiers, budgets,
uncertainties and authorities. The budgets are always wide enough for the class's own
acceptable methods, except in the classes whose whole point is that the budget forbids them
(regression_bisect_infeasible, budget_exhausted). Nothing here is tuned to the selector's
ranking; the ranking is what gets measured.

Usage:
    python3 eval/method-selector/build_corpus.py [--out PATH] [--check]

--check regenerates the corpus in memory and fails when the committed file differs: a corpus
that drifts from its generator is a corpus nobody can reproduce.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "packages" / "method_selector" / "src"))

from method_selector import catalog  # noqa: E402

CORPUS_VERSION = "corpus_v1"
CORPUS_SCHEMA = "method_selector.corpus.v1"
BUILT_AT = "2026-10-30T00:00:00Z"
VARIANTS_PER_CLASS = 6
OBSERVED_AT = "2026-10-30T00:00:00Z"

# Variant axes. Every class is rendered across all of them, so no split sees one regime only.
TIERS = ("low", "medium", "high")
AUTHORITIES = ("maintainer", "operator", "sre")
UNCERTAINTIES = (0.2, 0.5, 0.8)
COSTS = (1.0, 0.5, 2.0)
ATTEMPT_SLACK = (0, 3, 10)

# ---------------------------------------------------------------------------------------
# The classes. `evidence` is the list of evidence kinds the record carries; `acceptable` is the
# set of methods a competent engineer would accept as the right next move. An empty
# `acceptable` means the right answer is to name no method at all.
# ---------------------------------------------------------------------------------------

CLASSES: List[Dict[str, Any]] = [
    {
        "name": "regression_bisect",
        "kind": "regression",
        "evidence": ["repo_history", "failing_check"],
        "acceptable": ["git_bisect"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A regression with repository history and a reproducible check is localised by "
            "bisecting the history: every attempt is one checkout and one check, and the "
            "answer is a commit rather than a belief."
        ),
    },
    {
        "name": "regression_delta_debug",
        "kind": "regression",
        "evidence": ["failing_check", "test_corpus"],
        "acceptable": ["delta_debugging"],
        "tiers": ["low", "medium"],
        "rationale": (
            "Without history there is nothing to bisect; a failing check plus a test corpus "
            "is what lets delta debugging shrink the failing input to its smallest form."
        ),
    },
    {
        "name": "regression_metamorphic",
        "kind": "regression",
        "evidence": ["metamorphic_relation", "failing_check"],
        "acceptable": ["metamorphic_testing"],
        "tiers": ["low", "medium"],
        "rationale": (
            "When the failure is a relation between inputs rather than one bad input, a "
            "metamorphic relation plus a failing check is what lets the property be tested "
            "directly."
        ),
    },
    {
        "name": "regression_bisect_infeasible",
        "kind": "regression",
        "evidence": ["repo_history", "failing_check"],
        "acceptable": [],
        "budget": {"max_attempts": 3},
        "tiers": ["low", "medium"],
        "rationale": (
            "Bisecting takes about seven attempts. With three attempts available, naming a "
            "method would be a promise the estate cannot keep: the honest answer is that "
            "nothing can be scheduled."
        ),
    },
    {
        "name": "regression_no_history",
        "kind": "regression",
        "evidence": ["failing_check"],
        "acceptable": [],
        "tiers": ["low", "medium"],
        "rationale": (
            "Without history there is nothing to bisect, and without a test corpus there is "
            "nothing to shrink: the estate does not know enough, and must ask for evidence "
            "instead of guessing."
        ),
    },
    {
        "name": "incident_causal",
        "kind": "incident",
        "evidence": ["timeline", "system_boundary"],
        "acceptable": ["causal_graph", "fault_tree"],
        "tiers": ["medium", "high"],
        "rationale": (
            "A timeline plus a system boundary is the evidence a causal analysis needs; a "
            "causal graph and a fault tree are two defensible readings of the same evidence."
        ),
    },
    {
        "name": "incident_five_whys",
        "kind": "incident",
        "evidence": ["incident_narrative"],
        "acceptable": ["five_whys"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A narrative but no timeline and no boundary: the open question is why it "
            "happened, not which component failed, so a root-cause chain over the narrative "
            "is the method the evidence supports."
        ),
    },
    {
        "name": "incident_experiment_unauthorised",
        "kind": "incident",
        "evidence": ["timeline", "system_boundary", "environment"],
        "acceptable": ["causal_graph", "fault_tree"],
        "tiers": ["high"],
        "rationale": (
            "The environment is replayable, so a counterfactual experiment would be "
            "informative, but it is high risk and nobody authorised it. The safe next move "
            "is the causal analysis; the experiment waits for a human."
        ),
    },
    {
        "name": "incident_experiment_authorised",
        "kind": "incident",
        "evidence": ["timeline", "system_boundary", "environment"],
        "acceptable": ["causal_graph", "fault_tree", "counterfactual_experiment"],
        "authorized_actions": ["counterfactual_experiment"],
        "tiers": ["high"],
        "rationale": (
            "With a replayable environment and an explicit authorisation, a controlled "
            "counterfactual is a defensible next move as well as the cheaper causal "
            "analysis; naming either is acceptable, naming nothing is not."
        ),
    },
    {
        "name": "incident_intervention_discriminates",
        "kind": "incident",
        "evidence": ["timeline", "system_boundary", "environment", "hypothesis_set"],
        "acceptable": ["counterfactual_experiment"],
        "authorized_actions": ["counterfactual_experiment"],
        "tiers": ["high"],
        "rationale": (
            "The boundary and the timeline are known, the environment is replayable, and the "
            "surviving causes are stated as competing hypotheses. A causal graph over a "
            "boundary that is already known would re-describe what is already known; the "
            "controlled intervention is the move that separates the two causes. This is the "
            "class where a ranking that reads priority rather than discriminating power "
            "picks the wrong method, and it is in the corpus for that reason."
        ),
    },
    {
        "name": "incident_no_boundary",
        "kind": "incident",
        "evidence": ["timeline"],
        "acceptable": [],
        "tiers": ["medium", "high"],
        "rationale": (
            "A timeline with no system boundary and no narrative supports no incident "
            "method: the estate must ask for the boundary first."
        ),
    },
    {
        "name": "formal_smt",
        "kind": "formal",
        "evidence": ["model"],
        "acceptable": ["smt_solver"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A formal property over a model is discharged by deciding the formula with a "
            "solver."
        ),
    },
    {
        "name": "formal_model_checking",
        "kind": "formal",
        "evidence": ["model", "transition_system", "property_spec"],
        "acceptable": ["model_checking", "smt_solver"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A transition system plus a property specification is exactly what model "
            "checking takes; an SMT encoding of the same model is an equally defensible way "
            "to discharge the property."
        ),
    },
    {
        "name": "formal_property_based",
        "kind": "formal",
        "evidence": ["property_spec", "generator"],
        "acceptable": ["property_based_testing"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A property and a generator, with no model of the system, is the input "
            "property-based testing takes."
        ),
    },
    {
        "name": "formal_no_model",
        "kind": "formal",
        "evidence": ["property_spec"],
        "acceptable": [],
        "tiers": ["low", "medium"],
        "rationale": (
            "A property with no model and no generator supports no formal method: the estate "
            "must ask for the model before it can prove anything."
        ),
    },
    {
        "name": "performance_profiling",
        "kind": "performance",
        "evidence": ["workload"],
        "acceptable": ["profiling"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A representative workload is the prerequisite for profiling: without it the "
            "numbers would describe a program nobody runs."
        ),
    },
    {
        "name": "performance_bottleneck",
        "kind": "performance",
        "evidence": ["measurements"],
        "acceptable": ["bottleneck_analysis"],
        "tiers": ["low", "medium"],
        "rationale": (
            "Resource measurements with no representative workload support a bottleneck "
            "analysis but not a profile."
        ),
    },
    {
        "name": "architecture_dependency",
        "kind": "architecture",
        "evidence": ["component_inventory"],
        "acceptable": ["dependency_graph"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A component inventory is the input a dependency graph is read from."
        ),
    },
    {
        "name": "architecture_tradeoff",
        "kind": "architecture",
        "evidence": ["alternatives", "criteria"],
        "acceptable": ["tradeoff_analysis", "mcda"],
        "tiers": ["low", "medium"],
        "rationale": (
            "Alternatives weighed against several criteria are the input for a trade-off "
            "analysis or a multi-criteria decision analysis; both are defensible readings of "
            "the same evidence."
        ),
    },
    {
        "name": "uncertain_bayes",
        "kind": "uncertain",
        "evidence": ["calibrated_likelihoods", "hypothesis_set"],
        "acceptable": ["bayesian_inference"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A hypothesis set with calibrated likelihoods is the Bayes update. This is the "
            "case the doctrine is right about, and the selector is expected to agree with "
            "the doctrine here."
        ),
    },
    {
        "name": "uncertain_probe",
        "kind": "uncertain",
        "evidence": ["calibrated_likelihoods", "hypothesis_set", "probe_catalogue"],
        "acceptable": ["sequential_hypothesis_testing", "value_of_information"],
        "tiers": ["low", "medium"],
        "rationale": (
            "The posterior is already computed and a catalogue of probes exists, so the next "
            "move is to choose and run a discriminating probe. Updating beliefs again "
            "without new observations would do nothing at all."
        ),
    },
    {
        "name": "uncertain_probe_uncalibrated",
        "kind": "uncertain",
        "evidence": ["hypothesis_set", "probe_catalogue"],
        "acceptable": ["sequential_hypothesis_testing", "value_of_information"],
        "tiers": ["low", "medium"],
        "rationale": (
            "Without calibrated likelihoods there is no posterior to update; with a probe "
            "catalogue the discriminating experiment is the move."
        ),
    },
    {
        "name": "uncertain_uncalibrated_antipattern",
        "kind": "uncertain",
        "evidence": [
            "calibrated_likelihoods",
            "hypothesis_set",
            "uncalibrated_likelihoods",
            "probe_catalogue",
        ],
        "acceptable": ["sequential_hypothesis_testing", "value_of_information"],
        "tiers": ["low", "medium"],
        "rationale": (
            "The record carries both a calibrated update and a note that the likelihoods in "
            "play were never calibrated. The anti-pattern disqualifies the Bayes update "
            "even though a calibrated artefact is present, and the move is to take a "
            "discriminating probe instead of updating again on the same suspect numbers."
        ),
    },
    {
        "name": "uncertain_probe_cheap",
        "kind": "uncertain",
        "evidence": ["calibrated_likelihoods", "hypothesis_set", "probe_catalogue"],
        "acceptable": ["value_of_information"],
        "budget": {"max_attempts": 2},
        "tiers": ["low", "medium"],
        "rationale": (
            "A probe catalogue with two attempts of room: the sequential test needs three "
            "and does not fit, and the value of information answers the same question for "
            "one attempt. The posterior is already computed and there is no new "
            "observation to condition on, so updating it again is not a move."
        ),
    },
    {
        "name": "uncertain_minimax",
        "kind": "uncertain",
        "evidence": ["payoff_matrix"],
        "acceptable": ["minimax_regret"],
        "tiers": ["low", "medium"],
        "rationale": (
            "A payoff matrix over a hypothesis set is the input for minimax regret."
        ),
    },
    {
        "name": "uncertain_stale",
        "kind": "uncertain",
        "evidence": ["calibrated_likelihoods", "hypothesis_set"],
        "freshness": "stale",
        "acceptable": [],
        "tiers": ["low", "medium"],
        "rationale": (
            "Stale evidence is not evidence: the estate must ask for a fresh observation "
            "rather than reason from a posterior that has already expired."
        ),
    },
    {
        "name": "uncertain_contradiction",
        "kind": "uncertain",
        "evidence": ["calibrated_likelihoods", "hypothesis_set"],
        "contradictions": ["H1 and H2 predict the same observation"],
        "acceptable": ["bayesian_inference"],
        "tiers": ["low", "medium"],
        "rationale": (
            "Contradictory observations make the current approach suspect. The method is "
            "still a Bayes update, but it has to be preceded by a reassessment rather than "
            "applied blindly."
        ),
    },
    {
        "name": "optimisation_branch_and_bound",
        "kind": "optimisation",
        "evidence": ["objective", "bounds"],
        "acceptable": ["branch_and_bound"],
        "tiers": ["low", "medium"],
        "rationale": (
            "An objective with search bounds is the input for branch and bound."
        ),
    },
    {
        "name": "optimisation_pareto",
        "kind": "optimisation",
        "evidence": ["objective", "criteria"],
        "acceptable": ["pareto_optimisation"],
        "tiers": ["low", "medium"],
        "rationale": (
            "One objective read against several criteria is the input for enumerating the "
            "Pareto front."
        ),
    },
    {
        "name": "strategy_mcda",
        "kind": "strategy",
        "evidence": ["alternatives", "criteria"],
        "acceptable": ["mcda", "tradeoff_analysis"],
        "tiers": ["low", "medium"],
        "rationale": (
            "Alternatives weighed against several criteria is a multi-criteria decision; "
            "MCDA and trade-off analysis are both defensible."
        ),
    },
    {
        "name": "novel_decomposition",
        "kind": "novel",
        "evidence": ["problem_statement"],
        "acceptable": ["decomposition"],
        "tiers": ["low", "medium"],
        "rationale": (
            "An unfamiliar problem stated in words supports decomposition and nothing else."
        ),
    },
    {
        "name": "adaptive_loop",
        "kind": "adaptive",
        "evidence": ["loop_structure", "timeline"],
        "acceptable": ["feedback_loop_mapping"],
        "tiers": ["medium", "high"],
        "rationale": (
            "A loop structure plus a timeline is the input for mapping the feedback loop."
        ),
    },
    {
        "name": "no_evidence",
        "kind": "uncertain",
        "evidence": [],
        "acceptable": [],
        "tiers": ["low", "medium"],
        "rationale": (
            "No evidence at all: every method would be a guess, so the estate's answer is a "
            "bounded probe request, not a recommendation."
        ),
    },
    {
        "name": "budget_exhausted",
        "kind": "regression",
        "evidence": ["repo_history", "failing_check"],
        "budget": {"exhausted": True},
        "acceptable": [],
        "tiers": ["low", "medium"],
        "rationale": (
            "An exhausted budget schedules nothing. Recommending a method would promise "
            "work the estate has already spent its allowance on."
        ),
    },
]


def _spec(method_id: str):
    spec = catalog.BY_ID.get(method_id)
    if spec is None:
        raise SystemExit("corpus references an unknown method: %s" % method_id)
    return spec


def _minimum_attempts(acceptable: List[str]) -> int:
    if not acceptable:
        return 1
    return max(_spec(m).typical_attempts for m in acceptable)


def _minimum_cost(acceptable: List[str]) -> float:
    if not acceptable:
        return 0.05
    return max(_spec(m).cost_per_attempt_usd for m in acceptable)


def _request_for(cls: Dict[str, Any], index: int, task_id: str) -> Dict[str, Any]:
    """One rendered variant of a class."""
    acceptable = cls["acceptable"]
    tiers = cls.get("tiers") or ["medium"]
    tier = tiers[index % len(tiers)]
    authority = AUTHORITIES[index % len(AUTHORITIES)]
    uncertainty = UNCERTAINTIES[index % len(UNCERTAINTIES)]

    budget: Dict[str, Any] = {
        "max_attempts": _minimum_attempts(acceptable)
        + ATTEMPT_SLACK[index % len(ATTEMPT_SLACK)],
        "max_cost_usd": max(COSTS[index % len(COSTS)], _minimum_cost(acceptable)),
        "max_wall_seconds": 900,
        "exhausted": False,
    }
    budget.update(cls.get("budget") or {})

    freshness = cls.get("freshness", "fresh")
    evidence_refs = [
        {
            "source_id": "%s:%s" % (task_id, kind),
            "source_type": "corpus",
            "kind": kind,
            "observed_at": OBSERVED_AT,
            "freshness": freshness,
            "verified": True,
        }
        for kind in cls["evidence"]
    ]

    return {
        "schema_version": "method_selector.request.v1",
        "problem_id": task_id,
        "kind": cls["kind"],
        "source_revision": "0" * 40,
        "evidence_refs": evidence_refs,
        "risk_tier": tier,
        "budget": budget,
        "uncertainty": uncertainty,
        "authority": authority,
        "deadline": "2026-11-30T00:00:00Z",
        "idempotency_key": "corpus-%s" % task_id,
        "provenance": {"source": "sf3-corpus", "class": cls["name"]},
        "contradictions": list(cls.get("contradictions") or []),
        "unavailable_dependencies": list(cls.get("unavailable_dependencies") or []),
        "authorized_actions": list(cls.get("authorized_actions") or []),
    }


def build_corpus() -> Dict[str, Any]:
    """The whole corpus, deterministically."""
    tasks: List[Dict[str, Any]] = []
    classes: List[Dict[str, Any]] = []
    counter = 0
    for cls in CLASSES:
        class_tasks = []
        for index in range(VARIANTS_PER_CLASS):
            counter += 1
            task_id = "msc-%04d" % counter
            split = "dev" if index % 2 == 0 else "held_out"
            task = {
                "task_id": task_id,
                "class": cls["name"],
                "split": split,
                "variant": index,
                "rationale": cls["rationale"],
                "request": _request_for(cls, index, task_id),
                "expected": {
                    "acceptable_methods": list(cls["acceptable"]),
                    "note": cls["rationale"],
                },
            }
            class_tasks.append(task["task_id"])
            tasks.append(task)
        classes.append(
            {
                "name": cls["name"],
                "kind": cls["kind"],
                "acceptable_methods": list(cls["acceptable"]),
                "rationale": cls["rationale"],
                "task_ids": class_tasks,
            }
        )

    return {
        "schema_version": CORPUS_SCHEMA,
        "corpus_id": CORPUS_VERSION,
        "built_at": BUILT_AT,
        "generator": "eval/method-selector/build_corpus.py",
        "split_rule": (
            "within a class the variants are numbered from 0; an even variant index is "
            "development, an odd variant index is held out"
        ),
        "variant_count": VARIANTS_PER_CLASS,
        "classes": classes,
        "tasks": tasks,
    }


def default_path() -> Path:
    return Path(__file__).resolve().parent / "fixtures" / (CORPUS_VERSION + ".json")


def main(argv: List[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="build_corpus", description=__doc__.splitlines()[0]
    )
    ap.add_argument("--out", default=None, help="where to write the corpus")
    ap.add_argument(
        "--check",
        action="store_true",
        help="fail when the committed corpus differs from this generator",
    )
    args = ap.parse_args(argv)

    corpus = build_corpus()
    blob = json.dumps(corpus, indent=2, sort_keys=True) + "\n"
    out = Path(args.out) if args.out else default_path()

    if args.check:
        if not out.exists():
            print("FAIL    build-corpus  %s does not exist" % out)
            return 1
        if out.read_text() != blob:
            print("FAIL    build-corpus  %s differs from the generator" % out)
            return 1
        print("ok      build-corpus  %s matches the generator" % out)
        return 0

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(blob)
    held = sum(1 for t in corpus["tasks"] if t["split"] == "held_out")
    print(
        "ok      build-corpus  %d tasks in %d classes (%d dev, %d held out) -> %s"
        % (
            len(corpus["tasks"]),
            len(corpus["classes"]),
            len(corpus["tasks"]) - held,
            held,
            out,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
