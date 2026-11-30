"""The time law: every open state has a deadline in seconds, and a breach escalates inside it.

Founder, 2026-11-30 20:26Z: main had been frozen for 27 hours and nothing in the estate counted
the time, so nothing escalated. "Everything must be bound strictly by time, seconds and
minutes ... use this example as the test case." FREEZE_20261129 below is that example, with
the timestamps read from GitHub: the evaluator must call every one of its states a breach.

    python3 tests/test_time_bound_law.py --optimus   # optimus.time.unbounded_breach_seconds=<n>
    python3 tests/test_time_bound_law.py --live      # the same evaluator on GitHub, now
"""

from __future__ import annotations

import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_LAW = json.loads((ROOT / "catalog" / "time-bounds.json").read_text())
BOUNDS = _LAW["bounds"]
SLA_MAX_S = _LAW["sla_max_s"]
assert SLA_MAX_S <= 300  # founder 2026-11-30: SLA is 5 minutes tops


def ts(s: str) -> float:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def evaluate(states: list[dict], now: float) -> list[dict]:
    """Each state is {kind, ref, since, [delivered, declared]}. Returns every breach with its
    age and overrun in seconds. A kind with no bound is itself a breach."""
    out = []
    for s in states:
        b = BOUNDS.get(s["kind"])
        age = int(now - ts(s["since"]))
        if b is None:
            out.append({**s, "age_s": age, "breach": "unbounded"})
            continue
        if s["kind"] == "clock_starved" and s["delivered"] * 2 >= s["declared"]:
            continue
        if age > b["bound_s"]:
            out.append(
                {**s, "age_s": age, "overrun_s": age - b["bound_s"], "breach": "late"}
            )
    return out


# The test case: the 2026-11-29/30 freeze, timestamps from the GitHub API on 2026-11-30.
FREEZE_NOW = ts("2026-11-30T20:27:00Z")
FREEZE_20261129 = [
    {"kind": "main_frozen", "ref": "main 064bf0a04", "since": "2026-11-29T17:17:11Z"},
    {"kind": "lane_incident_open", "ref": "idp#8856", "since": "2026-11-29T18:18:38Z"},
    {"kind": "decision_asked", "ref": "idp#8911", "since": "2026-11-30T17:43:47Z"},
    {"kind": "decision_unanswered", "ref": "idp#8911", "since": "2026-11-30T17:43:47Z"},
    {
        "kind": "clock_starved",
        "ref": "incident-loop.yml (4,19,34,49 * * * *)",
        "since": "2026-11-29T17:00:00Z",
        "delivered": 3,
        "declared": 109,
    },
]


def test_the_freeze_is_five_breaches():
    got = evaluate(FREEZE_20261129, FREEZE_NOW)
    assert [g["kind"] for g in got] == [s["kind"] for s in FREEZE_20261129]


def test_the_freeze_overran_its_bound_by_more_than_a_day():
    main = evaluate(FREEZE_20261129, FREEZE_NOW)[0]
    assert main["age_s"] == 97789 and main["overrun_s"] == 97489


def test_inside_the_bound_is_not_a_breach():
    s = [{"kind": "main_frozen", "ref": "m", "since": "2026-11-30T20:23:00Z"}]
    assert evaluate(s, FREEZE_NOW) == []


def test_a_state_with_no_bound_is_a_defect():
    s = [{"kind": "anything_new", "ref": "x", "since": "2026-11-30T20:26:59Z"}]
    assert evaluate(s, FREEZE_NOW)[0]["breach"] == "unbounded"


def test_a_clock_that_delivers_half_is_not_starved():
    s = [{**FREEZE_20261129[4], "delivered": 55}]
    assert evaluate(s, FREEZE_NOW) == []


def test_every_bound_is_seconds_and_names_its_escalation():
    for kind, b in BOUNDS.items():
        assert isinstance(b["bound_s"], int) and 0 <= b["bound_s"] <= SLA_MAX_S, kind
        assert b["on_breach"], kind


def dof_components_without_exit() -> list[str]:
    """DoF components whose refusal cannot name the exact resolving commands inside the SLA."""
    reg = json.loads((ROOT / "catalog" / "dof-registry.json").read_text())
    out = []
    for name, comp in sorted((reg.get("components") or {}).items()):
        sla = comp.get("slaSeconds")
        cmds = comp.get("exitCommands") or []
        if not (isinstance(sla, int) and 0 < sla <= SLA_MAX_S) or not cmds:
            out.append(name)
    return out


# The ratchet: components may gain their exit, none may lose it. Lower with every one fixed.
DOF_WITHOUT_EXIT_CEILING = 4


def test_no_dof_component_loses_its_exit():
    assert len(dof_components_without_exit()) <= DOF_WITHOUT_EXIT_CEILING


def _gh(path: str):
    out = subprocess.run(
        ["gh", "api", path], capture_output=True, text=True, timeout=20, check=True
    )
    return json.loads(out.stdout)


def live_states(repo: str = "chidionyema/idp") -> list[dict]:
    states = []
    head = _gh(f"repos/{repo}/commits/main")
    incidents = [
        i
        for i in _gh(f"repos/{repo}/issues?state=open&per_page=100")
        if i["title"].startswith("[lane]") and "is down" in i["title"]
    ]
    if incidents:
        states.append(
            {
                "kind": "main_frozen",
                "ref": f"main {head['sha'][:9]}",
                "since": head["commit"]["committer"]["date"],
            }
        )
    for i in incidents:
        states.append(
            {
                "kind": "lane_incident_open",
                "ref": f"#{i['number']}",
                "since": i["created_at"],
            }
        )
    for i in _gh(f"repos/{repo}/issues?state=open&per_page=100"):
        body = i.get("body") or ""
        if body.startswith("DECISION dec-") and "status: asked" in body:
            for kind in ("decision_asked", "decision_unanswered"):
                states.append(
                    {"kind": kind, "ref": f"#{i['number']}", "since": i["created_at"]}
                )
    return states


if __name__ == "__main__":
    import sys
    import time

    if "--live" in sys.argv:
        for b in evaluate(live_states(), time.time()):
            print(json.dumps(b, sort_keys=True))
    if "--optimus" in sys.argv:
        got = evaluate(FREEZE_20261129, FREEZE_NOW)
        print(f"optimus.time.freeze_case_breaches={len(got)}")
        print(
            f"optimus.dof.components_without_exit={len(dof_components_without_exit())}"
        )
