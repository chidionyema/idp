# tests-for: always
"""idp#7771: a problem an agent notices is acted on, or owned in the code with a date -- never noted.

The two failures the founder named (2026-11-30): an agent that notes a problem without acting on
it, and an agent in a blocked loop that parks work and hands the turn back. Each case below
builds a real git history and runs bin/estate-owed on it; the falsifiers are the shortcuts.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from datetime import date, timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
OWED = ROOT / "bin" / "estate-owed"
TODAY = date(2026, 11, 30)
# Markers are assembled so this test file is not itself a deferral.
SKIP = "pytest." + "skip"
NOTE = "Ow" + "ed"


def _git(repo: Path, *a: str, env: dict | None = None) -> str:
    return subprocess.run(
        ["git", *a], cwd=repo, capture_output=True, text=True, check=True, env=env
    ).stdout


def _owed(repo: Path, *a: str, today: date = TODAY) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            "python3",
            str(repo / "bin" / "estate-owed"),
            "--today",
            today.isoformat(),
            *a,
        ],
        cwd=repo,
        capture_output=True,
        text=True,
    )


@pytest.fixture()
def repo(tmp_path: Path) -> Path:
    r = tmp_path / "r"
    (r / "bin").mkdir(parents=True)
    (r / "catalog").mkdir()
    shutil.copy(OWED, r / "bin" / "estate-owed")
    (r / "test_a.py").write_text("def test_a():\n    assert True\n")
    _git(r, "init", "-q", "-b", "main")
    _git(r, "config", "user.email", "a@b")
    _git(r, "config", "user.name", "a")
    _git(r, "add", "-A")
    _git(r, "commit", "-q", "-m", "base")
    _git(r, "branch", "base")
    return r


def _commit(
    repo: Path, text: str, agent: str = "agent-a", path: str = "test_a.py"
) -> None:
    (repo / path).write_text(text)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", f"work\n\nAgent: {agent}")


def _with(line: str) -> str:
    return f"def test_a():\n    {line}\n"


def test_a_new_skip_with_no_owner_is_refused(repo):
    _commit(repo, _with(f'{SKIP}("flaky on this box")'))
    r = _owed(repo, "diff", "base")
    assert r.returncode == 1 and "new skip without an owner" in r.stderr, r.stderr


def test_an_owned_skip_due_inside_14_days_lands(repo):
    due = (TODAY + timedelta(days=3)).isoformat()
    _commit(repo, _with(f'{SKIP}("x")  # {NOTE}: chidionyema/idp#1 by {due}'))
    assert _owed(repo, "diff", "base").returncode == 0


def test_a_far_off_date_is_not_ownership(repo):
    due = (TODAY + timedelta(days=60)).isoformat()
    _commit(repo, _with(f'{SKIP}("x")  # {NOTE}: chidionyema/idp#1 by {due}'))
    r = _owed(repo, "diff", "base")
    assert r.returncode == 1 and "past the 14-day horizon" in r.stderr


def test_a_skip_that_fails_in_ci_is_not_a_deferral(repo):
    _commit(
        repo, _with(f'(pytest.fail if os.environ.get("CI") else {SKIP})("needs x")')
    )
    assert _owed(repo, "diff", "base").returncode == 0


@pytest.mark.parametrize(
    "line,refused",
    [
        ("import x  # no" + "qa", True),
        ("import x  # no" + "qa: F401", True),
        ("import x  # no" + "qa: F401 - re-exported for the CLI", False),
        ("y = f()  # type: ig" + "nore", True),
        ("y = f()  # type: ig" + "nore[attr-defined]", False),
        ("# TO" + "DO wire this up", True),
        ("continue-on-" + "error: true", True),
    ],
)
def test_a_blanket_silence_is_a_deferral_a_reasoned_one_is_a_decision(
    repo, line, refused
):
    _commit(repo, line + "\n", path="mod.py")
    assert (_owed(repo, "diff", "base").returncode == 1) is refused, line


def test_a_due_date_only_ever_moves_earlier(repo):
    d1, d2 = (
        (TODAY + timedelta(days=2)).isoformat(),
        (TODAY + timedelta(days=9)).isoformat(),
    )
    _commit(repo, _with(f'{SKIP}("x")  # {NOTE}: chidionyema/idp#1 by {d1}'))
    _git(repo, "branch", "-f", "base")
    _commit(repo, _with(f'{SKIP}("x")  # {NOTE}: chidionyema/idp#1 by {d2}'))
    r = _owed(repo, "diff", "base")
    assert r.returncode == 1 and "a due date only moves earlier" in r.stderr


def test_once_due_the_owner_lands_nothing_else_and_the_file_must_resolve_it(repo):
    due = (TODAY - timedelta(days=1)).isoformat()
    _commit(
        repo,
        _with(f'{SKIP}("x")  # {NOTE}: chidionyema/idp#1 by {due}'),
        agent="agent-a",
    )
    _commit(repo, "ok\n", agent="agent-b", path="other.py")
    late = _owed(repo, "overdue", "--agent", "agent-a")
    assert late.returncode == 1 and "agent-a owes chidionyema/idp#1" in late.stderr
    assert _owed(repo, "overdue", "--agent", "agent-b").returncode == 0, (
        "the owner is from history"
    )
    assert _owed(repo, "overdue", "--files", "test_a.py").returncode == 1
    assert _owed(repo, "overdue", "--files", "other.py").returncode == 0
    report = json.loads(_owed(repo, "overdue", "--json").stdout)
    assert [n["owner"] for n in report["overdue"]] == ["agent-a"]
    _commit(repo, "def test_a():\n    assert True\n", agent="agent-a")
    assert _owed(repo, "overdue", "--agent", "agent-a").returncode == 0, (
        "acting clears it"
    )


def test_unowned_deferrals_may_only_fall(repo):
    assert _owed(repo, "ratchet", "--write").returncode == 0
    _commit(repo, "import x  # no" + "qa\n", path="mod.py")
    r = _owed(repo, "ratchet")
    assert r.returncode == 1 and "unowned silence deferrals rose 0 -> 1" in r.stderr


def test_this_tree_holds_the_ratchet():
    r = subprocess.run(
        ["python3", str(OWED), "ratchet"], cwd=ROOT, capture_output=True, text=True
    )
    assert r.returncode == 0, r.stderr


def test_the_ratchet_itself_only_falls_and_this_branch_owns_what_it_adds():
    base = subprocess.run(
        ["git", "merge-base", "origin/main", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    ).stdout.strip()
    if not base:
        # CI fetches origin/main, so there this is a failure, never a skip.
        (pytest.fail if os.environ.get("CI") else pytest.skip)(
            "origin/main is not fetched here"
        )
    r = subprocess.run(
        ["python3", str(OWED), "diff", base], cwd=ROOT, capture_output=True, text=True
    )
    assert r.returncode == 0, r.stderr
    was = subprocess.run(
        ["git", "show", f"{base}:catalog/owed-ratchet.json"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if was.returncode == 0:
        old = json.loads(was.stdout)["unowned"]
        new = json.loads((ROOT / "catalog/owed-ratchet.json").read_text())["unowned"]
        assert all(new.get(k, 0) <= v for k, v in old.items()), (old, new)
