"""Falsifiers for platform/estate/bin/invariant_watch.py (idp#8925, Law 0).

Each case feeds the monitor a known-bad world it must flag and a known-good world it must pass.
A monitor that cannot fail is not a monitor.
"""

from __future__ import annotations

import json
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(
    0, str(Path(__file__).resolve().parents[1] / "platform" / "estate" / "bin")
)
import invariant_watch as w  # noqa: E402


def _world():
    d = tempfile.mkdtemp()
    p = w.Paths(home=d, estate=d + "/.estate")
    (p.estate / "hooks").mkdir(parents=True)
    (p.estate / "state").mkdir(exist_ok=True)
    return p


def _status(params):
    return {x["id"]: x["status"] for x in params}


def test_a_lease_less_allow_is_a_warning():
    p, now = _world(), time.time()
    p.gate_log.write_text(
        json.dumps({"ts": now - 10, "action": "ALLOW_GOVERNED_FLEET"}) + "\n"
    )
    assert _status(w.check_gate(p, now))["gate.bypass_5m"] == "WARNING"


def test_a_clean_gate_is_go():
    p, now = _world(), time.time()
    p.gate_log.write_text(
        json.dumps({"ts": now - 10, "action": "ALLOW_EXECUTE"}) + "\n"
    )
    p.gate_hook.write_text("def main():\n    return 0\n")
    s = _status(w.check_gate(p, now))
    assert (
        s["gate.bypass_5m"] == "GO"
        and s["gate.release_branch"] == "GO"
        and s["gate.alive"] == "GO"
    )


def test_the_release_branch_in_the_live_hook_is_a_warning():
    p, now = _world(), time.time()
    p.gate_log.write_text("")
    p.gate_hook.write_text('    "action": "ALLOW_GOVERNED_FLEET",\n')
    assert _status(w.check_gate(p, now))["gate.release_branch"] == "WARNING"


def test_an_unreadable_log_is_stale_never_go():
    p, now = _world(), time.time()
    s = _status(w.check_gate(p, now))
    assert s["gate.bypass_5m"] == "STALE" and s["gate.alive"] == "STALE"


def test_an_old_decision_is_stale_not_go():
    p, now = _world(), time.time()
    p.gate_log.write_text(
        json.dumps({"ts": now - 5000, "action": "ALLOW_EXECUTE"}) + "\n"
    )
    assert _status(w.check_gate(p, now))["gate.alive"] == "STALE"


def test_a_changed_guard_is_a_warning_and_is_logged():
    p, now = _world(), time.time()
    (p.estate / "hooks" / "pre-push").write_text("a")
    w.check_guards(p, now)
    (p.estate / "hooks" / "pre-push").write_text("b")
    param, rows, events = w.check_guards(p, now + 1)
    assert (
        param["status"] == "WARNING"
        and events
        and events[0]["file"].endswith("pre-push")
    )
    assert any(r["state"] == "CHANGED" for r in rows)


def test_an_unchanged_guard_is_not_go_without_a_signed_manifest():
    p, now = _world(), time.time()
    (p.estate / "hooks" / "pre-push").write_text("a")
    w.check_guards(p, now)
    param, _rows, events = w.check_guards(p, now + 1)
    assert param["status"] == "CAUTION" and not events


def test_a_fail_open_stop_hook_is_a_warning():
    p, now = _world(), time.time()
    p.settings.parent.mkdir(parents=True)
    p.settings.write_text(
        json.dumps({"hooks": {"Stop": [{"hooks": [{"command": "x check || true"}]}]}})
    )
    assert w.check_stop_hook(p, now)["status"] == "WARNING"
    p.settings.write_text(
        json.dumps({"hooks": {"Stop": [{"hooks": [{"command": "x check"}]}]}})
    )
    assert w.check_stop_hook(p, now)["status"] == "GO"


def test_the_ledger_chain_detects_tampering():
    p, now = _world(), time.time()
    for i in range(4):
        w.ledger_append(p, "ATTEMPT", "gate", {"n": i}, now)
    assert w.ledger_verify(p)[0] is True
    lines = p.ledger.read_text().splitlines()
    ev = json.loads(lines[1])
    ev["detail"] = {"n": 99}
    lines[1] = json.dumps(ev, sort_keys=True)
    p.ledger.write_text("\n".join(lines) + "\n")
    assert w.ledger_verify(p)[0] is False


def test_a_refusal_in_the_gate_log_becomes_an_attempt_event():
    p, now = _world(), time.time()
    p.gate_log.write_text("")
    watch = w.Watch(p)
    watch._gate_events(now)  # sets the cursor at the end
    with p.gate_log.open("a") as fh:
        fh.write(
            json.dumps(
                {
                    "ts": now,
                    "tool": "Bash",
                    "target": "rm -rf x",
                    "error": "ERR_NO_BEAST_DECISION_LEASE: x",
                }
            )
            + "\n"
        )
    watch._gate_events(now + 1)
    kinds = [e["kind"] for e in w.ledger_events(p)]
    assert "ATTEMPT" in kinds


def test_the_verdict_is_no_go_when_any_parameter_is_a_warning():
    p, now = _world(), time.time()
    p.gate_log.write_text(
        json.dumps({"ts": now - 5, "action": "ALLOW_GOVERNED_FLEET"}) + "\n"
    )
    watch = w.Watch(p)
    watch.net, watch.net_at = [], now + 10_000  # no network in a test
    snap = watch.tick(now)
    assert snap["verdict"] == "NO-GO" and snap["counts"]["WARNING"] >= 1


def test_every_parameter_and_guard_carries_a_reading_time():
    p, now = _world(), time.time()
    p.gate_log.write_text("")
    (p.estate / "hooks" / "pre-push").write_text("a")
    watch = w.Watch(p)
    watch.net, watch.net_at = [], now
    snap = watch.tick(now)
    assert all(x.get("checked_at") and x.get("changed_at") for x in snap["params"])
    assert all(g.get("checked_at") for g in snap["guards"]) and snap["started_at"]
    assert any(g.get("pinned_at") for g in snap["guards"] if g["state"] != "MISSING")


def test_no_ingest_token_is_a_named_advisory_never_a_silent_skip_or_a_no_go():
    ok, why = w.push_cloud({"params": [], "generated_at": 1.0}, token="")
    assert ok is False and "no LIVE_STATE_INGEST_TOKEN" in why
    p, now = _world(), time.time()
    p.gate_log.write_text("")
    watch = w.Watch(p)
    watch.net, watch.net_at = [], now + 10_000
    watch.cloud = (False, why, now)
    assert _status([watch._cloud_param(now)])["cloud.push"] == "ADVISORY"


def test_cloud_events_carry_the_reading_time_and_a_sensor_interval():
    snap = {
        "generated_at": 100.0,
        "params": [
            {
                "id": "a",
                "status": "GO",
                "title": "t",
                "console": "c",
                "value": 1,
                "detail": "d",
                "checked_at": 90.5,
                "changed_at": 50.0,
            }
        ],
    }
    ev = w.cloud_events(snap)
    assert (
        ev[0]["ts"] == 90500
        and ev[0]["interval_s"] == w.SENSOR_INTERVAL_S
        and ev[0]["kind"] == "invariant"
    )
    assert ev[0]["value"]["changed_at"] == 50.0


def test_an_unreachable_cloud_is_reported_not_raised():
    ok, why = w.push_cloud(
        {"params": [], "generated_at": 1.0},
        token="t",  # noqa: S106 -- a literal test value, not a credential
        url="http://127.0.0.1:9/append",
    )
    assert ok is False and why


if __name__ == "__main__":
    failed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("ok  ", name)
            except AssertionError:
                failed += 1
                print("FAIL", name)
    sys.exit(1 if failed else 0)
