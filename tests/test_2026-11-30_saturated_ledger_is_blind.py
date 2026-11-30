"""2026-11-30 (#8856 RCA, P1): a full incident ledger silenced every new outage for 19 hours.

The tick sensed 4 failures, opened 0 ("the policy's cap (50) stops new ones") and exited 0, so the
workflow's Telegram step -- which pages the founder only on a non-zero rc -- never fired. A new
failure refused by the cap is now counted, the tick says BLIND, and `tick` exits 2.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

SOURCE = (
    Path(__file__).resolve().parents[1] / "platform/estate/libexec/incident-loop.py"
)
POLICY = Path(__file__).resolve().parents[1] / "catalog/incident-policy.json"
spec = importlib.util.spec_from_file_location("incident_loop_saturation", SOURCE)
assert spec and spec.loader
loop = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loop)


def _incident(name: str) -> dict:
    return {
        "id": loop.fingerprint("ci", "chidionyema/idp", name),
        "source": "ci",
        "repo": "chidionyema/idp",
        "severity": "critical",
        "blast": "main",
        "title": name,
        "url": f"https://example.invalid/{name}",
        "detail": {"run_id": name},
    }


def _saturate(monkeypatch, tmp_path, new_failures: list[str]):
    db = tmp_path / "incidents.db"
    policy = loop.load_policy(POLICY)
    policy["sense"] = {
        **policy["sense"],
        "max_open_incidents": 1,
        "max_new_per_tick": 10,
        "verify_per_tick": 0,
        "recover_per_tick": 1,
    }
    conn = loop.open_ledger(db)
    loop.record_incident(conn, _incident("the one open incident"), policy)
    conn.close()
    original_open = loop.open_ledger
    monkeypatch.setattr(loop, "open_ledger", lambda: original_open(db))
    monkeypatch.setattr(
        loop, "sense_ci", lambda repo, policy: [_incident(n) for n in new_failures]
    )
    monkeypatch.setattr(loop, "sense_identity", lambda repo, policy: [])
    monkeypatch.setattr(loop, "sense_doors", lambda policy: [])
    monkeypatch.setattr(loop.clock_guard, "commit", lambda: {"state": "ok"})
    monkeypatch.setattr(loop, "raise_ticket", lambda *a: 1)
    monkeypatch.setattr(loop, "dispatch_incident", lambda *a: ("", ""))
    monkeypatch.setattr(loop, "verify_incident", lambda *args: False)
    monkeypatch.setattr(loop, "load_policy", lambda *a, **k: policy)
    return policy


def test_every_new_failure_the_cap_refuses_is_counted(monkeypatch, tmp_path):
    policy = _saturate(
        monkeypatch, tmp_path, ["door 525", "security-scan red", "trivy", "x"]
    )
    summary = loop.tick(policy, "chidionyema/idp")
    assert summary["opened"] == 0
    assert summary["blocked_by_cap"] == 4
    assert any(n.startswith("BLIND: 4 new failure(s)") for n in summary["notes"])


def test_a_saturated_tick_exits_blind_so_the_founder_is_paged(monkeypatch, tmp_path):
    _saturate(monkeypatch, tmp_path, ["door 525"])
    monkeypatch.setattr(
        loop, "resolve_repo", lambda *a, **k: "chidionyema/idp", raising=False
    )
    assert loop.main(["tick", "--repo", "chidionyema/idp"]) == 2


def test_an_unsaturated_tick_still_exits_zero(monkeypatch, tmp_path):
    policy = _saturate(monkeypatch, tmp_path, [])
    summary = loop.tick(policy, "chidionyema/idp")
    assert not summary.get("blocked_by_cap")
    assert loop.main(["tick", "--repo", "chidionyema/idp"]) == 0
