"""The identify probe waits longer than the recovery host takes to pick up a command (idp#7387).

Run 46164202519 (2026-11-28) declared the recovery host BLIND although the host executed
every command it was given. OCI's own execution records for that run:

    chunk0  created 16:16:38.978  SUCCEEDED 16:17:23.043  runtime 6ms   ->  44s pickup
    chunk1  created 16:17:28.383  SUCCEEDED 16:21:34.324  runtime 4ms   -> 246s pickup

The workflow bounded each command at 180s, so chunk1 was reported `BLIND no terminal state
within 180s; last_state=ACCEPTED polls=12` at 16:20:28 -- 66s before the host answered.
The time was the VM.Standard.E2.1.Micro agent's pickup latency, not the script.

These tests hold the identify bound above the measured worst pickup with margin, and keep
it bounded so a truly silent agent is still BLIND within the job's timeout.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
WORKFLOW = REPO / ".github" / "workflows" / "recovery-data.yml"

# Measured in run 46164202519 from OCI command-execution time-created/time-updated.
MEASURED_PICKUP_S = (44, 246)
MARGIN = 2.0


def identify_budget(text: str) -> int:
    match = re.search(
        r'if \[ "\$MODE" = identify \]; then probe_budget=(\d+); fi', text
    )
    assert match, "recovery-data.yml no longer sets an identify probe_budget"
    return int(match.group(1))


def job_timeout_s(text: str) -> int:
    match = re.search(r"timeout-minutes:\s*(\d+)", text)
    assert match, "recovery-data.yml run job has no timeout-minutes"
    return int(match.group(1)) * 60


def test_identify_budget_exceeds_measured_pickup_with_margin() -> None:
    budget = identify_budget(WORKFLOW.read_text())
    assert budget >= MARGIN * max(MEASURED_PICKUP_S), (
        f"identify waits {budget}s per command; the host was measured taking "
        f"{max(MEASURED_PICKUP_S)}s to pick one up (run 46164202519)"
    )


def test_identify_budget_stays_bounded_inside_the_job() -> None:
    text = WORKFLOW.read_text()
    budget = identify_budget(text)
    # Run 46164202519 logged `payload=2696 chunk(s)=2`; each chunk is its own command
    # with its own bound. Allow twice that, so a silent agent is BLIND before the job
    # timeout rather than killed by it.
    assert 2 * 2 * budget < job_timeout_s(text)


def test_the_180s_bound_that_failed_run_46164202519_is_refused() -> None:
    """Falsifier: the bound that produced the false BLIND must fail this gate."""
    bad = 'if [ "$MODE" = identify ]; then probe_budget=180; fi'
    budget = identify_budget(bad)
    assert not budget >= MARGIN * max(MEASURED_PICKUP_S)
