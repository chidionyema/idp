"""bin/drive-custody-operate gives every artifact in Drive custody one measured verdict (idp#9317).

Founder, 2026-12-04: "we need to get operational everything that lands". Custody was a folder
nothing read. These falsifiers build a throwaway repo and throwaway bundles, so they hold with no
network, no Drive and no real bundle, and each pins a refusal that protects the estate:

  * a bundle that carries a green proof and only new paths is a CANDIDATE, with the exact command;
  * a file that already exists is NEVER overwritten (the lightspeed bundle carried its own commit
    gate), and a guarded path is never touched: both are NEEDS_DECISION, nothing applied;
  * a failing proof is FAILING with the first error, and "no runnable proof" is UNPROVEN, never a pass;
  * a zip that escapes its folder is UNPACKABLE, and the repo is left exactly as it was.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import pathlib
import subprocess
import zipfile

import pytest

TOOL = pathlib.Path(__file__).resolve().parents[1] / "bin" / "drive-custody-operate"


def _load():
    loader = importlib.machinery.SourceFileLoader("drive_custody_operate", str(TOOL))
    spec = importlib.util.spec_from_loader("drive_custody_operate", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


dco = _load()


def _git(repo, *args):
    env = {
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
        "PATH": "/usr/bin:/bin:/usr/local/bin",
        "HOME": str(repo),
    }
    subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, env=env
    )


@pytest.fixture()
def repo(tmp_path):
    root = tmp_path / "repo"
    (root / "bin").mkdir(parents=True)
    (root / "bin" / "idp-guarded-paths").write_text(
        "#!/usr/bin/env bash\ncat <<'P'\n.githooks/\nbin/idp-auth\nP\n"
    )
    (root / "bin" / "existing-tool").write_text("original\n")
    (root / "README.md").write_text("repo\n")
    _git(root, "init", "-q")
    _git(root, "add", "-A")
    _git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base")
    return root


def _zip(path: pathlib.Path, files: dict[str, str]):
    with zipfile.ZipFile(path, "w") as zf:
        for name, text in files.items():
            zf.writestr(name, text)
    return path


def _custody(tmp_path):
    folder = tmp_path / "custody"
    folder.mkdir()
    return folder


def _judge(repo, bundle):
    return dco.judge_bundle(str(bundle), str(repo), dco.guarded_prefixes(str(repo)))


GREEN = "def test_it():\n    assert 1 + 1 == 2\n"
RED = "def test_it():\n    assert 1 + 1 == 3\n"


def test_a_bundle_of_new_paths_with_a_green_proof_is_a_candidate(repo, tmp_path):
    z = _zip(
        _custody(tmp_path) / "ok.zip",
        {"pkg/__init__.py": "", "tests/test_pkg.py": GREEN},
    )
    r = _judge(repo, z)
    assert r["status"] == "CANDIDATE", r
    assert r["proof_command"] == "python3 -m pytest -q tests/test_pkg.py"
    assert r["files"] == ["pkg/__init__.py", "tests/test_pkg.py"]


def test_a_wrapper_folder_is_the_archives_not_a_repo_path(repo, tmp_path):
    z = _zip(
        _custody(tmp_path) / "wrapped.zip",
        {"v1/pkg/__init__.py": "", "v1/tests/test_pkg.py": GREEN},
    )
    r = _judge(repo, z)
    assert r["status"] == "CANDIDATE" and "tests/test_pkg.py" in r["files"], r


def test_a_zip_whose_only_content_is_a_repo_folder_keeps_that_folder(repo, tmp_path):
    """tests/ is a place in the repo, not an archive wrapper: stripping it hid the proof, and a
    failing bundle read UNPROVEN instead of FAILING."""
    z = _zip(_custody(tmp_path) / "only-tests.zip", {"tests/test_pkg.py": RED})
    r = _judge(repo, z)
    assert r["status"] == "FAILING", r


def test_an_existing_file_is_never_overwritten(repo, tmp_path):
    z = _zip(
        _custody(tmp_path) / "clash.zip",
        {"bin/existing-tool": "replaced\n", "tests/test_pkg.py": GREEN},
    )
    r = _judge(repo, z)
    assert r["status"] == "NEEDS_DECISION", r
    assert r["differs"] == ["bin/existing-tool"] and "decision" in r
    assert (repo / "bin" / "existing-tool").read_text() == "original\n"


def test_a_guarded_path_is_never_touched_even_when_new(repo, tmp_path):
    z = _zip(
        _custody(tmp_path) / "guard.zip",
        {".githooks/pre-push": "x\n", "tests/test_pkg.py": GREEN},
    )
    r = _judge(repo, z)
    assert r["status"] == "NEEDS_DECISION" and r["guarded"] == [".githooks/pre-push"], r
    assert not (repo / ".githooks").exists()


def test_the_commit_gate_is_always_a_decision_whatever_the_guarded_list_says(
    repo, tmp_path
):
    z = _zip(
        _custody(tmp_path) / "gate.zip",
        {"bin/verify_three_proofs.py": "x=1\n", "tests/test_pkg.py": GREEN},
    )
    assert _judge(repo, z)["status"] == "NEEDS_DECISION"


def test_a_failing_proof_is_failing_with_the_first_error(repo, tmp_path):
    z = _zip(_custody(tmp_path) / "red.zip", {"tests/test_pkg.py": RED})
    r = _judge(repo, z)
    assert r["status"] == "FAILING", r
    assert "exited" in r["detail"] and "assert" in r["detail"]


def test_a_bundle_with_no_runnable_proof_is_unproven_never_a_candidate(repo, tmp_path):
    z = _zip(
        _custody(tmp_path) / "ts.zip",
        {"src/a.ts": "export {}\n", "test/a.test.ts": "x\n"},
    )
    r = _judge(repo, z)
    assert r["status"] == "UNPROVEN", r
    assert r["unrunnable_proofs"] == ["test/a.test.ts"]


def test_a_verify_script_is_run_as_the_proof(repo, tmp_path):
    z = _zip(
        _custody(tmp_path) / "v.zip", {"tests/verify_x.py": "import sys\nsys.exit(0)\n"}
    )
    r = _judge(repo, z)
    assert (
        r["status"] == "CANDIDATE" and r["proof_command"] == "python3 tests/verify_x.py"
    ), r


@pytest.mark.parametrize("name", ["../escape.py", "/abs.py", "a/../../b.py"])
def test_a_path_that_escapes_the_folder_is_unpackable(repo, tmp_path, name):
    z = _zip(_custody(tmp_path) / "slip.zip", {name: "x\n"})
    r = _judge(repo, z)
    assert r["status"] == "UNPACKABLE" and "escapes" in r["detail"], r


def test_a_file_that_is_not_a_zip_is_unpackable(repo, tmp_path):
    bad = _custody(tmp_path) / "bad.zip"
    bad.write_bytes(b"not a zip")
    assert _judge(repo, bad)["status"] == "UNPACKABLE"


def test_a_run_leaves_the_repo_and_its_worktree_list_as_it_was(repo, tmp_path):
    z = _zip(_custody(tmp_path) / "ok.zip", {"tests/test_pkg.py": GREEN})
    before = subprocess.run(
        ["git", "-C", str(repo), "worktree", "list"], capture_output=True, text=True
    ).stdout
    _judge(repo, z)
    after = subprocess.run(
        ["git", "-C", str(repo), "worktree", "list"], capture_output=True, text=True
    ).stdout
    assert before == after
    assert not (repo / "tests").exists()


def test_documents_are_preserved_and_hashed_not_applied(repo, tmp_path):
    folder = _custody(tmp_path)
    (folder / "SPEC.md").write_text("# spec\n")
    (folder / "empty.py").write_text("")
    out = dco.operate(str(folder), str(repo))
    assert out["counts"]["REFERENCE"] == 2 and out["artifacts"] == 2
    assert all(len(r["sha256"]) == 64 for r in out["receipts"])


def test_the_sync_ledger_is_read_as_the_syncs_own_state_not_judged_as_an_artifact(
    repo, tmp_path
):
    folder = _custody(tmp_path)
    (folder / "SPEC.md").write_text("# spec\n")
    (folder / "_sync-state.json").write_text(
        '{"cursor_after": "2026-11-20T00:00:00.000Z", "window_hours": 24, "committed": 3, '
        '"window_drained": true, "at_head": false, "run_at": "2026-12-04T21:30:00.000Z", "schema": "v2", "evil": "x"}'
    )
    out = dco.operate(str(folder), str(repo))
    assert out["artifacts"] == 1, "the ledger is not an artifact"
    st = out["sync_state"]
    assert (
        st["committed"] == 3 and st["window_drained"] is True and st["at_head"] is False
    )
    assert "evil" not in st, "only the known fields are carried"


@pytest.mark.parametrize(
    "body", ["not json", "[1, 2]", "{}", '{"committed": "3", "window_drained": 1}']
)
def test_a_malformed_sync_ledger_is_none_or_drops_the_badly_typed_fields(
    repo, tmp_path, body
):
    folder = _custody(tmp_path)
    (folder / "_sync-state.json").write_text(body)
    st = dco.operate(str(folder), str(repo))["sync_state"]
    assert st is None or ("committed" not in st and "window_drained" not in st)


def test_a_custody_with_no_ledger_has_no_sync_state(repo, tmp_path):
    folder = _custody(tmp_path)
    (folder / "SPEC.md").write_text("# spec\n")
    assert dco.operate(str(folder), str(repo))["sync_state"] is None


def test_the_cli_prints_one_line_each_and_a_summary_and_writes_receipts(repo, tmp_path):
    folder = _custody(tmp_path)
    _zip(folder / "ok.zip", {"tests/test_pkg.py": GREEN})
    _zip(folder / "red.zip", {"tests/test_pkg.py": RED})
    (folder / "SPEC.md").write_text("# spec\n")
    receipts = tmp_path / "r.json"
    done = subprocess.run(
        [
            "python3",
            str(TOOL),
            "--custody",
            str(folder),
            "--repo",
            str(repo),
            "--out",
            str(receipts),
        ],
        capture_output=True,
        text=True,
    )
    assert done.returncode == 0, done.stderr
    lines = done.stdout.strip().splitlines()
    assert any(l.startswith("CANDIDATE") and "ok.zip" in l for l in lines)
    assert any(l.startswith("FAILING") and "red.zip" in l for l in lines)
    assert (
        lines[-1]
        == "summary  CANDIDATE=1 NEEDS_DECISION=0 FAILING=1 UNPROVEN=0 UNPACKABLE=0 REFERENCE=1"
    )
    assert json.loads(receipts.read_text())["counts"]["CANDIDATE"] == 1


def test_a_missing_custody_folder_is_blind_not_green(repo, tmp_path):
    done = subprocess.run(
        [
            "python3",
            str(TOOL),
            "--custody",
            str(tmp_path / "nope"),
            "--repo",
            str(repo),
        ],
        capture_output=True,
        text=True,
    )
    assert done.returncode == 2 and done.stdout.startswith("BLIND")
