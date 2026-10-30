"""SF-2: the method-selector shadow channel is read-only, advisory and cannot fail a diagnosis.

These are the five hard rules of platform/estate/method_selector/method_shadow.py, each one
pinned as a test that fails when the rule is broken:

  1. the shadow never raises into its caller;
  2. the shadow never changes the caller's behaviour (exit code, stdout, posteriors);
  3. the shadow never invents evidence;
  4. the shadow never authorises and never executes;
  5. the shadow writes one append-only JSONL line and nothing else.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SHADOW_DIR = REPO / "platform" / "estate" / "method_selector"
BIN = REPO / "bin" / "estate-diagnose"

if str(SHADOW_DIR) not in sys.path:
    sys.path.insert(0, str(SHADOW_DIR))

import method_shadow  # noqa: E402


def _record(**overrides):
    """A diagnosis record in the shape bin/estate-diagnose accepts."""
    record = {
        "problem_id": "prob-7342",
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
    record.update(overrides)
    return record


# ---------------------------------------------------------------------------------------
# Rule 1: never raises
# ---------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "record",
    [
        {},
        {"hypotheses": "not a list"},
        {"kind": 17, "budget": "not a dict"},
        {"evidence": {"not": "a list"}},
        {"contradictions": "not a list", "authorized_actions": 5},
    ],
)
def test_the_shadow_never_raises_on_a_malformed_record(record, tmp_path):
    ledger = tmp_path / "shadow.jsonl"
    try:
        entry = method_shadow.record_shadow(record, ledger=str(ledger))
    except Exception as exc:  # pragma: no cover - the failure this test exists to catch
        pytest.fail(f"the shadow raised into its caller: {exc!r}")
    assert entry is None or isinstance(entry, dict)


def test_the_shadow_never_raises_when_the_ledger_cannot_be_written(tmp_path):
    # A directory where the ledger file should be: every write fails, and the shadow must
    # report that by returning None rather than by raising.
    blocked = tmp_path / "shadow.jsonl"
    blocked.mkdir()
    assert method_shadow.record_shadow(_record(), ledger=str(blocked)) is None


# ---------------------------------------------------------------------------------------
# Rule 2: never changes the caller's behaviour
# ---------------------------------------------------------------------------------------


def _run_diagnose(path, ledger, extra=()):
    env = dict(os.environ)
    env["ESTATE_METHOD_SHADOW_LEDGER"] = str(ledger)
    return subprocess.run(
        [sys.executable, str(BIN), str(path), "--json", *extra],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO),
    )


def test_the_shadow_cannot_change_the_exit_code_or_the_output(tmp_path):
    import yaml

    record = _record()
    path = tmp_path / "record.yaml"
    path.write_text(yaml.safe_dump(record))

    plain = subprocess.run(
        [sys.executable, str(BIN), str(path), "--json"],
        capture_output=True,
        text=True,
        env={**os.environ, "ESTATE_METHOD_SHADOW": "off"},
        cwd=str(REPO),
    )
    shadowed = _run_diagnose(path, tmp_path / "shadow.jsonl")

    assert plain.returncode == shadowed.returncode == 0
    assert plain.stdout == shadowed.stdout
    assert plain.stderr == shadowed.stderr


def test_the_shadow_cannot_change_a_failing_exit_code(tmp_path):
    import yaml

    record = _record()
    path = tmp_path / "record.yaml"
    path.write_text(yaml.safe_dump(record))

    plain = subprocess.run(
        [sys.executable, str(BIN), str(path), "--json", "--min-posterior", "0.999"],
        capture_output=True,
        text=True,
        env={**os.environ, "ESTATE_METHOD_SHADOW": "off"},
        cwd=str(REPO),
    )
    shadowed = _run_diagnose(
        path, tmp_path / "shadow.jsonl", extra=["--min-posterior", "0.999"]
    )

    assert plain.returncode == shadowed.returncode == 3
    assert plain.stdout == shadowed.stdout
    assert plain.stderr == shadowed.stderr


def test_a_broken_shadow_never_breaks_the_diagnosis(tmp_path):
    import yaml

    record = _record()
    path = tmp_path / "record.yaml"
    path.write_text(yaml.safe_dump(record))

    blocked = tmp_path / "shadow.jsonl"
    blocked.mkdir()  # every ledger write fails

    proc = _run_diagnose(path, blocked)
    assert proc.returncode == 0
    assert json.loads(proc.stdout)["winner"] in {"H1", "H2"}


# ---------------------------------------------------------------------------------------
# Rule 3: never invents evidence
# ---------------------------------------------------------------------------------------


def test_the_shadow_emits_only_the_evidence_the_record_carries():
    request = method_shadow.build_request(_record(repo_history=True))
    kinds = {ref["kind"] for ref in request["evidence_refs"]}
    assert "repo_history" in kinds
    assert "failing_check" not in kinds
    assert "timeline" not in kinds


def test_the_shadow_invents_nothing_for_an_empty_record():
    request = method_shadow.build_request({})
    kinds = {ref["kind"] for ref in request["evidence_refs"]}
    assert kinds == set()


def test_the_shadow_maps_a_diagnosis_record_onto_a_valid_request():
    request = method_shadow.build_request(_record())
    selector = method_shadow.load_selector()
    assert selector is not None
    validated = selector.validate_request(request)
    assert validated.kind == "uncertain"
    assert validated.evidence_refs  # the hypotheses and likelihoods are evidence


# ---------------------------------------------------------------------------------------
# Rule 4: never authorises, never executes
# ---------------------------------------------------------------------------------------


def test_the_shadow_recommendation_is_marked_advisory_and_never_acted_on(tmp_path):
    ledger = tmp_path / "shadow.jsonl"
    entry = method_shadow.record_shadow(
        _record(), actual={"method_id": "bayesian_inference"}, ledger=str(ledger)
    )
    assert entry is not None
    assert entry["recommendation_only"] is True
    assert entry["acted_on"] is False
    assert "RECOMMENDATION_ONLY" in entry["recommendation"]["reason_codes"]


def test_the_shadow_never_recommends_an_unauthorised_experimental_method(tmp_path):
    record = _record(
        kind="incident",
        risk_tier="high",
        timeline=["t1"],
        system_boundary=["svc"],
        environment="replayable",
    )
    entry = method_shadow.record_shadow(record, ledger=str(tmp_path / "shadow.jsonl"))
    assert entry is not None
    assert entry["recommendation"]["method_id"] != "counterfactual_experiment"


def test_the_shadow_records_what_the_decision_layer_actually_did(tmp_path):
    entry = method_shadow.record_shadow(
        _record(),
        actual={"method_id": "bayesian_inference", "winner": "H1"},
        ledger=str(tmp_path / "shadow.jsonl"),
    )
    assert entry is not None
    assert entry["actual"]["method_id"] == "bayesian_inference"


# ---------------------------------------------------------------------------------------
# Rule 5: append-only, one line, outside the repository
# ---------------------------------------------------------------------------------------


def test_the_shadow_writes_one_append_only_line_per_decision(tmp_path):
    ledger = tmp_path / "shadow.jsonl"
    method_shadow.record_shadow(_record(), ledger=str(ledger))
    first = ledger.read_text()
    method_shadow.record_shadow(_record(problem_id="prob-7343"), ledger=str(ledger))
    second = ledger.read_text()

    assert second.startswith(first)  # the earlier line is untouched
    lines = [line for line in second.splitlines() if line.strip()]
    assert len(lines) == 2
    for line in lines:
        json.loads(line)  # every line is one JSON object


def test_the_default_ledger_lives_outside_the_repository(tmp_path, monkeypatch):
    monkeypatch.delenv(method_shadow.LEDGER_ENV, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    assert (
        method_shadow.ledger_path()
        == tmp_path / ".estate" / "method-selector" / "shadow.jsonl"
    )
    assert REPO not in method_shadow.ledger_path().parents


def test_the_ledger_path_can_be_overridden_by_the_environment(tmp_path, monkeypatch):
    target = tmp_path / "elsewhere.jsonl"
    monkeypatch.setenv(method_shadow.LEDGER_ENV, str(target))
    assert method_shadow.ledger_path() == target


# ---------------------------------------------------------------------------------------
# Determinism: the same record selects the same method, twice
# ---------------------------------------------------------------------------------------


def test_the_shadow_is_deterministic(tmp_path):
    first = method_shadow.record_shadow(_record(), ledger=str(tmp_path / "a.jsonl"))
    second = method_shadow.record_shadow(_record(), ledger=str(tmp_path / "b.jsonl"))
    assert first is not None and second is not None
    assert (
        first["recommendation"]["fingerprint"]
        == second["recommendation"]["fingerprint"]
    )
    assert first["recommendation"]["method_id"] == second["recommendation"]["method_id"]
    assert first["recommendation"]["trace_id"] == second["recommendation"]["trace_id"]
