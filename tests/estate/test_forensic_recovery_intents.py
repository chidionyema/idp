"""The recovery half of the forensic work must be an estate door, not a founder-local script.

Issue #7695. The extraction half of the forensic work landed estate-wide in #7686
(platform/estate/libexec/forensic_*.py, owned by pi-forensics). The RECOVERY half did not:
it lived in a founder-local shell script under ~/claude-forensics that the estate could not
run, could not gate and could not fix. Worse, that script recovered a dirty worktree by
`git checkout -b recovery/<name>` INSIDE the worktree -- it moved another agent's live
checkout onto a new branch and left it there. The estate's own disk-cleaner hazard,
reproduced by the recovery door.

These are falsifiers, not documentation:

  1. the two doors exist, parse, and name themselves;
  2. the classification door composes the three existing doors NATIVELY (a step with an
     `intent:` field) and does not use a top-level `compose:` list, which the executor has
     never read -- the known-bad fixture proves the check can fail;
  3. the recovery door commits a dirty worktree onto a recovery branch WITHOUT changing that
     worktree's checkout, its branch or its HEAD;
  4. the recovery door keeps secrets out of the recovery branch;
  5. the recovery door writes nothing at all in dry-run;
  6. the recovery door refuses to copy when the disk is below its floor.

Before the door existed, 3 to 6 could not even be stated: there was nothing to run.
"""

import json
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[2]
INTENTS = REPO / "platform" / "estate" / "intents"
LIBEXEC = REPO / "platform" / "estate" / "libexec"
RECOVER = LIBEXEC / "recover-agent-work.py"
CLASSIFY = INTENTS / "classify-agent-work.yaml"
RECOVER_YAML = INTENTS / "recover-agent-work.yaml"


def _load(path: Path) -> dict:
    return yaml.safe_load(path.read_text())


def composed_intents(doc: dict) -> list:
    """The doors a document composes, as the EXECUTOR sees them.

    The executor reads a step's `intent:` field. It has never read a top-level `compose:`
    list: that shape was in the founder-local script and it silently did nothing, which is
    why the local script also carried a flattened copy of the same steps.
    """
    return [
        step["intent"]
        for step in doc.get("steps") or []
        if isinstance(step, dict) and step.get("intent")
    ]


# --- 1. the doors exist ---------------------------------------------------
def test_recovery_door_exists_and_names_itself():
    assert RECOVER.exists(), "the recovery helper is missing"
    assert RECOVER_YAML.exists(), "the recovery intent is missing"
    doc = _load(RECOVER_YAML)
    assert doc["name"] == "recover-agent-work"
    assert doc["name"] == RECOVER_YAML.stem


def test_classification_door_exists_and_names_itself():
    assert CLASSIFY.exists(), "the classification intent is missing"
    doc = _load(CLASSIFY)
    assert doc["name"] == "classify-agent-work"
    assert doc["name"] == CLASSIFY.stem


def test_recovery_door_keeps_its_steps_visible():
    """Six steps, each one safe on its own and each one reportable."""
    doc = _load(RECOVER_YAML)
    names = [step["name"] for step in doc["steps"]]
    assert names == ["discover", "snapshot", "pin", "commit", "push", "report"]
    assert doc.get("halt_on_failure") is False, (
        "one failed step must not hide the others"
    )


# --- 2. composition, and the fixture that proves the check can fail ---------
def test_classification_composes_the_three_existing_doors_natively():
    doc = _load(CLASSIFY)
    assert "compose" not in doc, "the executor never reads a top-level compose: list"
    assert composed_intents(doc) == [
        "recover-agent-work",
        "forensic-extract",
        "forensic-verify-disk",
    ]


def test_a_top_level_compose_list_is_not_composition():
    """The known-bad fixture: the shape the founder-local script used.

    If this test ever passes, the check above is decoration and the classification door
    would compose nothing at all.
    """
    known_bad = {
        "name": "known-bad",
        "compose": ["recover-agent-work", "forensic-extract", "forensic-verify-disk"],
        "steps": [{"name": "recover", "cmd": "true"}],
    }
    assert composed_intents(known_bad) == []
    assert "compose" in known_bad


def test_the_recovery_door_does_not_compose_anything():
    """The recovery door is one script with six steps; it composes no other door."""
    doc = _load(RECOVER_YAML)
    assert composed_intents(doc) == []


# --- 3 to 6. the behaviour of the helper ----------------------------------
def _git(cwd, *args):
    return subprocess.run(
        ["git", "-C", str(cwd)] + list(args),
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def _make_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@estate.local")
    _git(repo, "config", "user.name", "estate-test")
    (repo / "kept.txt").write_text("kept\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", "initial")
    return repo


def _run(tmp_path: Path, repo: Path, *args) -> subprocess.CompletedProcess:
    env = {
        "PATH": "/usr/bin:/bin:/usr/local/bin",
        "HOME": str(tmp_path / "home"),
        "GIT_CONFIG_GLOBAL": str(tmp_path / "gitconfig"),
    }
    (tmp_path / "home").mkdir(exist_ok=True)
    return subprocess.run(
        [
            sys.executable,
            str(RECOVER),
            *args,
            "--roots",
            str(repo),
            "--out",
            str(tmp_path / "out"),
        ],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(tmp_path),
    )


def test_recovery_commits_the_dirty_worktree_without_touching_its_checkout(tmp_path):
    repo = _make_repo(tmp_path)
    (repo / "kept.txt").write_text("kept\nagent wrote this and never committed it\n")
    (repo / "new.txt").write_text("untracked work\n")
    before_branch = _git(repo, "rev-parse", "--abbrev-ref", "HEAD")
    before_head = _git(repo, "rev-parse", "HEAD")

    result = _run(tmp_path, repo, "commit")

    assert result.returncode == 0, result.stderr
    assert "committed" in result.stdout
    # The worktree is exactly where it was.
    assert _git(repo, "rev-parse", "--abbrev-ref", "HEAD") == before_branch
    assert _git(repo, "rev-parse", "HEAD") == before_head
    # And the work is not lost: it is on a recovery branch, in the repository.
    branches = _git(
        repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/recovery/"
    )
    assert branches, "no recovery branch was created"
    assert before_branch not in branches.split(), (
        "the recovery branch took over the checkout"
    )
    recovered = _git(repo, "show", "%s:kept.txt" % branches.split()[0])
    assert "agent wrote this" in recovered
    recovered_new = _git(repo, "show", "%s:new.txt" % branches.split()[0])
    assert "untracked work" in recovered_new


def test_recovery_captures_files_outside_a_sparse_checkout(tmp_path):
    """A sparse worktree holds most of its files OUTSIDE the index.

    Measured 2026-10-31 on the founder's preserve-plan: `git add -A` refused every path
    outside the cone ("paths ... exist outside of your sparse-checkout definition"), and
    `--sparse` kept the cone instead. The door has to capture the whole worktree, or the
    recovery quietly drops most of the work.
    """
    repo = _make_repo(tmp_path)
    (repo / "cone").mkdir()
    (repo / "cone" / "in.txt").write_text("in the cone\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", "cone")
    _git(repo, "sparse-checkout", "init", "--cone")
    _git(repo, "sparse-checkout", "set", "cone")
    (repo / "outside.txt").write_text("outside the cone\n")

    result = _run(tmp_path, repo, "commit")

    assert result.returncode == 0, result.stderr
    branch = _git(
        repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/recovery/"
    ).split()[0]
    files = _git(repo, "ls-tree", "-r", "--name-only", branch).splitlines()
    assert "outside.txt" in files, "the file outside the sparse cone was dropped"
    assert "cone/in.txt" in files, "the file inside the sparse cone was dropped"


def test_recovery_commits_a_dirty_embedded_repository_in_its_own_right(tmp_path):
    """A nested repository is a gitlink: its contents are NOT in the parent's commit.

    So the door has to commit it separately, or the work inside it is lost while the door
    reports a green recovery.
    """
    repo = _make_repo(tmp_path)
    child = repo / "child"
    child.mkdir()
    _git(child, "init", "-b", "main")
    _git(child, "config", "user.email", "test@estate.local")
    _git(child, "config", "user.name", "estate-test")
    (child / "tracked.txt").write_text("tracked\n")
    _git(child, "add", "-A")
    _git(child, "commit", "-m", "child")
    (child / "loose.txt").write_text("dirty inside the child\n")
    (repo / "kept.txt").write_text("dirty at the top\n")

    result = _run(tmp_path, repo, "commit")

    assert result.returncode == 0, result.stderr
    child_branches = _git(
        child, "for-each-ref", "--format=%(refname:short)", "refs/heads/recovery/"
    )
    assert child_branches, "the dirty embedded repository was never recovered"
    child_branch = child_branches.split()[0]
    child_files = _git(child, "ls-tree", "-r", "--name-only", child_branch).splitlines()
    assert "loose.txt" in child_files, "the embedded repository's work was not captured"
    # And the parent's commit says so rather than pretending.
    assert "embedded repositories" in result.stdout, (
        "the door did not report that the nested repository's contents are not in the "
        "parent's commit"
    )


def test_the_push_step_pushes_only_the_branches_this_run_created(tmp_path):
    """The repositories already carry recovery branches that belong to other tools.

    Pushing all of them would be an unsolicited mutation of a shared remote, so the push
    step reads the run's own record and pushes exactly that.
    """
    repo = _make_repo(tmp_path)
    _git(repo, "branch", "recovery/someone-elses-branch-20260101")
    (repo / "dirty.txt").write_text("dirty work\n")

    commit = _run(tmp_path, repo, "commit")
    assert commit.returncode == 0, commit.stderr
    recorded = json.loads((tmp_path / "out" / "commits.json").read_text())
    names = [row["branch"] for row in recorded["branches"]]
    assert names, "the commit step recorded no branch"
    assert "recovery/someone-elses-branch-20260101" not in names

    push = _run(tmp_path, repo, "push")
    assert push.returncode == 0, push.stderr
    assert "someone-elses-branch" not in push.stdout + push.stderr


def test_recovery_keeps_secrets_out_of_the_branch(tmp_path):
    repo = _make_repo(tmp_path)
    (repo / ".env").write_text("SECRET=do-not-commit-me\n")
    (repo / "kept.txt").write_text("dirty\n")
    result = _run(tmp_path, repo, "commit")
    assert result.returncode == 0, result.stderr
    branch = _git(
        repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/recovery/"
    ).split()[0]
    files = _git(repo, "ls-tree", "-r", "--name-only", branch).splitlines()
    assert ".env" not in files, "a secret was promoted into a recovery branch"
    assert "kept.txt" in files, "the real work was left behind"


def test_dry_run_writes_no_commit_and_no_branch(tmp_path):
    repo = _make_repo(tmp_path)
    (repo / "kept.txt").write_text("dirty\n")
    result = _run(tmp_path, repo, "commit", "--dry-run")
    assert result.returncode == 0, result.stderr
    assert "dry-run" in result.stdout
    assert (
        _git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/recovery/")
        == ""
    )
    assert _git(repo, "status", "--porcelain"), "dry-run must leave the worktree dirty"


def test_snapshot_refuses_below_the_disk_floor(tmp_path):
    repo = _make_repo(tmp_path)
    result = _run(tmp_path, repo, "snapshot", "--min-free-gb", "100000")
    assert result.returncode == 0, result.stderr
    assert "refused" in result.stdout
    assert not (tmp_path / "home" / ".estate" / "recovery").exists(), (
        "the door wrote below its disk floor"
    )


def test_report_names_the_recovery_branches(tmp_path):
    repo = _make_repo(tmp_path)
    (repo / "kept.txt").write_text("dirty\n")
    assert _run(tmp_path, repo, "commit").returncode == 0
    result = _run(tmp_path, repo, "report")
    assert result.returncode == 0, result.stderr
    assert "recovery branches: 1" in result.stdout


if __name__ == "__main__":  # pragma: no cover
    sys.exit(pytest.main([__file__, "-v"]))
