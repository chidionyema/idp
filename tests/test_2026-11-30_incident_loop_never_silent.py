"""2026-11-30: a full ledger or a blind sensor must page, never pass as success.

idp#8856 sat 19 hours. The cloud incident loop sensed 4 failures on main and opened 0
("the ledger holds 50 open incidents; the policy's cap (50) stops new ones"), then exited 0,
so the Telegram step had nothing to say. Four repos' sensors answered HTTP 403 the same way.
A tick that dropped a sensed failure, or could not sense, is BLIND: exit 3, the reason named.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

SOURCE = (
    Path(__file__).resolve().parents[1] / "platform/estate/libexec/incident-loop.py"
)
POLICY = Path(__file__).resolve().parents[1] / "catalog/incident-policy.json"
spec = importlib.util.spec_from_file_location("incident_loop_never_silent", SOURCE)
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


def _quiet(monkeypatch, tmp_path, policy, sensed, sensor=None):
    db = tmp_path / "incidents.db"
    original_open = loop.open_ledger
    monkeypatch.setattr(loop, "open_ledger", lambda: original_open(db))

    def sense_ci(repo, row_policy):
        if sensor:
            raise loop.LoopError(sensor)
        return list(sensed)

    monkeypatch.setattr(loop, "sense_ci", sense_ci)
    monkeypatch.setattr(loop, "sense_identity", lambda repo, row_policy: [])
    monkeypatch.setattr(loop, "sense_doors", lambda row_policy: [])
    monkeypatch.setattr(loop.clock_guard, "commit", lambda: {"state": "ok"})
    monkeypatch.setattr(loop, "raise_ticket", lambda *a: None)
    monkeypatch.setattr(loop, "dispatch_incident", lambda *a: (None, None))
    monkeypatch.setattr(loop, "verify_incident", lambda *a: False)
    return db, original_open


def _policy(cap: int) -> dict:
    policy = loop.load_policy(POLICY)
    policy["sense"] = {
        **policy["sense"],
        "max_open_incidents": cap,
        "verify_per_tick": 0,
        "recover_per_tick": 0,
    }
    return policy


def test_a_failure_dropped_by_the_cap_is_counted_and_blind(monkeypatch, tmp_path):
    policy = _policy(1)
    db, original_open = _quiet(
        monkeypatch, tmp_path, policy, [_incident("a"), _incident("b")]
    )
    conn = original_open(db)
    loop.record_incident(conn, _incident("older"), policy)
    conn.close()

    result = loop.tick(policy, "chidionyema/idp")

    assert result["opened"] == 0
    assert result["unticketed"] == 2
    assert loop.tick_exit(result) == 3
    assert any("2 sensed failure(s) have no ticket" in n for n in result["blind"])


def test_the_cap_still_updates_incidents_already_open(monkeypatch, tmp_path):
    """The old `break` skipped every sensed row after the first new one, known ones too."""
    policy = _policy(1)
    known = _incident("known")
    db, original_open = _quiet(monkeypatch, tmp_path, policy, [_incident("new"), known])
    conn = original_open(db)
    loop.record_incident(conn, known, policy)
    before = len(json.loads(loop.get_incident(conn, known["id"])["history"]))
    conn.close()

    result = loop.tick(policy, "chidionyema/idp")

    conn = original_open(db)
    assert result["unticketed"] == 1
    assert len(json.loads(loop.get_incident(conn, known["id"])["history"])) > before
    conn.close()


def test_a_blind_sensor_is_not_success(monkeypatch, tmp_path):
    policy = _policy(50)
    _quiet(monkeypatch, tmp_path, policy, [], sensor="gh api pulls failed: HTTP 403")

    result = loop.tick(policy, "chidionyema/argon")

    assert loop.tick_exit(result) == 3
    assert result["blind"] == ["sensor: gh api pulls failed: HTTP 403"]


def test_a_clean_tick_is_success(monkeypatch, tmp_path):
    policy = _policy(50)
    _quiet(monkeypatch, tmp_path, policy, [_incident("fresh")])

    result = loop.tick(policy, "chidionyema/idp")

    assert result["opened"] == 1
    assert result["unticketed"] == 0
    assert result["blind"] == []
    assert loop.tick_exit(result) == 0
