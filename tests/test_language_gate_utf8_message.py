"""Falsifier for #8302 run 47046264309 submit-lane crash: bin/language-gate must tolerate truncated UTF-8 commit messages."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATE = ROOT / "bin/language-gate"


def test_language_gate_handles_truncated_utf8_commit_message(tmp_path: Path) -> None:
    # Reproduce exact failure from agent-sandbox run 47046264309 (submit-lane):
    # byte-truncating a multi-byte UTF-8 arrow (`→`, e2 86 92) leaves an invalid trailing byte.
    msg = tmp_path / "COMMIT_EDITMSG"
    msg.write_bytes(
        b"feat(8302): enforce binding " + b"\xe2\x86" + b"\n\nX-Idp-Signed: deadbeef\n"
    )
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    proc = subprocess.run(
        [sys.executable, str(GATE), "--message-file", str(msg)],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, (
        f"rc={proc.returncode} out={proc.stdout} err={proc.stderr}"
    )
    assert "UnicodeDecodeError" not in proc.stderr
