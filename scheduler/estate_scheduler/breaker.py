"""The scheduler's circuit breaker and its missed-tick ledger, with no Dagster import.

idp#7799 (2026-11-30): three consecutive failures opened the breaker and every later
tick skipped "until someone launches the job by hand and it passes". Nobody had to
decide to turn a clock off: three failures did it, permanently and in silence. A
SkipReason lives only in the Dagster tick history, so a clock that went dark looked,
from every surface, like a clock with nothing to do. crew#539 measured the cost: 24
jobs dark, one for 18 hours after its fix had already landed.

Two rules close that hole:

1. The breaker is half-open, never shut. After it trips, the next tick still runs
   once the backoff since the last failed run has passed: one hour after the trip,
   doubling with every further failure, capped at 24 hours. A fixed job therefore
   re-closes its own breaker within a day, with no person and no edit. A broken one
   costs at most one run per backoff window.
2. A skipped tick is a recorded disposition, not silence. Every skip, whatever its
   cause (load, battery, breaker), appends one line to the missed-tick ledger with
   the clock, the instant and the reason, so a clock that is not running is a
   counted fact.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

TRIP = 3
PROBE_BASE_S = 3600
PROBE_CAP_S = 86400


def consecutive_failures(statuses: list[bool]) -> int:
    """Failures at the head of the run history, newest first. True means failed."""
    n = 0
    for failed in statuses:
        if not failed:
            break
        n += 1
    return n


def probe_wait_s(failures: int) -> int:
    """Seconds the breaker waits after the last failed run before it lets one run through."""
    if failures < TRIP:
        return 0
    return min(PROBE_BASE_S * 2 ** (failures - TRIP), PROBE_CAP_S)


def breaker_verdict(
    statuses: list[bool], last_run_at: float | None, now: float
) -> str | None:
    """None when the tick should run, otherwise the reason it skips.

    ``statuses`` is the row's recent run history, newest first (True = failed);
    ``last_run_at`` is the epoch second the newest of those runs started.
    """
    failures = consecutive_failures(statuses)
    if failures < TRIP:
        return None
    wait = probe_wait_s(failures)
    if last_run_at is None or now - last_run_at >= wait:
        return None
    due_in = int(wait - (now - last_run_at))
    return (
        f"circuit half-open after {failures} consecutive failures; "
        f"the next probe runs in {due_in}s (backoff {wait}s, cap {PROBE_CAP_S}s)"
    )


def record_skip(
    ledger: Path, label: str, reason: str, now: float | None = None
) -> dict:
    """Append one missed tick to the ledger and return the record written."""
    at = time.gmtime(time.time() if now is None else now)
    rec = {
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", at),
        "clock": label,
        "disposition": "skipped",
        "reason": reason[:500],
    }
    ledger.parent.mkdir(parents=True, exist_ok=True)
    with open(ledger, "a") as f:
        f.write(json.dumps(rec, sort_keys=True) + "\n")
    return rec
