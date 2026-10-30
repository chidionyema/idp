"""The falsifier for the pi harness contract.

WHY THIS TEST EXISTS. A gate that cannot fail is not a gate. bin/pi-harness-verify is the door
that decides whether the installed pi harness is the harness the estate published, and the
founder's Decision C (2026-10-30) makes a session refuse on its verdict. So the tests below do
not check that the script says "clean" -- they check that it says "drift" for every way a
harness can be wrong, and that the sync closes each one.

THE FOUR WAYS A HARNESS IS WRONG (one test each):
  1. missing   -- the repo has it, the machine does not;
  2. modified  -- the machine has it, with different bytes;
  3. unmanaged -- the machine has it, the repo does not own it (a second copy of a layer);
  4. renamed   -- the one rename in the estate (pi-estate-memory.ts -> estate-memory.ts) lands
                   where the contract says it does.

And the round trip: sync, then verify, then zero drift.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
VERIFY = REPO / "bin" / "pi-harness-verify"
SYNC = REPO / "bin" / "pi-harness-sync"

sys.path.insert(0, str(REPO / "platform" / "estate" / "pi_harness"))
import contract  # noqa: E402

EXTENSION_SOURCE = "export default function (pi: any) { return pi; }\n"


def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)


def _make_repo(tmp_path: Path) -> Path:
    """A tiny git repo with the estate's extension sources in it."""
    repo = tmp_path / "repo"
    (repo / "extensions" / "demo").mkdir(parents=True)
    (repo / "extensions" / "demo" / "index.ts").write_text(EXTENSION_SOURCE)
    (repo / "platform" / "estate" / "pi").mkdir(parents=True)
    (repo / "platform" / "estate" / "pi" / "solo.ts").write_text(EXTENSION_SOURCE)
    (repo / "platform" / "estate" / "memory" / "extensions").mkdir(parents=True)
    (repo / "platform" / "estate" / "memory" / "extensions" / "mem").mkdir(parents=True)
    (
        repo / "platform" / "estate" / "memory" / "extensions" / "mem" / "index.ts"
    ).write_text(EXTENSION_SOURCE)
    (repo / "platform" / "estate" / "memory").mkdir(parents=True, exist_ok=True)
    (repo / "platform" / "estate" / "memory" / "pi-estate-memory.ts").write_text(
        EXTENSION_SOURCE
    )
    _git(repo, "init", "-q")
    _git(repo, "add", "-A")
    _git(
        repo,
        "-c",
        "user.email=t@e.st",
        "-c",
        "user.name=test",
        "commit",
        "-qm",
        "extensions",
    )
    return repo


def _install(repo: Path, pi_home: Path) -> None:
    """The harness as it should be: every tracked source, byte for byte."""
    result = subprocess.run(
        [
            sys.executable,
            str(SYNC),
            "--repo",
            str(repo),
            "--ref",
            "HEAD",
            "--pi-home",
            str(pi_home),
        ],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def _verify(repo: Path, pi_home: Path, *extra: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable,
            str(VERIFY),
            "--repo",
            str(repo),
            "--ref",
            "HEAD",
            "--pi-home",
            str(pi_home),
            *extra,
        ],
        capture_output=True,
        text=True,
    )


def test_installed_harness_with_zero_drift_is_clean(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)

    result = _verify(repo, pi_home)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "drift 0" in result.stdout


def test_missing_extension_is_drift(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)
    (pi_home / "demo" / "index.ts").unlink()

    result = _verify(repo, pi_home)
    assert result.returncode == 1, result.stdout
    assert "DRIFT missing" in result.stdout
    assert "extensions/demo/index.ts" in result.stdout


def test_modified_extension_is_drift(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)
    (pi_home / "solo.ts").write_text("// tampered\n")

    result = _verify(repo, pi_home)
    assert result.returncode == 1, result.stdout
    assert "DRIFT modified" in result.stdout
    assert "platform/estate/pi/solo.ts" in result.stdout


def test_unmanaged_extension_is_drift(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)
    (pi_home / "orphan.ts").write_text(EXTENSION_SOURCE)

    result = _verify(repo, pi_home)
    assert result.returncode == 1, result.stdout
    assert "DRIFT unmanaged" in result.stdout
    assert "orphan.ts" in result.stdout


def test_scaffolding_is_not_drift(tmp_path: Path) -> None:
    """pi's own README.md and tsconfig.json are the loader's business, not the estate's."""
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)
    (pi_home / "README.md").write_text("# pi\n")
    (pi_home / "tsconfig.json").write_text("{}\n")

    result = _verify(repo, pi_home)
    assert result.returncode == 0, result.stdout + result.stderr


def test_the_rename_lands_where_the_contract_says(tmp_path: Path) -> None:
    """pi-estate-memory.ts is installed as estate-memory.ts. That is the estate's one rename."""
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)

    assert (pi_home / "estate-memory.ts").is_file()
    assert not (pi_home / "pi-estate-memory.ts").exists()
    assert (
        contract.installed_rel("platform/estate/memory/pi-estate-memory.ts")
        == "estate-memory.ts"
    )


def test_sync_closes_every_kind_of_drift(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)
    (pi_home / "demo" / "index.ts").unlink()
    (pi_home / "solo.ts").write_text("// tampered\n")
    (pi_home / "orphan.ts").write_text(EXTENSION_SOURCE)

    assert _verify(repo, pi_home).returncode == 1
    _install(repo, pi_home)
    result = _verify(repo, pi_home)
    assert result.returncode == 0, result.stdout + result.stderr
    assert not (pi_home / "orphan.ts").exists()


def test_sync_without_prune_keeps_the_orphan_and_says_so(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    _install(repo, pi_home)
    (pi_home / "orphan.ts").write_text(EXTENSION_SOURCE)

    result = subprocess.run(
        [
            sys.executable,
            str(SYNC),
            "--repo",
            str(repo),
            "--ref",
            "HEAD",
            "--pi-home",
            str(pi_home),
            "--no-prune",
        ],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 1, result.stdout
    assert "DRIFT unmanaged" in result.stdout
    assert (pi_home / "orphan.ts").exists()


def test_dry_run_changes_nothing(tmp_path: Path) -> None:
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()
    (pi_home / "solo.ts").write_text("// tampered\n")

    result = subprocess.run(
        [
            sys.executable,
            str(SYNC),
            "--repo",
            str(repo),
            "--ref",
            "HEAD",
            "--pi-home",
            str(pi_home),
            "--dry-run",
        ],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert (pi_home / "solo.ts").read_text() == "// tampered\n"
    assert "dry-run" in result.stdout


def test_unknown_ref_is_not_clean(tmp_path: Path) -> None:
    """Unknown is not clean: a ref that does not exist must not read as a pass."""
    repo = _make_repo(tmp_path)
    pi_home = tmp_path / "pi"
    pi_home.mkdir()

    result = _verify(repo, pi_home, "--ref", "origin/does-not-exist")
    assert result.returncode == 2, result.stdout + result.stderr


def test_the_real_repo_has_a_contract_that_maps_the_installed_harness(
    tmp_path: Path,
) -> None:
    """The estate's own repo: every tracked extension source has exactly one installed path."""
    sources = contract.repo_sources(contract.tree_paths(str(REPO), "HEAD"))
    assert sources, "the repo tracks no pi extension sources at all"
    for rel, repo_path in sources.items():
        assert rel and not rel.startswith("/"), repo_path
        assert "/" in rel or rel.endswith(".ts"), repo_path
