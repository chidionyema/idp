"""Verify Kimi's TP-MEMORY mitp-consolidationd crate is promoted into meridian-core-engines."""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINES = ROOT / "platform" / "meridian-core-engines"
CRATE = ENGINES / "crates" / "mitp-consolidationd"


def test_mitp_consolidationd_registered_in_workspace() -> None:
    cargo = (ENGINES / "Cargo.toml").read_text(encoding="utf-8")
    assert '"crates/mitp-consolidationd"' in cargo
    assert (CRATE / "Cargo.toml").is_file()
    assert (CRATE / "src" / "lib.rs").is_file()
    assert (CRATE / "src" / "main.rs").is_file()


def test_mitp_consolidationd_policy_and_zero_unsafe() -> None:
    policy_path = CRATE / "catalog" / "tp-memory.policy.json"
    policy = json.loads(policy_path.read_text(encoding="utf-8"))
    assert isinstance(policy, dict) and policy
    for rs in (CRATE / "src").glob("*.rs"):
        text = rs.read_text(encoding="utf-8")
        assert "unsafe {" not in text, f"unexpected unsafe block in {rs.name}"
