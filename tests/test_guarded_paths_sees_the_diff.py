"""The required guarded-paths check must see the change it guards (idp#9136).

From #3702 (2026-09-17) bin/idp-ci-guarded-paths diffed `"$BASE"...HEAD_REV` -- the literal word,
not the variable -- with stderr discarded and `|| true` after it. git exited 128 on every run, the
changed-file list was empty, and no guarded path was ever detected: an unsigned change to a
Kyverno policy, a git hook, bin/idp-auth or the checker itself passed the required check.

These tests build a real repository and run the REAL checker, as the existing guarded-paths tests
do, so the verdict cannot drift from a copy of the logic.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CHECKER = REPO / "bin/idp-ci-guarded-paths"


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(  # noqa: S603
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],  # noqa: S607
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def _guarded_path() -> str:
    """A real entry from the estate's own list, so the test follows the list."""
    out = subprocess.run(  # noqa: S603
        [str(REPO / "bin/idp-guarded-paths")],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    files = [p for p in out if not p.endswith("/")]
    assert files, "bin/idp-guarded-paths names no file"
    return files[0]


def _repo(tmp_path: Path) -> Path:
    repo = tmp_path / "r"
    subprocess.run(["git", "init", "-q", str(repo)], check=True, capture_output=True)  # noqa: S603,S607
    _git(repo, "config", "commit.gpgsign", "false")
    keys = repo / "docs" / "keys"
    keys.mkdir(parents=True)
    keys.joinpath("founder.pub").write_text(
        (REPO / "docs/keys/founder.pub").read_text()
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "base: carry the pubkey")
    return repo


def _verdict(repo: Path) -> tuple[int, str]:
    done = subprocess.run(  # noqa: S603
        ["bash", str(CHECKER), "HEAD~1"],  # noqa: S607
        cwd=repo,
        capture_output=True,
        text=True,
        env={**os.environ, "GIT_CONFIG_NOSYSTEM": "1"},
    )
    return done.returncode, done.stdout + done.stderr


def test_an_unsigned_change_to_a_guarded_path_is_refused(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    target = repo / _guarded_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("tampered\n")
    _git(repo, "add", "-A")
    # Stamped like a hooked commit, so the only thing that can refuse it is the guarded path.
    _git(repo, "commit", "-q", "-m", "tamper\n\nX-Idp-Signed: " + "0" * 64)
    rc, out = _verdict(repo)
    assert rc != 0, f"an unsigned change to a guarded path passed:\n{out}"
    assert "WITHOUT valid X-Idp-Auth" in out, out


def test_a_change_outside_the_guarded_paths_passes(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    (repo / "notes.txt").write_text("hello\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "note\n\nX-Idp-Signed: " + "0" * 64)
    rc, out = _verdict(repo)
    assert rc == 0, out


def test_an_unreadable_diff_is_blind_never_empty() -> None:
    """The class: a check that cannot read its input must refuse, not read 'nothing changed'."""
    code = [
        ln for ln in CHECKER.read_text().splitlines() if not ln.lstrip().startswith("#")
    ]
    diff_lines = [ln for ln in code if "git diff --name-only" in ln]
    assert diff_lines, "the checker no longer reads the diff at all"
    for ln in diff_lines:
        assert "...HEAD_REV" not in ln.replace("...$HEAD_REV", ""), ln
        assert "|| true" not in ln, (
            f"a diff the checker cannot read must not pass: {ln}"
        )


def test_no_gate_turns_an_unreadable_git_diff_into_an_empty_one() -> None:
    """The same class, swept across the gates that grade a diff (idp#9136)."""
    for rel in ("bin/idp-ci-guarded-paths", ".githooks/pre-push"):
        for ln in (REPO / rel).read_text().splitlines():
            if ln.lstrip().startswith("#") or "git diff --name-only" not in ln:
                continue
            assert "2>/dev/null || true" not in ln, f"{rel}: {ln.strip()}"


if __name__ == "__main__":
    import sys
    import tempfile

    if "--optimus" in sys.argv:
        # Unsigned changes to a guarded path that the required checker lets through (0 is right).
        with tempfile.TemporaryDirectory() as d:
            repo = _repo(Path(d))
            target = repo / _guarded_path()
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("tampered\n")
            _git(repo, "add", "-A")
            _git(repo, "commit", "-q", "-m", "tamper\n\nX-Idp-Signed: " + "0" * 64)
            rc, _ = _verdict(repo)
        print(f"optimus.gates.guarded_paths_unsigned_admitted {0 if rc else 1}")
