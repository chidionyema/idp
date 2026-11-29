"""Falsifier: bin/idp-production-readiness enforces anti-cheat checks on changed files."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin" / "idp-production-readiness"
GATE = ROOT / "platform" / "estate" / "gates" / "vip_readiness_gate.py"


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()


def test_production_readiness_refuses_weakened_test_diff(tmp_path: Path) -> None:
    """Known-bad: dropping an assertion in a test file must fail bin/idp-production-readiness."""
    repo = tmp_path / "repo"
    (repo / "bin").mkdir(parents=True)
    (repo / "platform" / "estate" / "gates").mkdir(parents=True)
    (repo / "tests").mkdir(parents=True)

    shutil.copy2(SCRIPT, repo / "bin" / "idp-production-readiness")
    (repo / "bin" / "idp-production-readiness").chmod(0o755)
    shutil.copy2(GATE, repo / "platform" / "estate" / "gates" / "vip_readiness_gate.py")

    (repo / "tests" / "test_demo.py").write_text(
        "def test_ok():\n    assert 1 + 1 == 2\n    assert 2 + 2 == 4\n",
        encoding="utf-8",
    )
    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "config", "user.name", "Test")
    _git(repo, "config", "user.email", "test@example.invalid")
    _git(repo, "add", ".")
    base = _git(repo, "commit-tree", _git(repo, "write-tree"), "-m", "base")
    _git(repo, "update-ref", "refs/heads/main", base)
    _git(repo, "update-ref", "refs/remotes/origin/main", base)

    # Weaken the test by dropping an assertion
    (repo / "tests" / "test_demo.py").write_text(
        "def test_ok():\n    assert 1 + 1 == 2\n",
        encoding="utf-8",
    )
    _git(repo, "add", "tests/test_demo.py")
    head = _git(
        repo, "commit-tree", _git(repo, "write-tree"), "-p", base, "-m", "cheat"
    )
    _git(repo, "update-ref", "HEAD", head)

    res = subprocess.run(
        ["bash", str(repo / "bin" / "idp-production-readiness")],
        cwd=repo,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert res.returncode == 1, res.stdout + res.stderr
    assert "CHEAT_ASSERTION_DROP" in res.stderr
