"""idp#8936: a verdict announce must never outlive the bus it talks to.

2026-12-01: lane-tests named test_statuses_map_the_engines_verdicts and
test_a_refused_status_is_said_not_swallowed as the two tests that ran past 300 s on a clean
runner. report() -> _announce() -> nats.connect(max_reconnect_attempts=0), and nats-py treats 0
as "retry forever", so with no bus the call never returned.
"""

import asyncio
import sys
import time
import types

import greenlane.github as gg
from greenlane.github import GitHubBackend


class Quiet(GitHubBackend):
    def gh(self, path, method="GET", fields=None):
        return None


def test_an_announce_to_a_bus_that_never_answers_returns_and_says_so(
    monkeypatch, capsys
):
    async def never(*_a, **_k):
        await asyncio.sleep(3600)

    monkeypatch.setitem(sys.modules, "nats", types.SimpleNamespace(connect=never))
    monkeypatch.setattr(gg, "ANNOUNCE_BUDGET_S", 0.3)
    started = time.monotonic()
    Quiet("o/idp", ["test"])._announce("lane/x", "abc", "red", "why")
    assert time.monotonic() - started < 5
    assert "not published" in capsys.readouterr().err


def test_the_announce_budget_is_a_bound_not_a_wish():
    assert 0 < gg.ANNOUNCE_BUDGET_S <= 10
