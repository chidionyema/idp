"""A verdict announcement on the bus can never hold a landing, or a test run, hostage (idp#9130).

lane-tests run 47214855084 (PR #9150, 2026-12-03) hung 15 minutes in
tests/test_greenlane_github.py::test_statuses_map_the_engines_verdicts until pytest-timeout's
thread dump named the frame: GitHubBackend.report -> _announce -> asyncio.run(_pub()), on a
runner with nats-py installed and no bus. Locally nats-py is absent, the import fails at once,
and the test passed in milliseconds: a hang only the CI runner could see.
"""

from __future__ import annotations

import sys
import time
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from greenlane import github  # noqa: E402
from greenlane.github import GitHubBackend  # noqa: E402


def _a_bus_that_never_answers(monkeypatch) -> list[dict]:
    calls: list[dict] = []
    fake = types.ModuleType("nats")

    async def connect(*args, **kwargs):
        import asyncio

        calls.append(kwargs)
        await asyncio.Event().wait()  # never set: the connect never completes

    fake.connect = connect
    monkeypatch.setitem(sys.modules, "nats", fake)
    return calls


def test_an_unanswering_bus_releases_the_announcement_within_its_budget(
    monkeypatch, capsys
):
    calls = _a_bus_that_never_answers(monkeypatch)
    monkeypatch.setattr(github, "ANNOUNCE_BUDGET_S", 0.2)
    backend = GitHubBackend("o/idp", ["test"])
    started = time.monotonic()
    backend._announce("lane/x", "abc", "landed", "why")
    elapsed = time.monotonic() - started
    assert calls, "the announcement never reached the bus client"
    assert elapsed < 2.0, (
        f"the announcement held the caller {elapsed:.1f}s past its budget"
    )
    assert "not published: TimeoutError" in capsys.readouterr().err


def test_the_client_is_told_not_to_reconnect(monkeypatch):
    calls = _a_bus_that_never_answers(monkeypatch)
    monkeypatch.setattr(github, "ANNOUNCE_BUDGET_S", 0.1)
    GitHubBackend("o/idp", ["test"])._announce("lane/y", "def", "red", "why")
    assert calls[0]["allow_reconnect"] is False
    assert calls[0]["connect_timeout"] <= github.ANNOUNCE_BUDGET_S * 20
