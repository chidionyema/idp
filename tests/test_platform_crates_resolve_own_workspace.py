"""Every Cargo package under platform/ must resolve to a workspace cargo accepts.

idp#9122: the root Cargo.toml declares a workspace (crates/mitp-core, crates/meridian-gate).
Standalone crates below it that neither join it nor declare their own `[workspace]` make
cargo refuse with "current package believes it's in a workspace when it's not"; offline-gate
on main went red for platform/edge-runtime, platform/ground-truth and platform/voice-gate.
This test runs cargo's own resolver on every platform crate, so a new standalone crate
added without a `[workspace]` table fails here, at commit time, instead of on main.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CRATES = sorted(
    p.parent for p in (REPO / "platform").rglob("Cargo.toml") if "target" not in p.parts
)
FIXED = ("platform/edge-runtime", "platform/ground-truth", "platform/voice-gate")


def _workspace_root(crate: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - fixed argv, no shell
        ["cargo", "locate-project", "--workspace", "--message-format", "plain"],  # noqa: S607
        cwd=crate,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
        env={
            "PATH": os.environ.get("PATH", ""),
            "HOME": os.environ.get("HOME", ""),
            "RUSTUP_TOOLCHAIN": "stable",
        },
    )


def test_the_three_crates_are_their_own_workspace_roots() -> None:
    for rel in FIXED:
        text = (REPO / rel / "Cargo.toml").read_text(encoding="utf-8")
        assert text.lstrip().startswith("[workspace]"), (
            f"{rel}/Cargo.toml lost its [workspace] table"
        )


@pytest.mark.skipif(shutil.which("cargo") is None, reason="cargo is not on PATH")
@pytest.mark.parametrize(
    "crate", CRATES, ids=[str(c.relative_to(REPO)) for c in CRATES]
)
def test_cargo_resolves_a_workspace_for_every_platform_crate(crate: Path) -> None:
    out = _workspace_root(crate)
    assert out.returncode == 0, f"{crate.relative_to(REPO)}: {out.stderr.strip()}"
    root = Path(out.stdout.strip()).parent
    assert root == crate or root in crate.parents, (
        f"{crate.relative_to(REPO)} resolved to {root}"
    )
    assert root != REPO, (
        f"{crate.relative_to(REPO)} resolved to the root workspace it is not a member of"
    )
