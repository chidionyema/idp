"""Falsifier tests for hardened bin/estate-cache-trim (idle Cargo target/ cleanup)."""

from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin" / "estate-cache-trim"
CARGO_TAG = (
    "Signature: 8a477f597d28d172789f06886806bc55\n"
    "# This file is a cache directory tag created by cargo.\n"
)


def test_estate_cache_trim_cargo_target_triple_guard(tmp_path: Path) -> None:
    fake_home = tmp_path / "home"
    brain = fake_home / ".gemini" / "antigravity-cli" / "brain" / "sess-1" / "scratch"
    old_tagged = brain / "crate-old" / "target"
    fresh_tagged = brain / "crate-fresh" / "target"
    old_untagged = brain / "crate-untagged" / "target"
    for d in (old_tagged, fresh_tagged, old_untagged):
        d.mkdir(parents=True)
        (d / "artifact.bin").write_bytes(b"x" * 64)

    (old_tagged / "CACHEDIR.TAG").write_text(CARGO_TAG, encoding="utf-8")
    (fresh_tagged / "CACHEDIR.TAG").write_text(CARGO_TAG, encoding="utf-8")

    # Age old_tagged and old_untagged beyond 60m (>90m old)
    stale_ts = time.time() - 95 * 60
    for d in (old_tagged, old_untagged):
        for p in [d, *d.rglob("*")]:
            os.utime(p, (stale_ts, stale_ts))

    env = dict(os.environ)
    env["HOME"] = str(fake_home)
    env["ESTATE_TRIM_TMPROOT"] = str(tmp_path / "tmproot")
    (tmp_path / "tmproot").mkdir()

    subprocess.run(
        ["/bin/sh", str(SCRIPT), "1"],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    assert not old_tagged.exists(), "idle Cargo-tagged target/ (>60m) must be removed"
    assert fresh_tagged.exists(), "fresh Cargo-tagged target/ (<60m) must be kept"
    assert old_untagged.exists(), (
        "untagged directory without Cargo CACHEDIR.TAG must never be removed"
    )
