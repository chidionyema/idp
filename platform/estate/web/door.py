"""door -- the network boundary a web agent reaches the console through.

Run it in front of the app. A client with no live session never touches the app: the refusal
happens here, on the socket, before any application code runs. Everything bound is forwarded
unchanged, so this is a gate, not an inspector.

    python3 platform/estate/web/door.py --listen 127.0.0.1:3081 --upstream 127.0.0.1:3080

Refusals, in order: NO_SESSION 401 · EXPIRED_SESSION 403 · WRONG_TICKET 403 · REPLAY 409.
"""
from __future__ import annotations

import argparse
import http.server
import json
import socket
import sys
import urllib.error
import urllib.request

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))
import net_bind  # noqa: E402


def token_from(headers) -> str:
    auth = headers.get("Authorization") or ""
    if auth.startswith("Bearer "):
        return auth[7:].strip()
    cookie = headers.get("Cookie") or ""
    for part in cookie.split(";"):
        k, _, v = part.strip().partition("=")
        if k == "estate_session":
            return v.strip()
    return ""


class Door(http.server.BaseHTTPRequestHandler):
    upstream = "127.0.0.1:3080"
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):  # the estate's own log carries the decisions
        return

    def _refuse(self, code: int, why: str) -> None:
        body = json.dumps({"refused": why}).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self, method: str) -> None:
        if self.path == "/health":
            body = b'{"door":"afloat"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        ticket = self.headers.get("X-Estate-Ticket") or ""
        bound, why = net_bind.bind(token_from(self.headers), ticket)
        if not bound:
            self._refuse(401 if why == "NO_SESSION" else 403, why)
            return
        fresh, why = net_bind.spend_nonce(token_from(self.headers), self.headers.get("X-Estate-Nonce") or "")
        if not fresh:
            self._refuse(409, why)
            return

        length = int(self.headers.get("Content-Length") or 0)
        payload = self.rfile.read(length) if length else None
        req = urllib.request.Request(  # noqa: S310 - the upstream is the operator's own loopback
            f"http://{self.upstream}{self.path}", data=payload, method=method
        )
        for k, v in self.headers.items():
            if k.lower() not in {"host", "authorization", "cookie", "content-length"}:
                req.add_header(k, v)
        try:
            # one loopback hop; the door must not outlive the app it fronts
            with urllib.request.urlopen(req, timeout=15) as resp:  # noqa: S310
                body = resp.read()
                self.send_response(resp.status)
                for k, v in resp.headers.items():
                    if k.lower() not in {"transfer-encoding", "content-length", "connection"}:
                        self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        except urllib.error.HTTPError as exc:
            self._refuse(exc.code, "UPSTREAM_STATUS")
        except OSError:
            self._refuse(502, "UPSTREAM_UNREACHABLE")

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler's contract
        self._handle("GET")

    def do_POST(self):  # noqa: N802
        self._handle("POST")

    def do_PUT(self):  # noqa: N802
        self._handle("PUT")

    def do_DELETE(self):  # noqa: N802
        self._handle("DELETE")




def self_test() -> int:
    """Run the four refusals and the allowed path against a stub app, and print a real summary."""
    import threading
    import time

    class Stub(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_a):
            return

        def do_GET(self):  # noqa: N802
            body = b"app"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def free_port() -> int:
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        return port

    up_port, door_port = free_port(), free_port()
    up = http.server.ThreadingHTTPServer(("127.0.0.1", up_port), Stub)
    threading.Thread(target=up.serve_forever, daemon=True).start()

    class D(Door):
        pass

    D.upstream = f"127.0.0.1:{up_port}"
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", door_port), D)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    time.sleep(0.3)

    def call(headers=None):
        req = urllib.request.Request(f"http://127.0.0.1:{door_port}/app", headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:  # noqa: S310
                return resp.status
        except urllib.error.HTTPError as exc:
            return exc.code

    passed = failed = 0

    def check(name, got, want):
        nonlocal passed, failed
        if got == want:
            passed += 1
        else:
            failed += 1
            print(f"FAIL {name}: got {got}, want {want}", file=sys.stderr)

    started = time.monotonic()
    check("no session refused", call(), 401)
    tok = net_bind.open_session("SELF-TEST")
    check("expired refused", call({"Authorization": f"Bearer {net_bind.open_session('SELF-TEST', ttl_s=-1)}"}), 403)
    check("wrong ticket refused", call({"Authorization": f"Bearer {tok}", "X-Estate-Ticket": "OTHER"}), 403)
    headers = {"Authorization": f"Bearer {tok}", "X-Estate-Nonce": "selftest-1"}
    check("bound reaches app", call(headers), 200)
    check("replay refused", call(headers), 409)
    elapsed = time.monotonic() - started
    srv.shutdown()
    up.shutdown()
    print(f"{passed} passed, {failed} failed in {elapsed:.2f}s")
    return 0 if failed == 0 else 1


def main() -> int:
    if "--self-test" in sys.argv:
        return self_test()
    ap = argparse.ArgumentParser()
    ap.add_argument("--listen", default="127.0.0.1:3081")
    ap.add_argument("--upstream", default="127.0.0.1:3080")
    args = ap.parse_args()
    host, _, port = args.listen.rpartition(":")
    Door.upstream = args.upstream
    srv = http.server.ThreadingHTTPServer((host or "127.0.0.1", int(port)), Door)
    print(f"door: {args.listen} -> {args.upstream}", flush=True)
    srv.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
