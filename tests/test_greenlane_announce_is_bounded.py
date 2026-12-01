"""A verdict bus that never answers must not hold the tick (idp#8905).

`GitHubBackend._announce` published to NATS inside `asyncio.run` with no bound. A bus that
neither connected nor refused kept the call, the tick and every lane-tests run that reached
`report()` alive until the runner's 25-minute alarm cancelled the job with no test named.
Known-bad: a bus whose connect never returns. Known-good: the same call comes back inside the
bound and says so on stderr.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import types

from greenlane.github import GitHubBackend


def test_a_bus_that_never_answers_is_abandoned_and_said(monkeypatch, capsys):
    async def never(*_a, **_k):
        await asyncio.sleep(3600)

    monkeypatch.setitem(sys.modules, "nats", types.SimpleNamespace(connect=never))
    backend = GitHubBackend.__new__(GitHubBackend)
    backend._announced = set()
    backend.ANNOUNCE_TIMEOUT_S = 0.3
    worker = threading.Thread(
        target=backend._announce, args=("lane/x", "abc", "red", "why"), daemon=True
    )
    worker.start()
    worker.join(10)
    assert not worker.is_alive(), (
        "_announce is still waiting on a bus that never answers"
    )
    err = capsys.readouterr().err
    assert "WARN" in err and "lane/x" in err and "TimeoutError" in err
