"""A Greenlane unit test never dials the event bus (2026-11-30).

GitHubBackend.report() -> _announce() -> asyncio.run(nats.connect + publish). Where nats-py is
installed (every GitHub runner) that call held lane-tests for 12-25 min on four lanes; on the Mac
nats-py is absent and the same tests were green. The root conftest now gives every test module
holding anything from greenlane/ the Mac's condition: `import nats` fails, _announce warns.
"""

from __future__ import annotations

import asyncio
import importlib.util
import sys
import threading
import types
from pathlib import Path

from greenlane.github import GitHubBackend

ROOT = Path(__file__).resolve().parents[1]


def _conftest():
    spec = importlib.util.spec_from_file_location(
        "idp_root_conftest", ROOT / "conftest.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _bare_backend() -> GitHubBackend:
    b = GitHubBackend.__new__(GitHubBackend)
    b._announced = set()
    return b


def _announce_within(b: GitHubBackend, seconds: float) -> bool:
    t = threading.Thread(
        target=b._announce, args=("lane/x", "abc", "landed", "why"), daemon=True
    )
    t.start()
    t.join(seconds)
    return not t.is_alive()


def test_this_module_holds_the_greenlane_so_the_bus_client_is_hidden():
    assert sys.modules.get("nats", "absent") is None


def test_the_predicate_names_greenlane_modules_and_nothing_else():
    holds = _conftest()._holds_the_greenlane
    assert holds(sys.modules[__name__])
    assert not holds(types.ModuleType("plain"))


def test_announce_returns_at_once_under_the_fixture():
    assert _announce_within(_bare_backend(), 2.0)


def test_falsifier_a_bus_that_never_answers_holds_announce(monkeypatch):
    """The hazard itself: with a nats client present whose connect never returns, _announce
    does not come back. If this ever returns promptly the fixture above proves nothing."""

    async def never(*a, **k):
        await asyncio.sleep(3600)

    fake = types.ModuleType("nats")
    fake.connect = never
    monkeypatch.setitem(sys.modules, "nats", fake)
    assert not _announce_within(_bare_backend(), 1.0)
