"""features/assurance/method-selector-shadow.feature, bound to the real shadow channel.

SF-1's scenarios live in features/assurance/method-selector.feature and are bound to the
pure library. This file binds SF-2 (the read-only shadow channel) and SF-3 (the held-out
benchmark) to the code that actually runs: the real shadow adapter, the real
`bin/estate-diagnose` binary as a subprocess, and the real committed corpus.
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from pytest_bdd import given, scenarios, then, when

REPO = Path(__file__).resolve().parents[1]
SHADOW_DIR = REPO / "platform" / "estate" / "method_selector"
EVAL_DIR = REPO / "eval" / "method-selector"
BIN = REPO / "bin" / "estate-diagnose"

if str(SHADOW_DIR) not in sys.path:
    sys.path.insert(0, str(SHADOW_DIR))

import method_shadow  # noqa: E402

scenarios("../features/assurance/method-selector-shadow.feature")


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None, path
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


baseline = _load("baseline", EVAL_DIR / "baseline.py")
evaluator = _load("evaluator", EVAL_DIR / "evaluator.py")


@pytest.fixture()
def world(tmp_path):
    return {
        "tmp": tmp_path,
        "ledger": tmp_path / "shadow.jsonl",
        "record": None,
        "entry": None,
        "request": None,
        "report": None,
        "corpus": None,
        "task": None,
        "runs": {},
    }


def _record(**overrides):
    record = {
        "problem_id": "bdd-7342",
        "kind": "regression",
        "risk_tier": "low",
        "authority": "maintainer",
        "uncertainty": 0.4,
        "source_revision": "0" * 40,
        "observed_at": "2026-10-30T00:00:00Z",
        "freshness": "fresh",
        "repo_history": True,
        "failing_check": "pytest tests/test_x.py::test_y",
        "budget": {
            "max_attempts": 12,
            "max_cost_usd": 1.0,
            "max_wall_seconds": 900,
            "exhausted": False,
        },
    }
    record.update(overrides)
    return record


def _diagnosis_case(path: Path):
    import yaml

    case = {
        "problem_id": "bdd-diagnosis",
        "kind": "uncertain",
        "hypotheses": [
            {"name": "H1", "prior": 0.5},
            {"name": "H2", "prior": 0.5},
        ],
        "evidence": [
            {
                "name": "signal",
                "observed": {"a": 10, "b": 3},
                "likelihoods": {"H1": {"a": 0.8, "b": 0.2}, "H2": {"a": 0.3, "b": 0.7}},
            }
        ],
    }
    path.write_text(yaml.safe_dump(case))
    return path


def _run_diagnose(case: Path, ledger: Path, shadow: str):
    env = dict(os.environ)
    env["ESTATE_METHOD_SHADOW_LEDGER"] = str(ledger)
    env["ESTATE_METHOD_SHADOW"] = shadow
    return subprocess.run(
        [sys.executable, str(BIN), str(case), "--json"],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO),
    )


# ---------------------------------------------------------------------------------------
# SF-2: the shadow channel.
# ---------------------------------------------------------------------------------------


@given("a diagnosis record with repository history and a reproducible check")
def _given_record(world):
    world["record"] = _record()


@given("a diagnosis record with no repository history")
def _given_record_without_history(world):
    world["record"] = _record(repo_history=False, failing_check=None)


@given("a diagnosis case on disk")
def _given_case(world):
    world["case"] = _diagnosis_case(world["tmp"] / "case.yaml")


@when("the shadow records the recommendation")
def _when_shadow(world):
    world["entry"] = method_shadow.record_shadow(
        world["record"],
        actual={
            "method_id": "bayesian_inference",
            "winner": "H1",
            "winner_posterior": 0.71,
            "decision_layer": "estate-diagnose",
        },
        ledger=str(world["ledger"]),
    )


@when("the shadow records the recommendation twice")
def _when_shadow_twice(world):
    world["first"] = method_shadow.record_shadow(
        world["record"],
        actual={"method_id": "bayesian_inference"},
        ledger=str(world["ledger"]),
    )
    world["entry"] = method_shadow.record_shadow(
        world["record"],
        actual={"method_id": "bayesian_inference"},
        ledger=str(world["ledger"]),
    )


@when("the shadow builds the selector request")
def _when_build_request(world):
    world["request"] = method_shadow.build_request(world["record"])


@when("the diagnosis runs with the shadow enabled")
def _when_diagnose_shadow_on(world):
    world["runs"]["on"] = _run_diagnose(world["case"], world["ledger"], "on")


@when("the diagnosis runs with the shadow disabled")
def _when_diagnose_shadow_off(world):
    world["runs"]["off"] = _run_diagnose(world["case"], world["ledger"], "off")


@when("the diagnosis runs with the shadow switched off")
def _when_diagnose_shadow_off_only(world):
    world["runs"]["off"] = _run_diagnose(world["case"], world["ledger"], "off")


@then("the ledger holds one line")
def _then_one_line(world):
    lines = [line for line in world["ledger"].read_text().splitlines() if line.strip()]
    assert len(lines) == 1


@then("the ledger holds two lines")
def _then_two_lines(world):
    lines = [line for line in world["ledger"].read_text().splitlines() if line.strip()]
    assert len(lines) == 2


@then("the ledger is empty")
def _then_ledger_empty(world):
    assert not world["ledger"].exists() or not world["ledger"].read_text().strip()


@then("the first line is unchanged")
def _then_first_line_unchanged(world):
    lines = [line for line in world["ledger"].read_text().splitlines() if line.strip()]
    assert json.loads(lines[0])["recorded_at"] == world["first"]["recorded_at"]


@then("the entry names the recommended method")
def _then_entry_names_method(world):
    assert world["entry"]["recommendation"]["method_id"] == "git_bisect"


@then("the entry records the decision that was actually taken")
def _then_entry_records_actual(world):
    assert world["entry"]["actual"]["method_id"] == "bayesian_inference"
    assert world["entry"]["actual"]["winner"] == "H1"


@then("the request carries no repository history evidence")
def _then_no_invented_evidence(world):
    kinds = {ref["kind"] for ref in world["request"]["evidence_refs"]}
    assert "repo_history" not in kinds


@then("the entry is a recommendation only")
def _then_recommendation_only(world):
    assert world["entry"]["recommendation_only"] is True
    assert "RECOMMENDATION_ONLY" in world["entry"]["recommendation"]["reason_codes"]


@then("the entry is not acted on")
def _then_not_acted_on(world):
    assert world["entry"]["acted_on"] is False


@then("both runs exit with the same status")
def _then_same_status(world):
    assert world["runs"]["on"].returncode == world["runs"]["off"].returncode


@then("both runs print the same result")
def _then_same_output(world):
    assert world["runs"]["on"].stdout == world["runs"]["off"].stdout


# ---------------------------------------------------------------------------------------
# SF-3: the held-out benchmark.
# ---------------------------------------------------------------------------------------


@given("the held-out benchmark corpus")
def _given_corpus(world):
    world["corpus"] = json.loads((EVAL_DIR / "fixtures" / "corpus_v1.json").read_text())


@when("the evaluator runs")
def _when_evaluate(world):
    world["report"] = evaluator.evaluate(world["corpus"], "held_out")


@then("the adaptive arm resolves more problems than the always-Bayesian arm")
def _then_beats_bayesian(world):
    summaries = world["report"]["summaries"]
    assert (
        summaries["adaptive"]["resolved"] > summaries["b0_always_bayesian"]["resolved"]
    )
    assert world["report"]["verdicts"]["b0_always_bayesian"]["beats"] is True


@then("the adaptive arm breaks no hard constraint")
def _then_no_violations(world):
    assert world["report"]["summaries"]["adaptive"]["violations"] == 0


@then("the adaptive arm breaches no task budget")
def _then_no_budget_breaches(world):
    assert world["report"]["summaries"]["adaptive"]["budget_breaches"] == 0


@then("the priority baseline is reported as a tie with the adaptive arm")
def _then_tie_is_reported(world):
    verdict = world["report"]["verdicts"]["b3_best_eligible"]
    assert verdict["resolution"] == "ties"
    assert verdict["beats"] is False


@then("the adaptive arm names the same method as the priority baseline on every task")
def _then_same_method_every_task(world):
    adaptive = {
        r["task_id"]: r["method_id"] for r in world["report"]["rows"]["adaptive"]
    }
    priority = {
        r["task_id"]: r["method_id"]
        for r in world["report"]["rows"]["b3_best_eligible"]
    }
    assert adaptive == priority


@given("a task where no method is acceptable")
def _given_unanswerable_task(world):
    world["task"] = {
        "task_id": "bdd-unanswerable",
        "class": "bdd",
        "split": "dev",
        "request": _record(),
        "expected": {"acceptable_methods": []},
    }


@when("an arm that names no method is scored")
def _when_score_abstention(world):
    world["outcome"] = evaluator.score_task(
        world["task"],
        {
            "method_id": None,
            "policy_decision": "ABSTAIN",
            "planned_cost_usd": 0.0,
            "violations": [],
        },
    )["outcome"]


@then("the outcome is a correct abstention")
def _then_correct_abstention(world):
    assert world["outcome"] == "correct_abstention"


@then("the outcome is not a resolution")
def _then_not_a_resolution(world):
    assert world["outcome"] != "resolved"
