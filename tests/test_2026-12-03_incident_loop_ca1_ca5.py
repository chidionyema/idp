"""Falsifiers for #7379: incident-loop must dispatch in cloud and enforce CA1-CA5 at settlement."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "incident_loop_ca", ROOT / "platform/estate/libexec/incident-loop.py"
)
assert SPEC and SPEC.loader
loop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(loop)


def _write_class_ledger(path: Path, classes: list[dict]) -> Path:
    path.write_text(
        json.dumps({"revision": "2026-12-03", "classes": classes}, indent=2),
        encoding="utf-8",
    )
    return path


def _make_incident(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    source: str = "ci",
    ticket: int = 7379,
    issue_class: str = "incident-controller-dispatch-disabled",
    ledger_classes: list[dict] | None = None,
):
    monkeypatch.setattr(loop, "now_iso", lambda: "2026-12-03T06:20:00Z")
    conn = loop.open_ledger(tmp_path / "incident.db")
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    ledger_path = _write_class_ledger(
        tmp_path / "issue-classes.json",
        ledger_classes if ledger_classes is not None else [],
    )
    policy["settlement"] = {
        "require_ca_chain": True,
        "class_ledger": str(ledger_path),
    }
    policy.setdefault("dispatch", {})["cloud_workflow"] = "agent-sandbox.yml"
    ident = loop.fingerprint(source, "chidionyema/idp", f"case-{source}-{ticket}")
    loop.record_incident(
        conn,
        {
            "id": ident,
            "source": source,
            "repo": "chidionyema/idp",
            "severity": "critical",
            "blast": "main",
            "title": f"test incident {ticket}",
            "url": f"https://github.com/chidionyema/idp/issues/{ticket}",
            "detail": {"run_id": 100, "issue_class": issue_class},
        },
        policy,
    )
    loop.set_field(conn, ident, ticket=ticket)
    return conn, policy, ident


def test_dispatch_disabled_env_is_refused_fail_closed(tmp_path, monkeypatch):
    conn, policy, ident = _make_incident(tmp_path, monkeypatch)
    monkeypatch.setenv("ESTATE_INCIDENT_DISPATCH", "0")
    try:
        with pytest.raises(loop.LoopError, match="DISPATCH_DISABLED_REFUSED"):
            loop.dispatch_incident(conn, policy, loop.get_incident(conn, ident))
        row = loop.get_incident(conn, ident)
        assert row["dispatch_leg"] == ""
        history = json.loads(row["history"] or "[]")
        assert any("dispatch-disabled-refused" in e.get("event", "") for e in history)
    finally:
        conn.close()


def test_cloud_incident_dispatches_agent_sandbox_workflow(tmp_path, monkeypatch):
    conn, policy, ident = _make_incident(tmp_path, monkeypatch, ticket=7379)
    monkeypatch.delenv("ESTATE_INCIDENT_DISPATCH", raising=False)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    calls: list[tuple[str, ...]] = []

    def fake_gh(argv, timeout=45):
        calls.append(tuple(argv))
        return 0, "", ""

    monkeypatch.setattr(loop, "run_gh", fake_gh)
    try:
        leg, ref = loop.dispatch_incident(conn, policy, loop.get_incident(conn, ident))
        assert leg == "cloud_sandbox"
        assert ref == "workflow:agent-sandbox.yml#issue=7379"
        assert calls, "expected gh workflow run call"
        assert calls[0][:3] == ("workflow", "run", "agent-sandbox.yml")
        assert "issue=7379" in calls[0]
        row = loop.get_incident(conn, ident)
        assert row["dispatch_leg"] == "cloud_sandbox"
        assert row["dispatch_ref"] == ref
    finally:
        conn.close()


def test_cloud_dispatch_failure_fails_closed_without_marking_handled(
    tmp_path, monkeypatch
):
    conn, policy, ident = _make_incident(tmp_path, monkeypatch, ticket=7379)
    monkeypatch.delenv("ESTATE_INCIDENT_DISPATCH", raising=False)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setattr(
        loop, "run_gh", lambda argv, timeout=45: (1, "", "403 forbidden")
    )
    try:
        leg, ref = loop.dispatch_incident(conn, policy, loop.get_incident(conn, ident))
        assert (leg, ref) == ("", "")
        row = loop.get_incident(conn, ident)
        assert row["dispatch_leg"] == ""
        history = json.loads(row["history"] or "[]")
        assert any("cloud-dispatch-failed" in e.get("event", "") for e in history)
    finally:
        conn.close()


def test_settlement_refuses_bare_ci_rerun_even_with_closed_class(tmp_path, monkeypatch):
    closed_class = {
        "class": "incident-controller-dispatch-disabled",
        "first_seen": "2026-11-17",
        "instances": ["idp#7379"],
        "gap": "cloud workflow disabled dispatch",
        "compensating_action": "enable cloud workflow dispatch and fail closed",
        "falsifier": "tests/test_2026-12-03_incident_loop_ca1_ca5.py",
        "owner": "platform",
        "surfaces": ["incident-loop"],
        "status": "closed",
        "recurrence_checks": ["2026-12-03"],
    }
    conn, policy, ident = _make_incident(
        tmp_path, monkeypatch, source="ci", ledger_classes=[closed_class]
    )
    monkeypatch.setattr(
        loop,
        "ci_resolved",
        lambda *a: (
            True,
            "original ci run 100 rerun attempt 2 on branch main is green",
        ),
    )
    monkeypatch.setattr(loop, "ticket_resolved", lambda row: (True, "closed"))
    try:
        assert not loop.verify_incident(conn, policy, loop.get_incident(conn, ident))
        row = loop.get_incident(conn, ident)
        assert row["state"] == "open"
        history = json.loads(row["history"] or "[]")
        assert any("CA_REFUSED_BARE_RERUN" in e.get("event", "") for e in history)
    finally:
        conn.close()


def test_settlement_refuses_door_quiet_window(tmp_path, monkeypatch):
    closed_class = {
        "class": "incident-controller-dispatch-disabled",
        "first_seen": "2026-11-17",
        "instances": ["idp#7379"],
        "gap": "door refused without fix",
        "compensating_action": "fixed door boundary",
        "falsifier": "tests/test_2026-12-03_incident_loop_ca1_ca5.py",
        "owner": "platform",
        "surfaces": ["door"],
        "status": "closed",
        "recurrence_checks": ["2026-12-03"],
    }
    conn, policy, ident = _make_incident(
        tmp_path, monkeypatch, source="door", ledger_classes=[closed_class]
    )
    monkeypatch.setattr(
        loop,
        "door_resolved",
        lambda *a: (True, "no refusal of this shape for 30 minutes"),
    )
    try:
        assert not loop.verify_incident(conn, policy, loop.get_incident(conn, ident))
        row = loop.get_incident(conn, ident)
        assert row["state"] == "open"
        history = json.loads(row["history"] or "[]")
        assert any("CA_REFUSED_QUIET_WINDOW" in e.get("event", "") for e in history)
    finally:
        conn.close()


def test_settlement_refuses_closed_ticket_without_ca_ledger_record(
    tmp_path, monkeypatch
):
    conn, policy, ident = _make_incident(
        tmp_path, monkeypatch, source="report", ledger_classes=[]
    )
    monkeypatch.setattr(
        loop, "ticket_resolved", lambda row: (True, "issue #7379 is closed")
    )
    try:
        assert not loop.verify_incident(conn, policy, loop.get_incident(conn, ident))
        assert loop.get_incident(conn, ident)["state"] == "open"
    finally:
        conn.close()


def test_settlement_refuses_incomplete_ca_record_missing_falsifier_or_recurrence(
    tmp_path, monkeypatch
):
    incomplete = {
        "class": "incident-controller-dispatch-disabled",
        "first_seen": "2026-11-17",
        "instances": ["idp#7379"],
        "gap": "cloud workflow disabled dispatch",
        "compensating_action": "enabled dispatch",
        "falsifier": "",
        "owner": "platform",
        "surfaces": ["incident-loop"],
        "status": "closed",
        "recurrence_checks": [],
    }
    conn, policy, ident = _make_incident(
        tmp_path, monkeypatch, source="ci", ledger_classes=[incomplete]
    )
    monkeypatch.setattr(
        loop,
        "ci_resolved",
        lambda *a: (True, "latest ci run 200 on original branch main is green"),
    )
    monkeypatch.setattr(
        loop, "ticket_resolved", lambda row: (True, "issue #7379 is closed")
    )
    try:
        assert not loop.verify_incident(conn, policy, loop.get_incident(conn, ident))
        assert loop.get_incident(conn, ident)["state"] == "open"
    finally:
        conn.close()


def test_settlement_accepts_source_recovery_with_complete_closed_ca1_ca5_record(
    tmp_path, monkeypatch
):
    complete = {
        "class": "incident-controller-dispatch-disabled",
        "first_seen": "2026-11-17",
        "instances": ["idp#7379"],
        "gap": "cloud workflow disabled dispatch",
        "compensating_action": "enable cloud agent-sandbox dispatch and refuse dispatch=0",
        "falsifier": "tests/test_2026-12-03_incident_loop_ca1_ca5.py",
        "owner": "platform",
        "surfaces": ["incident-loop"],
        "status": "closed",
        "recurrence_checks": ["2026-12-03"],
    }
    conn, policy, ident = _make_incident(
        tmp_path, monkeypatch, source="ci", ledger_classes=[complete]
    )
    monkeypatch.setattr(
        loop,
        "ci_resolved",
        lambda *a: (True, "latest ci run 200 on original branch main is green"),
    )
    monkeypatch.setattr(loop, "write_lesson", lambda *a: "journalled")
    monkeypatch.setattr(
        loop, "ticket_resolved", lambda row: (True, "issue #7379 is closed")
    )
    # Settlement needs an executed falsifier (idp#7771); its proof is stubbed to the recorded
    # outcome so the test makes no network call and never recurses into itself.
    ran = []
    monkeypatch.setattr(
        loop,
        "prove_falsifier",
        lambda settlement, repo, path: (ran.append(path), (True, "f" * 64, "ok"))[1],
    )
    try:
        assert loop.verify_incident(conn, policy, loop.get_incident(conn, ident))
        assert loop.get_incident(conn, ident)["state"] == "closed"
        assert ran == ["tests/test_2026-12-03_incident_loop_ca1_ca5.py"]
    finally:
        conn.close()
