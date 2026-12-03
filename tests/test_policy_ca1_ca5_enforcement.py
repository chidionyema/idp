"""Executable contract tests for catalog/incident-policy.json and catalog/issue-classes.json (#7379, #8302)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "incident_policy_runtime", ROOT / "platform/estate/libexec/incident-loop.py"
)
assert SPEC and SPEC.loader
loop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(loop)


def test_incident_policy_loads_and_probes_cloud_router_first(monkeypatch):
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    assert policy["dispatch"]["cloud_workflow"] == "agent-sandbox.yml"
    assert policy["settlement"]["require_ca_chain"] is True
    assert policy["settlement"]["class_ledger"] == "catalog/issue-classes.json"

    asked: list[str] = []

    class _Resp:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_urlopen(url, timeout=None):
        asked.append(url)
        return _Resp()

    monkeypatch.setattr(loop.urllib.request, "urlopen", fake_urlopen)
    ok, base = loop.router_probe(policy)
    assert ok is True
    assert base == "https://llm.meridianlabs.cloud"
    assert asked and asked[0].startswith("https://llm.meridianlabs.cloud")
    assert not any("mumchimp.com" in r for r in policy["dispatch"]["routers"])


def test_issue_classes_ledger_registers_7379_and_8302_classes():
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    ledger = json.loads(
        (ROOT / policy["settlement"]["class_ledger"]).read_text(encoding="utf-8")
    )
    by_class = {entry["class"]: entry for entry in ledger["classes"]}
    assert "incident-controller-dispatch-disabled" in by_class
    assert "web-agent-unbound-egress" in by_class
    for name in ("incident-controller-dispatch-disabled", "web-agent-unbound-egress"):
        rec = by_class[name]
        assert rec["gap"]
        assert rec["compensating_action"]
        assert rec["falsifier"]
