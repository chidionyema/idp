"""Falsifiers for #8325 web agent network boundary (platform/estate/web/{door,net_bind}.py).

Proves all five real HTTP outcomes against a real loopback upstream behind Door:
  1. NO_SESSION      -> HTTP 401 (upstream never called)
  2. EXPIRED_SESSION -> HTTP 403 (upstream never called)
  3. WRONG_TICKET    -> HTTP 403 (upstream never called)
  4. REPLAY          -> HTTP 409 (second use of nonce refused; upstream never called)
  5. BOUND + FRESH   -> HTTP 200 forwarded verbatim to upstream
"""

from __future__ import annotations

import importlib.util
import json
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
WEB_DIR = REPO / "platform" / "estate" / "web"


def _load(name: str):
    if str(WEB_DIR) not in sys.path:
        sys.path.insert(0, str(WEB_DIR))
    spec = importlib.util.spec_from_file_location(name, WEB_DIR / f"{name}.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _req(url: str, headers: dict[str, str] | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")  # noqa: S310
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:  # noqa: S310
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def test_web_door_four_refusals_and_bound_forward(tmp_path, monkeypatch):
    monkeypatch.setenv("ESTATE_WEB_SESSION_DIR", str(tmp_path / "web-sessions"))
    net_bind = _load("net_bind")
    door = _load("door")
    net_bind.SESSION_DIR = tmp_path / "web-sessions"

    upstream_hits: list[str] = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def do_GET(self):  # noqa: N802
            upstream_hits.append(self.path)
            body = json.dumps({"upstream": "reached", "path": self.path}).encode(
                "utf-8"
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    up_srv = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    door.Door.upstream = f"127.0.0.1:{up_srv.server_port}"
    door_srv = ThreadingHTTPServer(("127.0.0.1", 0), door.Door)

    t1 = threading.Thread(target=up_srv.serve_forever, daemon=True)
    t2 = threading.Thread(target=door_srv.serve_forever, daemon=True)
    t1.start()
    t2.start()
    base = f"http://127.0.0.1:{door_srv.server_port}"
    try:
        # 0. Health probe is open
        code, body = _req(f"{base}/health")
        assert code == 200 and body == {"door": "afloat"}

        # 1. NO_SESSION -> 401
        code, body = _req(f"{base}/api/exec")
        assert code == 401 and body == {"refused": "NO_SESSION"}
        assert upstream_hits == []

        # 2. EXPIRED_SESSION -> 403
        expired_tok = net_bind.open_session("INS-1", ttl_s=-10)
        code, body = _req(
            f"{base}/api/exec",
            {
                "Authorization": f"Bearer {expired_tok}",
                "X-Estate-Ticket": "INS-1",
                "X-Estate-Nonce": "n-exp",
            },
        )
        assert code == 403 and body == {"refused": "EXPIRED_SESSION"}
        assert upstream_hits == []

        # 3. WRONG_TICKET -> 403
        good_tok = net_bind.open_session("INS-42", ttl_s=300)
        code, body = _req(
            f"{base}/api/exec",
            {
                "Authorization": f"Bearer {good_tok}",
                "X-Estate-Ticket": "INS-OTHER",
                "X-Estate-Nonce": "n-wrong",
            },
        )
        assert code == 403 and body == {"refused": "WRONG_TICKET"}
        assert upstream_hits == []

        # 4. BOUND + FRESH -> 200 forwarded to upstream
        code, body = _req(
            f"{base}/api/exec",
            {
                "Authorization": f"Bearer {good_tok}",
                "X-Estate-Ticket": "INS-42",
                "X-Estate-Nonce": "n-once",
            },
        )
        assert code == 200 and body == {"upstream": "reached", "path": "/api/exec"}
        assert upstream_hits == ["/api/exec"]

        # 5. REPLAY (reused nonce) -> 409, upstream NOT called a second time
        code, body = _req(
            f"{base}/api/exec",
            {
                "Authorization": f"Bearer {good_tok}",
                "X-Estate-Ticket": "INS-42",
                "X-Estate-Nonce": "n-once",
            },
        )
        assert code == 409 and body == {"refused": "REPLAY"}
        assert upstream_hits == ["/api/exec"]

        # 6. Cookie-based auth also binds cleanly with a fresh nonce
        code, body = _req(
            f"{base}/api/cookie",
            {
                "Cookie": f"estate_session={good_tok}",
                "X-Estate-Ticket": "INS-42",
                "X-Estate-Nonce": f"n-{time.time_ns()}",
            },
        )
        assert code == 200 and body["path"] == "/api/cookie"
        assert len(upstream_hits) == 2
    finally:
        door_srv.shutdown()
        door_srv.server_close()
        up_srv.shutdown()
        up_srv.server_close()
