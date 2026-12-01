"""Falsifiers for policy/founder-config.v1.json (Founder configurability contract)."""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CFG_PATH = ROOT / "policy" / "founder-config.v1.json"

SECRET_VALUE_RE = re.compile(
    r"(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})"
)
PERSONAL_PATH_RE = re.compile(r"/Users/[A-Za-z0-9._-]+/")


def test_founder_config_schema_and_bounds() -> None:
    raw = CFG_PATH.read_text(encoding="utf-8")
    assert raw.isascii(), "founder-config.v1.json must remain pure ASCII"
    assert not SECRET_VALUE_RE.search(raw), "secret literal found in founder config"
    assert not PERSONAL_PATH_RE.search(raw), (
        "personal /Users/ path found in founder config"
    )
    assert "meridianlabs.cloud" not in raw and "mumchimp.com" not in raw, (
        "zone literal must never be hardcoded in policy/founder-config.v1.json"
    )

    cfg = json.loads(raw)
    assert cfg["schema"] == "founder_config_v1"
    assert cfg["schema_version"] == 1

    disk = cfg["disk_barrier"]
    assert 50.0 <= disk["ceiling_pct"] <= 90.0
    assert 512 <= disk["enospc_hard_floor_mb"] < disk["min_free_mb"]

    leases = cfg["lease_bounds"]
    assert 1 <= leases["default_max_turns"] <= leases["hard_max_turns"] <= 20
    assert 1 <= leases["max_files_per_change"] <= 5
    assert 1 <= leases["max_delivery_minutes"] <= 30

    billing = cfg["billing_isolation"]
    assert billing["forbid_cross_class_fallbacks"] is True
    sub = set(billing["subscription_providers"])
    metered = set(billing["metered_providers"])
    free = set(billing["free_floor_providers"])
    assert sub and metered and free
    assert not (sub & metered), f"billing overlap sub/metered: {sub & metered}"
    assert not (sub & free), f"billing overlap sub/free: {sub & free}"
    assert not (metered & free), f"billing overlap metered/free: {metered & free}"

    settle = cfg["settlement_controls"]
    assert settle["refuse_proxy_green_urls"] is True
    assert 0.0 < settle["holdout_control_arm_ratio"] < 1.0
    assert settle["max_false_green_rate"] == 0.0

    mining = cfg["mining_programme"]
    assert mining["non_destructive_originals"] is True
    assert len(mining["layers"]) == 7
