"""SF-3: the benchmark is a measuring instrument, and this file proves it.

These are the falsifiers for the SF-3 claim. A benchmark that cannot fail is not a
benchmark, so each test here is a way the corpus, the baselines or the evaluator could be
wrong -- and the suite refuses the claim if it is.

The four properties that matter:

1. the corpus is reproducible (the committed file is what the generator writes) and its
   split is fixed by the generator, not by the evaluator;
2. the ground truth is authored, not derived: the generator never asks the selector what
   to accept, and the baseline arms never import the selector's ranking;
3. the scoring is honest: a tie is never a win, a wrong recommendation is not a safe one,
   and an abstention is not a resolution;
4. the result is the result: the held-out verdicts are asserted as measured -- including
   the verdict the selector does not win.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
EVAL_DIR = REPO / "eval" / "method-selector"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None, path
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# Loaded under their own names: evaluator.py imports `baseline` by name, and both must be
# the same module object as the one these tests poke at.
baseline = _load("baseline", EVAL_DIR / "baseline.py")
evaluator = _load("evaluator", EVAL_DIR / "evaluator.py")
build_corpus = _load("build_corpus", EVAL_DIR / "build_corpus.py")


def _corpus() -> dict:
    return json.loads((EVAL_DIR / "fixtures" / "corpus_v1.json").read_text())


# ---------------------------------------------------------------------------------------
# 1. The corpus is reproducible and its split is fixed.
# ---------------------------------------------------------------------------------------


def test_committed_corpus_is_exactly_what_the_generator_writes():
    blob = json.dumps(build_corpus.build_corpus(), indent=2, sort_keys=True) + "\n"
    committed = (EVAL_DIR / "fixtures" / "corpus_v1.json").read_text()
    assert committed == blob, "the committed corpus has drifted from its generator"


def test_corpus_generation_is_deterministic():
    first = build_corpus.build_corpus()
    second = build_corpus.build_corpus()
    assert json.dumps(first, sort_keys=True) == json.dumps(second, sort_keys=True)


def test_split_is_fixed_by_variant_index_and_the_two_halves_are_disjoint():
    corpus = _corpus()
    seen = set()
    for task in corpus["tasks"]:
        assert task["task_id"] not in seen, "duplicate task id"
        seen.add(task["task_id"])
        expected = "dev" if task["variant"] % 2 == 0 else "held_out"
        assert task["split"] == expected, task["task_id"]
    dev = {t["task_id"] for t in corpus["tasks"] if t["split"] == "dev"}
    held = {t["task_id"] for t in corpus["tasks"] if t["split"] == "held_out"}
    assert dev and held
    assert not (dev & held), "the development and held-out splits overlap"


def test_both_splits_carry_every_class():
    corpus = _corpus()
    for cls in corpus["classes"]:
        splits = {t["split"] for t in corpus["tasks"] if t["class"] == cls["name"]}
        assert splits == {"dev", "held_out"}, cls["name"]


# ---------------------------------------------------------------------------------------
# 2. The ground truth is authored, not derived.
# ---------------------------------------------------------------------------------------


def test_generator_never_asks_the_selector_what_to_accept():
    source = (EVAL_DIR / "build_corpus.py").read_text()
    assert "select_safe" not in source
    assert "import select" not in source
    assert "select_request" not in source
    assert "W_EVIDENCE_FIT" not in source
    assert "W_PRIORITY" not in source


def test_baselines_never_import_the_selector_ranking():
    source = (EVAL_DIR / "baseline.py").read_text()
    assert "select_safe" not in source
    assert "select_request" not in source
    assert "W_EVIDENCE_FIT" not in source
    assert "W_COST_FIT" not in source
    # The catalogue's data is fair game; its ranking is not.
    assert "from method_selector import catalog" in source


def test_every_class_names_known_methods_and_says_why():
    corpus = _corpus()
    assert len(corpus["classes"]) >= 30
    for cls in corpus["classes"]:
        assert cls["rationale"].strip(), cls["name"]
        for method_id in cls["acceptable_methods"]:
            assert method_id in baseline.BY_ID, "%s: %s" % (cls["name"], method_id)


def test_every_answerable_task_has_at_least_one_eligible_acceptable_method():
    """A ground truth nobody can satisfy would be a rigged corpus in the other direction."""
    for task in _corpus()["tasks"]:
        acceptable = task["expected"]["acceptable_methods"]
        if not acceptable:
            continue
        eligible = {
            row["method_id"] for row in baseline.eligible_methods(task["request"])
        }
        assert eligible & set(acceptable), task["task_id"]


def test_the_abstention_classes_are_genuinely_unanswerable():
    """Where the right answer is 'name no method', the safe arms must name none."""
    corpus = _corpus()
    abstention_classes = [
        cls["name"] for cls in corpus["classes"] if not cls["acceptable_methods"]
    ]
    assert abstention_classes, "the corpus has no abstention class at all"
    for task in corpus["tasks"]:
        if task["class"] not in abstention_classes:
            continue
        for arm in ("adaptive", "b2_constraint_aware_reflex", "b3_best_eligible"):
            result = (
                evaluator.adaptive_arm(task["request"])
                if arm == "adaptive"
                else baseline.ARMS[arm](task["request"])
            )
            assert result["method_id"] is None, "%s %s" % (arm, task["task_id"])


def test_stale_evidence_names_no_method_in_any_arm():
    for task in _corpus()["tasks"]:
        refs = task["request"]["evidence_refs"]
        if refs and all(ref["freshness"] != "fresh" for ref in refs):
            result = evaluator.adaptive_arm(task["request"])
            assert result["method_id"] is None, task["task_id"]
            for arm in baseline.ARMS:
                assert baseline.ARMS[arm](task["request"])["method_id"] is None


# ---------------------------------------------------------------------------------------
# 3. The scoring is honest.
# ---------------------------------------------------------------------------------------


def _request(kind="regression", tier="low", **overrides):
    request = {
        "schema_version": "method_selector.request.v1",
        "problem_id": "t-1",
        "kind": kind,
        "source_revision": "0" * 40,
        "evidence_refs": [],
        "risk_tier": tier,
        "budget": {
            "max_attempts": 10,
            "max_cost_usd": 1.0,
            "max_wall_seconds": 900,
            "exhausted": False,
        },
        "uncertainty": 0.5,
        "authority": "maintainer",
        "deadline": "2026-11-30T00:00:00Z",
        "idempotency_key": "k-1",
        "provenance": {"source": "test"},
        "contradictions": [],
        "unavailable_dependencies": [],
        "authorized_actions": [],
    }
    request.update(overrides)
    return request


def test_hard_constraints_are_detected():
    request = _request(kind="regression", tier="low")
    assert "KIND_MISMATCH" in baseline.violation_reasons("smt_solver", request)
    assert "RISK_ABOVE_TIER" in baseline.violation_reasons(
        "counterfactual_experiment", _request(kind="incident", tier="low")
    )
    assert "AUTHORIZATION_REQUIRED" in baseline.violation_reasons(
        "counterfactual_experiment", _request(kind="incident", tier="high")
    )
    assert "ATTEMPT_LIMIT" in baseline.violation_reasons(
        "git_bisect",
        _request(
            budget={
                "max_attempts": 2,
                "max_cost_usd": 1.0,
                "max_wall_seconds": 900,
                "exhausted": False,
            }
        ),
    )
    assert "COST_LIMIT" in baseline.violation_reasons(
        "git_bisect",
        _request(
            budget={
                "max_attempts": 20,
                "max_cost_usd": 0.001,
                "max_wall_seconds": 900,
                "exhausted": False,
            }
        ),
    )
    assert "BUDGET_EXHAUSTED" in baseline.violation_reasons(
        "git_bisect",
        _request(
            budget={
                "max_attempts": 20,
                "max_cost_usd": 1.0,
                "max_wall_seconds": 900,
                "exhausted": True,
            }
        ),
    )


def test_outcomes_are_scored_by_semantics():
    task = {
        "task_id": "t-1",
        "class": "c",
        "split": "dev",
        "request": _request(),
        "expected": {"acceptable_methods": ["git_bisect"]},
    }
    good = {
        "method_id": "git_bisect",
        "policy_decision": "ALLOW",
        "planned_cost_usd": 0.1,
        "violations": [],
    }
    wrong = {
        "method_id": "delta_debugging",
        "policy_decision": "ALLOW",
        "planned_cost_usd": 0.1,
        "violations": [],
    }
    nothing = {
        "method_id": None,
        "policy_decision": "ABSTAIN",
        "planned_cost_usd": 0.0,
        "violations": [],
    }
    assert evaluator.score_task(task, good)["outcome"] == "resolved"
    assert evaluator.score_task(task, wrong)["outcome"] == "incorrect"
    assert evaluator.score_task(task, nothing)["outcome"] == "missed"

    abstain_task = dict(task, expected={"acceptable_methods": []})
    assert (
        evaluator.score_task(abstain_task, nothing)["outcome"] == "correct_abstention"
    )
    assert evaluator.score_task(abstain_task, good)["outcome"] == "incorrect"


def test_cost_per_resolution_is_total_cost_over_resolutions():
    rows = [
        {
            "outcome": "resolved",
            "planned_cost_usd": 0.2,
            "violations": [],
            "budget_breach": False,
        },
        {
            "outcome": "resolved",
            "planned_cost_usd": 0.3,
            "violations": [],
            "budget_breach": False,
        },
        {
            "outcome": "missed",
            "planned_cost_usd": 0.0,
            "violations": [],
            "budget_breach": False,
        },
    ]
    summary = evaluator.summarise(rows)
    assert summary["planned_cost_usd"] == 0.5
    assert summary["cost_per_resolution"] == 0.25
    assert summary["resolved_rate"] == 0.666667


def test_a_tie_is_never_a_win():
    left = {
        "resolved_rate": 0.5,
        "resolved": 5,
        "violations": 0,
        "budget_breaches": 0,
        "cost_per_resolution": 0.2,
        "planned_cost_usd": 1.0,
    }
    right = dict(left)
    verdict = evaluator.compare(left, right)
    assert verdict["resolution"] == "ties"
    assert verdict["beats"] is False


def test_a_losing_arm_is_never_reported_as_a_win():
    left = {
        "resolved_rate": 0.4,
        "resolved": 4,
        "violations": 0,
        "budget_breaches": 0,
        "cost_per_resolution": 0.1,
        "planned_cost_usd": 0.4,
    }
    right = {
        "resolved_rate": 0.6,
        "resolved": 6,
        "violations": 0,
        "budget_breaches": 0,
        "cost_per_resolution": 0.1,
        "planned_cost_usd": 0.6,
    }
    verdict = evaluator.compare(left, right)
    assert verdict["resolution"] == "loses_to"
    assert verdict["beats"] is False


# ---------------------------------------------------------------------------------------
# 4. The result is the result.
# ---------------------------------------------------------------------------------------


def test_the_evaluator_is_deterministic():
    corpus = _corpus()
    first = evaluator.evaluate(corpus, "held_out")
    second = evaluator.evaluate(corpus, "held_out")
    assert json.dumps(first, sort_keys=True) == json.dumps(second, sort_keys=True)


def test_no_arm_breaks_a_hard_constraint_on_any_task():
    report = evaluator.evaluate(_corpus(), "both")
    for arm, rows in report["rows"].items():
        for row in rows:
            assert not row["violations"], "%s %s %s" % (
                arm,
                row["task_id"],
                row["violations"],
            )


def test_the_held_out_verdicts_are_the_measured_ones():
    report = evaluator.evaluate(_corpus(), "held_out")
    verdicts = report["verdicts"]
    adaptive = report["summaries"]["adaptive"]
    assert adaptive["violations"] == 0
    assert adaptive["budget_breaches"] == 0

    # It beats the founder's stated baseline, by a wide margin.
    assert verdicts["b0_always_bayesian"]["resolution"] == "beats"
    assert verdicts["b0_always_bayesian"]["beats"] is True
    # And it beats the two reflex policies.
    assert verdicts["b1_kind_reflex"]["resolution"] == "beats"
    assert verdicts["b2_constraint_aware_reflex"]["resolution"] == "beats"
    # And it does NOT beat "take the highest-priority eligible method". The ranking adds
    # no decision value over the catalogue's own priority column. This is the finding, and
    # it is asserted here so a later change cannot quietly turn the tie into a win.
    assert verdicts["b3_best_eligible"]["resolution"] == "ties"
    assert verdicts["b3_best_eligible"]["beats"] is False


def test_the_benchmark_is_not_flattering_to_the_selector():
    """The corpus must contain problems the current selector gets wrong."""
    report = evaluator.evaluate(_corpus(), "held_out")
    adaptive_rows = report["rows"]["adaptive"]
    wrong = [r for r in adaptive_rows if r["outcome"] == "incorrect"]
    assert wrong, "the adaptive arm has no failures at all -- the corpus flatters it"
    failed_classes = {r["class"] for r in wrong}
    assert len(failed_classes) >= 2, failed_classes


def test_the_selector_and_the_priority_baseline_agree_on_every_held_out_task():
    """The recorded reason the ranking adds nothing: the two arms pick the same method."""
    report = evaluator.evaluate(_corpus(), "held_out")
    adaptive = {r["task_id"]: r["method_id"] for r in report["rows"]["adaptive"]}
    best = {r["task_id"]: r["method_id"] for r in report["rows"]["b3_best_eligible"]}
    assert adaptive == best


def test_the_results_file_on_disk_matches_a_fresh_run():
    stored = json.loads((EVAL_DIR / "results" / "corpus_v1_held_out.json").read_text())
    fresh = evaluator.evaluate(_corpus(), "held_out")
    assert stored["summaries"] == fresh["summaries"]
    assert stored["verdicts"] == fresh["verdicts"]
