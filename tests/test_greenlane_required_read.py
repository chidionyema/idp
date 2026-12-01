"""Main's required checks are read even when GitHub's by-name search can no longer see them.

idp#8966, measured on main 064bf0a04 (2026-12-01): `check-suites` total_count=1633, and
`check-runs?check_name=ci-success` total_count=0, while check run 141429179533 read
`ci-success 064bf0a04 failure`. GitHub's check-runs endpoints search only a commit's newest 1000
check suites; the Greenlane's tick adds one every ~80 s. So about 22 h after a merge every
required context read `absent`, and agents were told main was red on checks that were `success`.
These tests drive `read_required` with a fake GitHub that has exactly that blindness.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

_loader = importlib.machinery.SourceFileLoader(
    "idp_greenlane_required_read", str(ROOT / "bin/idp-greenlane")
)
gl = importlib.util.module_from_spec(
    importlib.util.spec_from_loader("idp_greenlane_required_read", _loader)
)
_loader.exec_module(gl)

SHA = "064bf0a04e27f9d1c1e58f43333bd7883dd21016"
CONTEXTS = ["fast-gate / fast-gate", "bdd", "ci-success", "portal-app"]


def fake_github(by_name: dict, runs: dict, *, fail: str = ""):
    """by_name: context -> check runs the by-name search returns. runs: run id -> jobs."""
    calls: list[str] = []

    def read(path: str):
        calls.append(path)
        if fail and path.startswith(fail):
            return None, "HTTP 502"
        if path.startswith(f"commits/{SHA}/check-runs?check_name="):
            name = path.split("check_name=", 1)[1].split("&", 1)[0]
            name = name.replace("%20", " ").replace("%2F", "/")
            return {"check_runs": by_name.get(name, [])}, ""
        if path.startswith(f"actions/runs?head_sha={SHA}&event=push"):
            return {"workflow_runs": [{"id": i} for i in runs]}, ""
        if path.startswith("actions/runs/"):
            rid = int(path.split("/")[2])
            return {"jobs": runs[rid]}, ""
        raise AssertionError(f"unexpected read {path}")

    return read, calls


def job(name: str, conclusion: str | None, at: str, status: str = "completed") -> dict:
    return {
        "name": name,
        "conclusion": conclusion,
        "status": status,
        "completed_at": at,
    }


def test_a_check_past_the_suite_window_is_read_from_the_push_jobs():
    """Falsifier: the by-name search returns nothing (the 1000-suite window), the jobs do not."""
    read, calls = fake_github(
        by_name={"bdd": [job("bdd", "success", "2026-11-29T17:20:00Z")]},
        runs={
            1: [
                job("fast-gate / fast-gate", "success", "2026-11-29T17:19:00Z"),
                job("ci-success", "failure", "2026-11-29T17:40:00Z"),
            ],
            2: [job("portal-app", "success", "2026-11-29T17:25:00Z")],
        },
    )
    got = gl.read_required(SHA, CONTEXTS, read)
    assert got == {
        "fast-gate / fast-gate": "success",
        "bdd": "success",
        "ci-success": "failure",
        "portal-app": "success",
    }
    assert all(f"commits/{SHA}/" in c or c.startswith("actions/") for c in calls), (
        "every read must name the one sha, never the moving `main` ref"
    )


def test_the_newest_attempt_of_a_rerun_job_wins():
    read, _ = fake_github(
        by_name={},
        runs={
            1: [job("ci-success", "failure", "2026-11-29T17:40:00Z")],
            2: [job("ci-success", "success", "2026-11-29T18:40:00Z")],
        },
    )
    assert gl.read_required(SHA, ["ci-success"], read) == {"ci-success": "success"}


def test_a_running_job_reads_as_its_status_and_a_missing_one_as_absent():
    read, _ = fake_github(
        by_name={},
        runs={1: [job("ci-success", None, "", status="in_progress")]},
    )
    assert gl.read_required(SHA, ["ci-success", "bdd"], read) == {
        "ci-success": "in_progress",
        "bdd": "absent",
    }


def test_an_unreadable_jobs_api_is_unreadable_never_absent():
    read, _ = fake_github(by_name={}, runs={1: []}, fail="actions/runs?")
    assert gl.read_required(SHA, ["ci-success"], read) == {
        "ci-success": "unreadable: HTTP 502"
    }


def test_the_jobs_are_read_only_when_the_by_name_search_misses():
    read, calls = fake_github(
        by_name={c: [job(c, "success", "2026-11-29T17:20:00Z")] for c in CONTEXTS},
        runs={},
    )
    assert set(gl.read_required(SHA, CONTEXTS, read).values()) == {"success"}
    assert not any(c.startswith("actions/") for c in calls)
