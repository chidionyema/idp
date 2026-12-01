"""The clients of the Cloudflare edge door send a User-Agent of their own (idp#8914).

Cloudflare answers Python's default User-Agent ("Python-urllib/3.x") with HTTP 403 and the body
"error code: 1010". Measured 2026-12-01: `bin/idp-otto-homes register-notify` (run 46611966897)
read lifeboat-llm /health as 403 while curl got 200 with replies:true the same minute, and
`bin/estate-founder-replies` calls the same host's /replies the same way. Each test starts a local
server, points the real client at it, and asserts what the client announced, so a client that falls
back to the default agent fails here and not on the founder's first reply.
"""

from __future__ import annotations

import http.server
import importlib.machinery
import importlib.util
import inspect
import json
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load(name: str, script: str):
    path = str(ROOT / "bin" / script)
    spec = importlib.util.spec_from_loader(
        name, importlib.machinery.SourceFileLoader(name, path)
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Edge:
    """A local server that records the User-Agent of every request it gets."""

    def __init__(self):
        self.agents: list[str | None] = []
        owner = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):  # noqa: N802
                owner.agents.append(self.headers.get("user-agent"))
                body = json.dumps({"ok": True, "replies": True}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def _is_default_agent(agent: str | None) -> bool:
    return not agent or agent.lower().startswith("python-urllib")


def test_the_replies_client_names_itself():
    mod = _load("estate_founder_replies", "estate-founder-replies")
    edge = _Edge()
    try:
        mod.fetch(edge.url, "123456:TEST-token-never-printed", 0)
    finally:
        edge.close()
    assert len(edge.agents) == 1
    assert not _is_default_agent(edge.agents[0]), edge.agents


def test_the_health_probe_of_register_notify_names_itself():
    mod = _load("idp_otto_homes", "idp-otto-homes")
    edge = _Edge()
    try:
        answer = mod.edge_get_json(f"{edge.url}/health")
    finally:
        edge.close()
    assert answer.get("replies") is True
    assert len(edge.agents) == 1
    assert not _is_default_agent(edge.agents[0]), edge.agents


def test_register_notify_reads_the_edge_only_through_the_named_helper():
    mod = _load("idp_otto_homes", "idp-otto-homes")
    src = inspect.getsource(mod.register_notify)
    assert "edge_get_json(" in src
    assert "urlopen(" not in src, (
        "register_notify must not call urlopen with the default agent"
    )
