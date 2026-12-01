"""The accepted-risk register's deadlines are measured before they bind, not discovered after.

idp#8876: two `.trivyignore.yaml` waivers carried `expired_at: 2026-11-30`. On that date
bin/estate-security-scan went red on every Greenlane candidate, a docs-only lane included,
though no lane had touched the six manifests (class gate-reds-on-time-not-the-lane, DBG-042).
Nothing had counted the deadline beforehand.

`expired()` and `expiring()` read the register as text, with no YAML dependency, so the
registered measure runs anywhere. The tests grade the reader on fixtures, never today's live
count: a test that asserted "no waiver has expired" would itself go red on time.
"""

from __future__ import annotations

import datetime as dt
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REGISTER = ROOT / ".trivyignore.yaml"

ENTRY = re.compile(r"^  - id: (?P<id>\S+)", re.M)
EXPIRY = re.compile(r"^    expired_at: (?P<date>\S+)\s*$", re.M)


def waivers(text: str) -> list[tuple[str, str | None]]:
    """(id, expired_at or None) for every register entry, in file order."""
    starts = [m.start() for m in ENTRY.finditer(text)] + [len(text)]
    out = []
    for a, b in zip(starts, starts[1:], strict=False):
        block = text[a:b]
        m = EXPIRY.search(block)
        out.append((ENTRY.match(block).group("id"), m.group("date") if m else None))
    return out


def expired(text: str, today: dt.date) -> list[str]:
    """Waivers trivy no longer honours on `today`. trivy treats `expired_at` as exclusive."""
    return [
        f"{wid} expired_at={d}"
        for wid, d in waivers(text)
        if d is not None and dt.date.fromisoformat(d) <= today
    ]


def expiring(text: str, today: dt.date, days: int = 14) -> list[str]:
    """Waivers that will stop suppressing their finding within `days`: the forecast."""
    horizon = today + dt.timedelta(days=days)
    return [
        f"{wid} expired_at={d}"
        for wid, d in waivers(text)
        if d is not None and today < dt.date.fromisoformat(d) <= horizon
    ]


FIXTURE = """misconfigurations:
  - id: KSV-0118   # dated in the past
    paths: ["a.yaml"]
    expired_at: 2026-11-30
  - id: KSV-0014   # dated soon
    paths: ["b.yaml"]
    expired_at: 2026-12-05
  - id: KSV-0041   # structural, no date
    paths: ["c.yaml"]
  - id: KSV-0050   # far future
    paths: ["d.yaml"]
    expired_at: 2027-03-31
"""


def test_a_waiver_dated_today_or_earlier_counts_as_expired():
    assert expired(FIXTURE, dt.date(2026, 11, 30)) == ["KSV-0118 expired_at=2026-11-30"]
    assert expired(FIXTURE, dt.date(2026, 11, 29)) == []


def test_the_forecast_names_what_binds_next_and_not_what_is_structural():
    assert expiring(FIXTURE, dt.date(2026, 11, 29)) == [
        "KSV-0118 expired_at=2026-11-30",
        "KSV-0014 expired_at=2026-12-05",
    ]
    assert expiring(FIXTURE, dt.date(2026, 12, 6)) == []


def test_every_entry_of_the_live_register_is_read_with_a_valid_date():
    text = REGISTER.read_text(encoding="utf-8")
    found = waivers(text)
    assert len(found) == text.count("\n  - id: ")
    assert found, "the register reader found no entries; it is reading nothing"
    for _wid, d in found:
        if d is not None:
            # A misspelt date must fail here, not silently never expire.
            dt.date.fromisoformat(d)
    bare = re.sub(r"#.*", "", text)
    assert "expires:" not in bare, "trivy 0.74.0 ignores `expires:`"


if __name__ == "__main__" and "--optimus" in __import__("sys").argv:
    # Registered measure security_scan.expired_waivers: waivers in the live register whose
    # deadline has passed, so security-scan reds every lane until the finding is fixed.
    # Soon-expiring waivers go to stderr as the forecast. Exit 0 with the line.
    import sys

    text = REGISTER.read_text(encoding="utf-8")
    today = dt.datetime.now(dt.UTC).date()
    for line in expiring(text, today):
        print(f"WARN  waiver binds within 14 days: {line}", file=sys.stderr)
    print(f"optimus.security_scan.expired_waivers={len(expired(text, today))}")
    sys.exit(0)
