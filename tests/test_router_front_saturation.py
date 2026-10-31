"""The front fails OPEN to a live laptop slot when the host is loaded, and never sends a
request that came back from the cloud to the cloud again.

WHAT THIS GRADES. `platform/llm/front.py` claims:
  1. When the host is saturated (load above LOAD_MAX) the front does NOT answer 503 while a
     laptop slot is answering; it serves the request from that slot.
  2. When the host is saturated and NO slot answers, the front refuses promptly (503), so
     the caller is not left waiting.
  3. Under saturation the cloud is not asked first -- the laptop capacity is used.
  4. A request that arrives carrying the front's own cloud-leg hop marker is answered from a
     laptop slot and is NEVER sent to the cloud again (no hairpin, no recursion).
  5. The front probes a target with /health/liveliness and /v1/models only. LiteLLM's /health
     is never used: it calls the upstreams and can hang.

WHY. Measured on 2026-10-31 with the host at load 53: the front refused every caller with 503
in about 1 ms, 1484 times in the log ("the box is saturated (load 75.3 > 32.0); refusing"),
while slot 4002 answered GET /health/liveliness in 4 ms. The refusal happened before any
target was chosen, so the healthy slot was never used. And on the cloud side, llm.mumchimp.com
is a Cloudflare route whose origin may be this very front: a request sent to the cloud that
comes back here must not be sent to the cloud again.
"""

import asyncio
import importlib.util
import pathlib
import socket

import pytest

MODULE = pathlib.Path(__file__).resolve().parents[1] / "platform" / "llm" / "front.py"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def front(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("router_front_saturation", MODULE)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    a, b, f = free_port(), free_port(), free_port()
    monkeypatch.setattr(mod, "SLOTS", (a, b))
    monkeypatch.setattr(mod, "ACTIVE", tmp_path / "active")
    monkeypatch.setattr(mod, "LISTEN", ("127.0.0.1", f))
    monkeypatch.setattr(mod, "CLOUD", "")
    # The host's real load is not the thing under test here: pin it, so the tests mean the
    # same thing on a quiet box and on a loaded one.
    monkeypatch.setattr(mod, "saturated", lambda: (False, 0.0))
    return mod


class Slot:
    """A router stand-in that records every request line it is asked for."""

    def __init__(self):
        self.paths = []
        self.server = None

    async def start(self, port):
        slot = self

        async def handle(r, w):
            try:
                head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 5)
            except (asyncio.IncompleteReadError, asyncio.TimeoutError):
                w.close()
                return
            first = head.split(b"\r\n", 1)[0].decode("latin-1")
            parts = first.split(" ")
            path = parts[1] if len(parts) > 1 else ""
            slot.paths.append(path)
            if path == "/health/liveliness":
                w.write(b"HTTP/1.0 200 OK\r\n\r\n")
                await w.drain()
                w.close()
                return
            w.write(b"HTTP/1.0 200 OK\r\nContent-Length: 5\r\n\r\nSLOT!")
            await w.drain()
            w.close()

        self.server = await asyncio.start_server(handle, "127.0.0.1", port)
        return self

    def stop(self):
        if self.server is not None:
            self.server.close()


class Cloud:
    """A cloud stand-in that records every request it is asked for."""

    def __init__(self):
        self.paths = []
        self.server = None

    async def start(self, port, relay_to=None):
        cloud = self

        async def handle(r, w):
            try:
                head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 5)
            except (asyncio.IncompleteReadError, asyncio.TimeoutError):
                w.close()
                return
            first = head.split(b"\r\n", 1)[0].decode("latin-1")
            parts = first.split(" ")
            cloud.paths.append(parts[1] if len(parts) > 1 else "")
            if relay_to is not None:
                # The hairpin: the cloud route's origin IS this front. Relay the request
                # back to the front verbatim, hop marker and all.
                br, bw = await asyncio.open_connection(*relay_to)
                bw.write(head)
                await bw.drain()
                answer = await asyncio.wait_for(br.read(65536), 10)
                bw.close()
                w.write(answer)
                await w.drain()
            else:
                w.write(b"HTTP/1.0 500 Server Error\r\nContent-Length: 0\r\n\r\n")
                await w.drain()
            w.close()

        self.server = await asyncio.start_server(handle, "127.0.0.1", port)
        return self

    def stop(self):
        if self.server is not None:
            self.server.close()


async def get(front, path="/v1/models", headers=b""):
    r, w = await asyncio.open_connection(*front.LISTEN)
    w.write(b"GET " + path.encode() + b" HTTP/1.1\r\nHost: x\r\n" + headers + b"\r\n")
    await w.drain()
    answer = await asyncio.wait_for(r.read(65536), 15)
    w.close()
    return answer


def test_under_saturation_the_front_serves_from_a_live_slot_instead_of_refusing(front):
    async def run():
        a, _ = front.SLOTS
        front.ACTIVE.write_text(f"{a}\n")
        slot = await Slot().start(a)
        cloud_port = free_port()
        cloud = await Cloud().start(cloud_port)
        front.CLOUD = f"http://127.0.0.1:{cloud_port}"

        # The host is loaded past the front's limit.
        front.saturated = lambda: (True, 99.0)
        task = asyncio.create_task(front.main())
        await asyncio.sleep(0.2)
        answer = await get(front)
        task.cancel()
        slot.stop()
        cloud.stop()

        assert b"503" not in answer.split(b"\r\n", 1)[0], answer
        assert b"SLOT!" in answer, answer
        # The cloud was not asked first: the laptop capacity is used under load.
        assert cloud.paths == [], cloud.paths

    asyncio.run(run())


def test_under_saturation_with_no_slot_answering_the_front_refuses_promptly(front):
    async def run():
        a, _ = front.SLOTS
        front.ACTIVE.write_text(f"{a}\n")
        # Nothing listens on either slot.
        front.saturated = lambda: (True, 99.0)

        task = asyncio.create_task(front.main())
        await asyncio.sleep(0.2)
        loop = asyncio.get_running_loop()
        started = loop.time()
        answer = await get(front)
        took = loop.time() - started
        task.cancel()

        assert b"503" in answer.split(b"\r\n", 1)[0], answer
        assert took < 5, took

    asyncio.run(run())


def test_a_request_that_came_back_from_the_cloud_is_never_sent_to_the_cloud_again(
    front,
):
    async def run():
        a, _ = front.SLOTS
        front.ACTIVE.write_text(f"{a}\n")
        slot = await Slot().start(a)
        cloud_port = free_port()
        # The cloud's origin is this front: it relays the request back, hop marker and all.
        cloud = await Cloud().start(cloud_port, relay_to=front.LISTEN)
        front.CLOUD = f"http://127.0.0.1:{cloud_port}"

        task = asyncio.create_task(front.main())
        await asyncio.sleep(0.2)
        answer = await get(front)
        task.cancel()
        slot.stop()
        cloud.stop()

        assert b"SLOT!" in answer, answer
        # The cloud was asked exactly once: the request that came back was not sent again.
        assert len(cloud.paths) == 1, cloud.paths

    asyncio.run(run())


def test_the_front_never_probes_litellm_health(front):
    async def run():
        a, _ = front.SLOTS
        front.ACTIVE.write_text(f"{a}\n")
        slot = await Slot().start(a)

        task = asyncio.create_task(front.main())
        await asyncio.sleep(0.2)
        answer = await get(front)
        await asyncio.sleep(2.5)  # let the watcher probe the slot as well
        task.cancel()
        paths = list(slot.paths)
        slot.stop()

        assert b"SLOT!" in answer, answer
        assert paths, paths
        assert "/health" not in paths, paths
        assert "/health/liveliness" in paths, paths

    asyncio.run(run())
