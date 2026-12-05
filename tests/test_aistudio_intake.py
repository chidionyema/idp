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
