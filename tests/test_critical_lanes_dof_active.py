"""Falsifier: platform/ladder/critical-lanes.json arms DOF only on meridianlabs.cloud doors that have a home.

A host is a home only while a deployed worker serves it (AGENTS.md, infrastructure strategy).
submit, beast and mcp.{zone} pointed at the retired OKE origin and answered HTTP 525 with no
worker on main; #8853 armed DoF on them and froze every lane (idp#8856). This file no longer
depends on them: the 525 falsifier grades the live state door, which has a worker. The rule that
no active edge leg may lack a worker lands after the repair, with its own falsifier file.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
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
    assert "https://live.{zone}/health" in door_legs
    assert door_legs["https://live.{zone}/health"].get("state", "active") == "active"


def test_http_525_on_active_door_grades_measured_fail(monkeypatch) -> None:
    """DOF falsifier: an HTTP 525 on the live state door must grade MEASURED_FAIL."""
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
    rows = homes.grade_service(doors, {}, timeout=1.0, zone=zone)
    live_row = next(r for r in rows if "live state" in r["leg"])
    assert live_row["verdict"] == homes.FAIL, live_row
    assert "525" in live_row["detail"]
