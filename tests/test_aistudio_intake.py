"""Every AI Studio app and Drive bundle landed under intake/aistudio/ matches its manifest (idp#9343).

bin/aistudio-intake.mjs --verify reads intake/aistudio/MANIFEST.json and checks each landed archive's
sha256. These tests run it on the repository and, as a falsifier, on a copy with one archive altered.
"""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]
TOOL = ROOT / "bin" / "aistudio-intake.mjs"


def _verify(repo: pathlib.Path) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603 -- fixed argv, first-party tool
        ["node", str(TOOL), "--verify", "--repo", str(repo)],  # noqa: S607
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def test_every_landed_archive_matches_the_manifest():
    out = _verify(ROOT)
    assert out.returncode == 0, out.stdout + out.stderr
    assert "optimus.aistudio.intake_mismatched=0" in out.stdout
    manifest = json.loads((ROOT / "intake/aistudio/MANIFEST.json").read_text())
    landed = [p for p in manifest["pieces"] if p["status"] == "landed"]
    assert len(landed) >= 48
    assert all(p["path"].startswith("intake/aistudio/") for p in landed)


def test_every_piece_has_a_status_and_a_source():
    manifest = json.loads((ROOT / "intake/aistudio/MANIFEST.json").read_text())
    statuses = {"landed", "already_on_main", "duplicate", "empty"}
    assert all(
        p["status"] in statuses and p["source"].startswith("gemini-sync:")
        for p in manifest["pieces"]
    )


def test_an_altered_archive_is_caught(tmp_path):
    manifest = json.loads((ROOT / "intake/aistudio/MANIFEST.json").read_text())
    piece = next(p for p in manifest["pieces"] if p["status"] == "landed")
    target = tmp_path / piece["path"]
    target.parent.mkdir(parents=True)
    shutil.copy(ROOT / piece["path"], target)
    (tmp_path / "intake/aistudio/MANIFEST.json").write_text(
        json.dumps({"schema": manifest["schema"], "pieces": [piece]})
    )
    assert _verify(tmp_path).returncode == 0
    target.write_bytes(target.read_bytes() + b"x")
    out = _verify(tmp_path)
    assert out.returncode == 1
    assert "optimus.aistudio.intake_mismatched=1" in out.stdout


def test_intake_conserves_revisions_and_does_not_guess_from_directory_names(tmp_path):
    custody = tmp_path / "custody"
    custody.mkdir()
    repo = tmp_path / "target"
    (repo / "intake" / "example").mkdir(parents=True)

    def git(*args):
        subprocess.run(["git", "-C", str(custody), *args], check=True, capture_output=True)

    def run_intake():
        out = subprocess.run(
            ["node", str(TOOL), "--custody", str(custody), "--repo", str(repo), "--write"],
            capture_output=True, text=True, timeout=60, check=False,
        )
        assert out.returncode == 0, out.stdout + out.stderr
        return json.loads((repo / "intake/aistudio/MANIFEST.json").read_text())["pieces"]

    git("init", "-b", "main")
    git("config", "user.email", "fixture@example.invalid")
    git("config", "user.name", "Fixture")
    bundle = custody / "drive-custody/example.zip"
    bundle.parent.mkdir()
    bundle.write_bytes(b"first opaque archive")
    (custody / "app.js").write_text("export const value = 1;")
    git("add", ".")
    git("commit", "-m", "first")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    first = run_intake()
    assert len(first) == 1 and first[0]["status"] == "landed"
    first_path = repo / first[0]["path"]
    bundle.write_bytes(b"second opaque archive")
    git("add", ".")
    git("commit", "-m", "second")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    second = run_intake()
    assert len(second) == 2
    assert first_path.read_bytes() == b"first opaque archive"
    assert len({p["path"] for p in second}) == 2
    assert run_intake() == second
    assert _verify(repo).returncode == 0


def test_historical_unrecovered_sources_are_not_dropped(tmp_path):
    custody = tmp_path / "custody"
    custody.mkdir()
    repo = tmp_path / "target"
    manifest = repo / "intake/aistudio/MANIFEST.json"
    manifest.parent.mkdir(parents=True)
    old = {"source": "gemini-sync:main:drive-custody/old.zip", "kind": "drive-bundle",
           "slug": "old", "status": "already_on_main", "sha256": "a" * 64,
           "path": "intake/old/", "bytes": 12}
    manifest.write_text(json.dumps({"schema": "idp.aistudio-intake.v1", "pieces": [old]}))
    def git(*args):
        subprocess.run(["git", "-C", str(custody), *args], check=True, capture_output=True)
    git("init", "-b", "main")
    git("config", "user.email", "fixture@example.invalid")
    git("config", "user.name", "Fixture")
    (custody / "app.js").write_text("export const value = 1;")
    git("add", ".")
    git("commit", "-m", "single source file")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    git("update-ref", "refs/remotes/origin/aistudio/12345678", "HEAD")
    out = subprocess.run(["node", str(TOOL), "--custody", str(custody), "--repo", str(repo), "--write"],
                         capture_output=True, text=True, timeout=60, check=False)
    assert out.returncode == 0, out.stdout + out.stderr
    pieces = json.loads(manifest.read_text())["pieces"]
    assert old in pieces
    assert any(p["kind"] == "aistudio-app" and p["status"] == "landed" and p["files"] == 1 for p in pieces)
    assert "optimus.aistudio.intake_unlanded=1" in out.stdout
