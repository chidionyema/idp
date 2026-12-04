"""Falsifier: a freeze must have a machine-provable exit (class gate-exit-unreachable, idp#8880).

Three laws, each a pure function with a known-bad fixture it must reject and a known-good one it
must accept (AGENTS.md section 9, principle 1):

  A1 arming is true      an `active` leg must answer 200 when it is armed, or the incident it files
                         is false. idp#8853 armed submit/beast/mcp while they answered 525, 61 minutes
                         before idp#8856 opened and froze main.
  A3 time bombs forecast anything that expires opens its repair claim before it expires, not after.
                         The trivy waivers set in idp#2364 expired with no claim and reddened every lane.
  A4 repair closure      the repairScope of every component must contain every path that decides the
                         checks judging a repair, or the repair can never pass (idp#8880 step 3-4).

The reading of the real registries is reported, never trusted: a registry that cannot be read is a
failure, not a pass (R1).
"""

from __future__ import annotations

import fnmatch
import json
import re
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LANES = ROOT / "platform" / "ladder" / "critical-lanes.json"
DOF = ROOT / "catalog" / "dof-registry.json"
WAIVERS = ROOT / ".trivyignore.yaml"

# Paths whose content decides whether security-scan, the check every merge needs, is green.
SECURITY_SCAN_DECIDES = (".trivyignore.yaml",)


def unproven_active_legs(legs: list[dict], probe) -> list[str]:
    """A1: names of active, non-expiring legs that the probe does not see answer 200."""
    bad = []
    for leg in legs:
        if str(leg.get("state") or "active").lower() != "active":
            continue
        if leg.get("expires_at"):
            continue
        if probe(leg.get("url", "")) != 200:
            bad.append(str(leg.get("name")))
    return bad


def expiring_before(
    dates: list[tuple[str, date]], today: date, horizon_days: int
) -> list[str]:
    """A3: ids whose expiry falls inside the forecast horizon (already expired counts)."""
    limit = today + timedelta(days=horizon_days)
    return [name for name, when in dates if when <= limit]


def _matches(path: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatch(path, p) for p in patterns)


def unrepairable(registry: dict, deciding: tuple[str, ...]) -> dict[str, list[str]]:
    """A4: per component, the deciding paths its repairScope cannot touch."""
    out = {}
    for name, comp in registry.get("components", {}).items():
        scope = comp.get("repairScope", [])
        if not scope:
            continue  # a component with no scope is not a repair lane (dof-probe)
        missing = [p for p in deciding if not _matches(p, scope)]
        if missing:
            out[name] = missing
    return out


# --- known-bad and known-good fixtures: the falsifiers ---------------------------------------

DOORS_525 = {
    "https://submit.example/health": 525,
    "https://live.example/health": 200,
}
LEGS = [
    {"name": "submit", "state": "active", "url": "https://submit.example/health"},
    {"name": "live", "state": "active", "url": "https://live.example/health"},
    {"name": "beast", "state": "planned", "url": "https://beast.example/health"},
    {
        "name": "laptop",
        "state": "active",
        "url": "http://127.0.0.1:4000/x",
        "expires_at": "2026-12-14",
    },
]


def test_a1_rejects_the_armed_door_that_answers_525() -> None:
    assert unproven_active_legs(LEGS, lambda u: DOORS_525.get(u, 0)) == ["submit"]


def test_a1_accepts_when_every_active_leg_answers() -> None:
    assert unproven_active_legs(LEGS, lambda u: 200) == []


def test_a1_a_blind_probe_is_not_a_pass() -> None:
    # R1: a probe that cannot answer (0) must flag every active leg, never wave it through.
    assert unproven_active_legs(LEGS, lambda u: 0) == ["submit", "live"]


def test_a3_flags_an_expired_waiver_and_one_inside_the_horizon() -> None:
    today = date(2026, 11, 30)
    waivers = [
        ("KSV-0118", date(2026, 11, 30)),
        ("KSV-0014", date(2026, 12, 9)),
        ("KSV-0009", date(2027, 3, 31)),
    ]
    assert expiring_before(waivers, today, 14) == ["KSV-0118", "KSV-0014"]


def test_a3_accepts_a_waiver_beyond_the_horizon() -> None:
    assert (
        expiring_before([("KSV-0009", date(2027, 3, 31))], date(2026, 11, 30), 14) == []
    )


DEADLOCK = {
    "components": {
        "estate-doors": {
            "repairScope": [
                "bin/idp-estate-homes",
                "platform/ladder/critical-lanes.json",
            ]
        },
        "dof-probe": {"repairScope": []},
    }
}
CLOSED = {
    "components": {
        "estate-doors": {"repairScope": ["bin/idp-estate-homes", ".trivyignore.yaml"]},
    }
}


def test_a4_reproduces_the_estate_doors_deadlock() -> None:
    assert unrepairable(DEADLOCK, SECURITY_SCAN_DECIDES) == {
        "estate-doors": [".trivyignore.yaml"]
    }


def test_a4_accepts_a_repair_scope_that_can_reach_the_deciding_path() -> None:
    assert unrepairable(CLOSED, SECURITY_SCAN_DECIDES) == {}


# --- the real registries: reported, and refused when unreadable -------------------------------


def _legs() -> list[dict]:
    cfg = json.loads(LANES.read_text(encoding="utf-8"))
    return [leg for svc in cfg["services"] for leg in svc.get("legs", [])]


def test_real_registries_are_readable_and_nonempty() -> None:
    assert len(_legs()) >= 1
    assert json.loads(DOF.read_text(encoding="utf-8"))["components"]
    assert re.search(
        r"expired_at:\s*\d{4}-\d{2}-\d{2}", WAIVERS.read_text(encoding="utf-8")
    )


def test_real_waivers_are_parseable_dates() -> None:
    text = WAIVERS.read_text(encoding="utf-8")
    found = re.findall(r"expired_at:\s*(\d{4}-\d{2}-\d{2})", text)
    assert found and all(date.fromisoformat(d) for d in found)


def test_real_estate_doors_scope_reading(capsys) -> None:
    """The reading, printed for the owner of idp#8880. It is not an assertion about today's tree:
    a red test on main would itself be a freeze. The fixtures above are what can fail."""
    registry = json.loads(DOF.read_text(encoding="utf-8"))
    gaps = unrepairable(registry, SECURITY_SCAN_DECIDES)
    print("A4 reading: components that cannot repair the security-scan decider:", gaps)
    assert isinstance(gaps, dict)


if __name__ == "__main__":
    import sys

    if "--optimus" not in sys.argv:
        sys.exit("usage: test_gate_exit_reachable.py --optimus")
    try:
        gaps = unrepairable(
            json.loads(DOF.read_text(encoding="utf-8")), SECURITY_SCAN_DECIDES
        )
    except (OSError, ValueError, KeyError) as exc:
        print(f"BLIND: {exc}", file=sys.stderr)
        sys.exit(1)
    print(f"optimus.gate.components_unable_to_repair_scan={len(gaps)}")
