"""Contract falsifiers for catalog/incident-policy.json and catalog/issue-classes.json (#7379, #8302)."""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_incident_policy_uses_cloud_router_and_enforces_ca_settlement():
    policy = json.loads(
        (ROOT / "catalog/incident-policy.json").read_text(encoding="utf-8")
    )
    routers = policy["dispatch"]["routers"]
    assert routers[0] == "https://llm.meridianlabs.cloud"
    assert not any("mumchimp.com" in r for r in routers)
    assert policy["dispatch"]["cloud_workflow"] == "agent-sandbox.yml"
    settlement = policy["settlement"]
    assert settlement["require_ca_chain"] is True
    assert settlement["class_ledger"] == "catalog/issue-classes.json"


def test_issue_classes_ledger_registers_7379_and_8302_classes():
    ledger = json.loads(
        (ROOT / "catalog/issue-classes.json").read_text(encoding="utf-8")
    )
    by_class = {entry["class"]: entry for entry in ledger["classes"]}
    assert "incident-controller-dispatch-disabled" in by_class
    assert "web-agent-unbound-egress" in by_class
    for name in ("incident-controller-dispatch-disabled", "web-agent-unbound-egress"):
        rec = by_class[name]
        assert rec["gap"]
        assert rec["compensating_action"]
        assert rec["falsifier"]
