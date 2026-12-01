"""Falsifier: platform/ladder/critical-lanes.json arms DOF on active meridianlabs.cloud doors."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import json
import sys
import urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LANES = ROOT / "platform" / "ladder" / "critical-lanes.json"


def _load_homes():
    path = ROOT / "bin" / "idp-estate-homes"
    loader = importlib.machinery.SourceFileLoader(
        "idp_estate_homes_dof_test", str(path)
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[loader.name] = mod
    loader.exec_module(mod)
    return mod


def test_critical_lanes_uses_meridianlabs_and_monitors_active_doors() -> None:
    cfg = json.loads(LANES.read_text(encoding="utf-8"))
    assert cfg.get("zone_default") == "meridianlabs.cloud", cfg.get("zone_default")

    by_svc = {s["service"]: s for s in cfg.get("services", [])}
    assert "llm-router" in by_svc
    assert "otto" in by_svc
    assert "estate-doors" in by_svc, "estate-doors missing from critical-lanes.json"

    router_legs = {leg["url"]: leg for leg in by_svc["llm-router"]["legs"]}
    assert "https://llm.{zone}/health" in router_legs
    assert router_legs["https://llm.{zone}/health"].get("state", "active") == "active"
    assert (
        router_legs["https://lifeboat-llm.{zone}/health"].get("state", "active")
        == "active"
    )

    door_legs = {leg["url"]: leg for leg in by_svc["estate-doors"]["legs"]}
    assert "https://live.{zone}/health" in door_legs, "missing live state door"
    assert door_legs["https://live.{zone}/health"].get("state", "active") == "active"
    assert any(
        leg.get("provider") != "cloudflare" for leg in by_svc["estate-doors"]["legs"]
    ), "estate-doors must keep a cross-provider leg"


def test_http_525_on_active_door_grades_measured_fail(monkeypatch) -> None:
    """DOF falsifier: an HTTP 525 on an active door must grade MEASURED_FAIL."""
    homes = _load_homes()

    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 525, "SSL Handshake Failed", hdrs=None, fp=None
        )

    monkeypatch.setattr(homes.urllib.request, "urlopen", fake_urlopen)
    cfg = homes.load_config(LANES)
    zone = homes._zone(cfg, {})
    assert zone == "meridianlabs.cloud"
    doors = next(s for s in cfg["services"] if s["service"] == "estate-doors")
    for leg in doors[
        "legs"
    ]:  # the falsifier is about an ACTIVE door, whatever the ladder says today
        leg["state"] = "active"
    rows = homes.grade_service(doors, {}, timeout=1.0, zone=zone)
    live_row = next(r for r in rows if "live state" in r["leg"])
    assert live_row["verdict"] == homes.FAIL, live_row
    assert "525" in live_row["detail"]


def test_a_planned_door_with_no_origin_is_not_provisioned_never_a_freeze(
    monkeypatch,
) -> None:
    """idp#7771: the same HTTP 525 is MEASURED_FAIL on an active leg and NOT_PROVISIONED on a
    planned one -- the freeze guards what exists, never a home the estate does not have."""
    homes = _load_homes()

    def fake_urlopen(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 525, "SSL Handshake Failed", hdrs=None, fp=None
        )

    monkeypatch.setattr(homes.urllib.request, "urlopen", fake_urlopen)
    assert homes.probe("https://submit.x/health", planned=False)[0] == homes.FAIL
    assert (
        homes.probe("https://submit.x/health", planned=True)[0] == homes.NOT_PROVISIONED
    )


def test_only_the_standing_rules_job_ever_wrote_an_unbuilt_move() -> None:
    """idp#7771: the cheapest way past a freeze must not be hand-editing the ladder. Every
    `unbuilt` block on a leg was written by the estate-standing-rules job, by git's own record."""
    import subprocess

    import pytest

    cfg = json.loads(LANES.read_text(encoding="utf-8"))
    moves = [
        leg["unbuilt"]
        for svc in cfg["services"]
        for leg in svc["legs"]
        if leg.get("unbuilt")
    ]
    shallow = subprocess.run(
        ["git", "rev-parse", "--is-shallow-repository"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    ).stdout.strip()
    if moves and shallow == "true":
        # CI checks out full history, so there this is a failure, never a skip.
        (pytest.fail if os.environ.get("CI") else pytest.skip)(
            "needs full history (fetch-depth 0)"
        )
    for move in moves:
        authors = subprocess.run(
            [
                "git",
                "log",
                "--format=%an",
                "-S",
                f'"moved_at": "{move["moved_at"]}"',
                "--",
                str(LANES),
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
        ).stdout.split()
        assert authors and authors[-1] == "estate-standing-rules[bot]", (
            f"an unbuilt move not written by the standing-rules job: {move} (authors {authors})"
        )
