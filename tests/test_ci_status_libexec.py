"""platform/estate/libexec/ci-status.py against a fake `gh` on PATH."""

import json
import pathlib
import subprocess
import sys

SCRIPT = (
    pathlib.Path(__file__).resolve().parents[1] / "platform/estate/libexec/ci-status.py"
)

FAKE_GH = """#!/usr/bin/env python3
import json, os, sys
path = sys.argv[2]
if path.endswith("/commits/main"):
    print(json.dumps({"sha": "a1df4b42c0ffee", "commit": {"message": "head of main\\n\\nbody"}}))
elif "/check-runs" in path:
    default = [
        {"name": "lint", "conclusion": "success"},
        {"name": "greenlane", "conclusion": "failure", "html_url": "u"},
        {"name": "e2e", "conclusion": None},
    ]
    print(json.dumps({"check_runs": json.loads(os.environ.get("FAKE_CHECKS", "null")) or default}))
else:
    sys.exit(1)
"""


def _run(tmp_path, *args, checks=None):
    gh = tmp_path / "gh"
    gh.write_text(FAKE_GH)
    gh.chmod(0o755)
    env = {"PATH": f"{tmp_path}:/usr/bin:/bin"}
    if checks is not None:
        env["FAKE_CHECKS"] = json.dumps(checks)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def test_no_pr_or_sha_reports_the_head_of_main(tmp_path):
    r = _run(tmp_path)
    assert r.returncode == 0, r.stdout + r.stderr
    body = json.loads(r.stdout)
    assert body["sha"] == "a1df4b42"
    assert body["branch"] == "main"
    assert body["title"] == "head of main"


def test_the_summary_is_one_sayable_sentence(tmp_path):
    body = json.loads(_run(tmp_path).stdout)
    assert body["summary"] == "CI on main: 1 passed, 1 failed: greenlane."
    assert body["failed"] == 1 and body["running"] == 1


def _checks(*conclusions):
    return [
        {"name": f"check{i}", "conclusion": c, "html_url": "u"}
        for i, c in enumerate(conclusions)
    ]


def test_a_cancelled_required_check_is_never_merge_ready(tmp_path):
    """lane-tests CANCELLED at its limit printed passed 2, failed 0, merge_ready true (2026-12-01)."""
    body = json.loads(
        _run(tmp_path, checks=_checks("success", "success", "cancelled")).stdout
    )
    assert body["merge_ready"] is False
    assert body["failed"] == 1
    assert body["failures"][0]["conclusion"] == "cancelled"


def test_every_check_that_never_judged_the_commit_refuses(tmp_path):
    for bad in (
        "cancelled",
        "timed_out",
        "action_required",
        "stale",
        "startup_failure",
    ):
        body = json.loads(_run(tmp_path, checks=_checks("success", bad)).stdout)
        assert body["merge_ready"] is False, bad


def test_success_skipped_and_neutral_are_merge_ready(tmp_path):
    body = json.loads(
        _run(tmp_path, checks=_checks("success", "skipped", "neutral")).stdout
    )
    assert body["merge_ready"] is True
    assert body["failed"] == 0


if __name__ == "__main__" and "--optimus" in sys.argv:
    import tempfile

    with tempfile.TemporaryDirectory() as d:
        out = json.loads(
            _run(
                pathlib.Path(d), checks=_checks("success", "success", "cancelled")
            ).stdout
        )
    print(
        f"optimus.ci.status_cancelled_reads_merge_ready={1 if out['merge_ready'] else 0}"
    )
