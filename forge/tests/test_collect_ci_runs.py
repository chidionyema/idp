# ruff: noqa: S101
"""The outcome label, the log slice and the redaction of forge/collect_ci_runs.py, offline."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import collect_ci_runs as c  # noqa: E402

RUN = {
    "id": 1,
    "workflow_id": 42,
    "path": ".github/workflows/ci.yml",
    "event": "push",
    "head_sha": "abc",
    "created_at": "2026-12-05T10:00:00Z",
    "html_url": "u1",
    "run_attempt": 1,
}
GREEN = {
    **RUN,
    "id": 2,
    "conclusion": "success",
    "created_at": "2026-12-05T11:00:00Z",
    "html_url": "u2",
}


@pytest.mark.parametrize(
    "batch,expected",
    [
        ([], "no_matching_success_observed"),
        ([GREEN], "later_matching_success_unproven_environment"),
        ([{**GREEN, "workflow_id": 43}], "no_matching_success_observed"),
        ([{**GREEN, "path": "other"}], "no_matching_success_observed"),
        ([{**GREEN, "event": "pull_request"}], "no_matching_success_observed"),
        ([{**GREEN, "head_sha": "other"}], "no_matching_success_observed"),
        ([{**GREEN, "conclusion": "failure"}], "no_matching_success_observed"),
        ([{**GREEN, "created_at": "2026-12-05T09:00:00Z"}], "no_matching_success_observed"),
        ([{**GREEN, "id": 1}], "no_matching_success_observed"),
        ([None], "query_failed"),
    ],
)
def test_label_never_infers_cause_from_outcome(batch, expected, monkeypatch):
    monkeypatch.setattr(c, "gh", lambda p: json.dumps({"workflow_runs": batch}))
    assert c.outcome_evidence("o/r", RUN)["disposition"] == expected
    assert c.label("o/r", RUN) == "unknown"


@pytest.mark.parametrize("body", ["", "{}", "null", '{"workflow_runs":{}}'])
def test_bad_query_is_unknown(body, monkeypatch):
    monkeypatch.setattr(c, "gh", lambda p: body)
    assert c.outcome_evidence("o/r", RUN)["disposition"] == "query_failed"


def test_failed_query_is_unknown(monkeypatch):
    def fail(_):
        raise RuntimeError("not available")

    monkeypatch.setattr(c, "gh", fail)
    assert c.outcome_evidence("o/r", RUN)["disposition"] == "query_failed"


def test_pagination_and_censoring(monkeypatch):
    monkeypatch.setattr(
        c, "gh",
        lambda p: json.dumps({"workflow_runs": [{}] * 100 if p.endswith("page=1") else [GREEN]}),
    )
    assert c.outcome_evidence("o/r", RUN)["witness"]["run_id"] == 2
    monkeypatch.setattr(c, "gh", lambda p: json.dumps({"workflow_runs": [{}] * 100}))
    assert c.outcome_evidence("o/r", RUN)["disposition"] == "query_censored"


def test_prelabel_is_not_authority(monkeypatch):
    monkeypatch.setattr(c, "gh", lambda p: '{"workflow_runs":[]}')
    row = c.row_for("o/r", {**RUN, "_label": "1"})
    assert row["output"] == "unknown" and row["run_id"] == 1 and "input" not in row


def test_step_log_slices_the_step_and_stops_at_its_error_line(monkeypatch):
    log = "\n".join(
        [
            "2026-09-06T09:59:59.1Z Current runner version",
            "2026-09-06T10:00:00.5Z ##[group]Run bin/idp-ci",
            "2026-09-06T10:00:01.0Z FAIL  idp-ci",
            "2026-09-06T10:00:02.0Z ##[error]Process completed with exit code 1.",
            "2026-09-06T10:00:02.3Z Post job cleanup.",
            "2026-09-06T10:00:02.6Z Removing credentials config",
            "2026-09-06T10:00:03.0Z Cleaning up orphan processes",
        ]
    )
    monkeypatch.setattr(c, "gh_bytes", lambda p: log.encode())
    step = {
        "started_at": "2026-09-06T10:00:00Z",
        "completed_at": "2026-09-06T10:00:02Z",
    }
    out = c.step_log("o/r", {"id": 1}, step)
    assert out.splitlines()[0].endswith("Run bin/idp-ci")
    assert out.splitlines()[-1].endswith("exit code 1.")
    assert "Removing credentials" not in out and "runner version" not in out


def test_clean_tail_strips_noise_and_redacts_tokens():
    raw = "\n".join(
        [
            "2026-09-06T10:00:00.5Z ##[group]Run thing",
            "2026-09-06T10:00:01.0Z \x1b[31mFAIL\x1b[0m gate token ghp_abcdefghijklmnopqrstuvwxyz0123",
            "2026-09-06T10:00:01.5Z Authorization: Bearer abcdefghijklmnopqrstu",
            "",
            "2026-09-06T10:00:02.0Z ##[endgroup]",
        ]
    )
    out = c.clean_tail(raw)
    assert out.splitlines() == [
        "FAIL gate token <redacted>",
        "Authorization: <redacted>",
    ]


def test_stratify_caps_each_workflow_then_the_total():
    failed = [{"name": "noisy", "id": i} for i in range(5)] + [{"name": "ci", "id": 9}]
    kept = c.stratify(failed, per_workflow=2, limit=3)
    assert [r["name"] for r in kept] == ["noisy", "noisy", "ci"]


def test_top_up_does_not_admit_legacy_rows(tmp_path):
    import types

    out = tmp_path / "old.jsonl"
    out.write_text('{"output":"1"}\n', encoding="utf-8")
    assert c.top_up(types.SimpleNamespace(output=out)) == 2
    assert out.read_text(encoding="utf-8") == '{"output":"1"}\n'


def test_failed_listing_preserves_prior_page(monkeypatch):
    import datetime as dt

    def fake(path):
        if "page=1&" in path:
            return json.dumps({"workflow_runs": [{**RUN, "id": n} for n in range(1, 101)]})
        raise RuntimeError("second page unavailable")

    monkeypatch.setattr(c, "gh", fake)
    coverage = []
    day = dt.date(2026, 12, 5)
    assert len(c.list_failed("o/r", day, day, coverage)) == 100
    assert coverage == [{"day": str(day), "page": 2, "status": "query_failed"}]



def test_missing_workflow_name_does_not_discard_observation():
    assert c.stratify([{"id": 1}], 2, 1) == [{"id": 1}]


def test_receipt_and_observations_conserved_on_refusal(monkeypatch, tmp_path):
    import hashlib

    target = tmp_path / "legacy.jsonl"
    target.write_text('{"output":"0"}\n', encoding="utf-8")
    monkeypatch.setattr(c, "list_failed", lambda *args: [RUN, {**RUN, "id": 3}])
    monkeypatch.setattr(c, "rate_remaining", lambda: 0)
    monkeypatch.setattr(sys, "argv", [
        "collect", "--repo", "o/r", "--since", "2026-12-05",
        "--until", "2026-12-05", "--output", str(target),
    ])
    assert c.main() == 2
    sidecar = tmp_path / "legacy.jsonl.observations.jsonl"
    receipt = json.loads(sidecar.with_suffix(".receipt.json").read_text())
    rows = [json.loads(line) for line in sidecar.read_text().splitlines()]
    assert receipt["observed"] == receipt["retained"] == len(rows) == 2
    assert receipt["training_eligible"] == 0
    assert receipt["sha256"] == hashlib.sha256(sidecar.read_bytes()).hexdigest()
    assert {r["output"] for r in rows} == {"unknown"}
    assert target.read_text(encoding="utf-8") == '{"output":"0"}\n'
