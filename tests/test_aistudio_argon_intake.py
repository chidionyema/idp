"""AI Studio apps are integrated into argon from private custody, verified, and a rerun is a no-op (idp#9317).

bin/aistudio-argon-intake.mjs is run against a synthetic custody repository (aistudio/<id> branches)
and a synthetic argon checkout, the way the aistudio-argon-intake workflow runs it.
"""

from __future__ import annotations

import json
import pathlib
import subprocess

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
TOOL = ROOT / "bin" / "aistudio-argon-intake.mjs"


def _git(cwd: pathlib.Path, *args: str) -> str:
    return subprocess.run(  # noqa: S603 -- fixed git argv in a temporary repository
        [
            "git",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
            *args,
        ],  # noqa: S607
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def _tool(
    custody: pathlib.Path, argon: pathlib.Path, *flags: str
) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603 -- fixed argv, first-party tool
        ["node", str(TOOL), "--custody", str(custody), "--argon", str(argon), *flags],  # noqa: S607
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def _custody(tmp: pathlib.Path, apps: dict[str, dict[str, str]]) -> pathlib.Path:
    origin = tmp / "origin"
    origin.mkdir()
    _git(origin, "init", "-q", "-b", "main")
    (origin / "README").write_text("custody\n")
    _git(origin, "add", "-A")
    _git(origin, "commit", "-qm", "init")
    for app_id, files in apps.items():
        _git(origin, "checkout", "-q", "--orphan", f"aistudio/{app_id}")
        _git(origin, "rm", "-rqf", ".")
        for path, body in files.items():
            (origin / path).parent.mkdir(parents=True, exist_ok=True)
            (origin / path).write_text(body)
        _git(origin, "add", "-A")
        _git(origin, "commit", "-qm", app_id)
    _git(origin, "checkout", "-q", "main")
    clone = tmp / "custody"
    _git(tmp, "clone", "-q", "--no-checkout", str(origin), str(clone))
    _git(
        clone,
        "fetch",
        "-q",
        "origin",
        "+refs/heads/aistudio/*:refs/remotes/origin/aistudio/*",
    )
    return clone


def test_apps_land_in_argon_layout_and_a_rerun_changes_nothing(tmp_path):
    custody = _custody(
        tmp_path,
        {
            "c7941f7d": {
                "src/App.tsx": "app",
                "metadata.json": "{}",
                "crates/x.rs": "fn",
            }
        },
    )
    argon = tmp_path / "argon"
    (argon / "src" / "aistudio").mkdir(parents=True)
    out = _tool(custody, argon, "--write")
    assert out.returncode == 0, out.stdout + out.stderr
    app = argon / "src" / "aistudio" / "c7941f7d"
    assert (app / "App.tsx").read_text() == "app"
    assert (app / "_root" / "metadata.json").read_text() == "{}"
    assert (app / "_root" / "crates" / "x.rs").read_text() == "fn"
    assert (
        json.loads((app / ".source.json").read_text())["branch"] == "aistudio/c7941f7d"
    )
    again = _tool(custody, argon, "--write")
    assert "integrated=0 current=1" in again.stdout
    verify = _tool(custody, argon, "--verify")
    assert verify.returncode == 0
    assert "optimus.aistudio.argon_mismatched=0" in verify.stdout


def test_a_changed_file_in_argon_is_caught_by_verify(tmp_path):
    custody = _custody(
        tmp_path, {"aaaaaaaa": {"src/App.tsx": "app", "index.html": "<x>"}}
    )
    argon = tmp_path / "argon"
    (argon / "src" / "aistudio").mkdir(parents=True)
    assert _tool(custody, argon, "--write").returncode == 0
    (argon / "src" / "aistudio" / "aaaaaaaa" / "App.tsx").write_text("tampered")
    verify = _tool(custody, argon, "--verify")
    assert verify.returncode == 1
    assert "optimus.aistudio.argon_mismatched=1" in verify.stdout


def test_an_app_with_no_source_is_not_integrated(tmp_path):
    custody = _custody(tmp_path, {"bbbbbbbb": {"metadata.json": "{}"}})
    argon = tmp_path / "argon"
    (argon / "src" / "aistudio").mkdir(parents=True)
    out = _tool(custody, argon, "--write")
    assert "empty=1" in out.stdout
    assert not (argon / "src" / "aistudio" / "bbbbbbbb").exists()


def test_the_workflow_writes_only_to_private_repositories_and_never_uploads_source():
    wf = yaml.safe_load(
        (ROOT / ".github/workflows/aistudio-argon-intake.yml").read_text()
    )
    text = (ROOT / ".github/workflows/aistudio-argon-intake.yml").read_text()
    assert "upload-artifact" not in text
    steps = wf["jobs"]["intake"]["steps"]
    token = next(s for s in steps if s.get("id") == "app")
    assert token["with"]["repositories"] == "gemini-sync,argon"
    intake = next(s for s in steps if s.get("id") == "intake")["run"]
    assert "--verify" in intake and intake.index("--verify") < intake.index("git push")
    assert "chidionyema/idp" not in intake
