"""One event loop runner for tests that start the router front (idp#7771, 2026-12-01).

Measured on Python 3.12 (CI 3.12.16, and reproduced here on 3.12.3): after a test's assertions
pass, asyncio.run's own teardown (_cancel_all_tasks) waits forever on a router-front task that
never finishes cancelling. lane-tests was cancelled at its 25-minute limit with the stack in
test_router_front_answers_inside_its_budget.py:270 and test_router_front_survives_every_single_loss.py:98.
The tests' verdicts are their assertions; this bounds the whole loop, teardown included, and
abandons a task that outlives cancellation by 5 s instead of letting it hold the suite.
"""

from __future__ import annotations

import asyncio


def run_bounded(coro, bound_s: float = 60.0):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(asyncio.wait_for(coro, bound_s))
    finally:
        pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
        for t in pending:
            t.cancel()
        if pending:
            loop.run_until_complete(asyncio.wait(pending, timeout=5))
        loop.close()
