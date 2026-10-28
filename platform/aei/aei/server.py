"""Loopback-only, token-authenticated JSON API and static execution explorer."""

from __future__ import annotations
import argparse
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from .core import Store
from .analysis import analyse, compare

VIEWER = Path(__file__).resolve().parent.parent / "viewer.html"
MAX_BODY = 65536


def make_handler(store, token):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass  # Avoid accidentally logging auth headers or request bodies.

        def send(self, status, payload, mime="application/json"):
            raw = (
                json.dumps(payload).encode() if mime == "application/json" else payload
            )
            self.send_response(status)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
            )
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def authorised(self):
            auth = self.headers.get("Authorization", "")
            return hmac.compare_digest(auth, "Bearer " + token)

        def do_GET(self):
            if not self.authorised():
                return self.send(401, {"error": "unauthorised"})
            u = urlparse(self.path)
            q = parse_qs(u.query)
            if u.path == "/health":
                return self.send(200, {"status": "ok", "store": "open"})
            if u.path == "/":
                return self.send(200, VIEWER.read_bytes(), "text/html")
            if u.path == "/api/runs":
                return self.send(200, {"runs": store.runs()})
            if u.path == "/api/run":
                rid = q.get("id", [""])[0]
                if not rid:
                    return self.send(400, {"error": "id required"})
                es = store.events(rid)
                return self.send(
                    200, {"run_id": rid, "events": es, "evaluation": analyse(es)}
                )
            if u.path == "/api/compare":
                a = q.get("a", [""])[0]
                b = q.get("b", [""])[0]
                if not a or not b:
                    return self.send(400, {"error": "a and b required"})
                return self.send(200, compare(store.events(a), store.events(b)))
            return self.send(404, {"error": "not found"})

        def do_POST(self):
            if not self.authorised():
                return self.send(401, {"error": "unauthorised"})
            if urlparse(self.path).path != "/api/events":
                return self.send(404, {"error": "not found"})
            try:
                size = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                return self.send(400, {"error": "bad content length"})
            if size < 1 or size > MAX_BODY:
                return self.send(413, {"error": "body limit exceeded"})
            try:
                obj = json.loads(self.rfile.read(size))
                result = store.append(obj)
            except (ValueError, UnicodeDecodeError) as exc:
                return self.send(400, {"error": str(exc)[:200]})
            return self.send(201 if result["accepted"] else 200, result)

    return Handler


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--db", default="output/aei.sqlite3")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8766)
    args = p.parse_args()
    if args.host not in ("127.0.0.1", "::1", "localhost"):
        p.error(
            "AEI API is loopback-only; use an authenticated reverse proxy for remote access"
        )
    token = os.environ.get("AEI_API_TOKEN", "")
    if len(token) < 24:
        p.error(
            "AEI_API_TOKEN must be set to a random secret of at least 24 characters"
        )
    store = Store(args.db)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(store, token))
    print(
        f"AEI listening on http://{args.host}:{args.port}/ (token required)", flush=True
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()
        store.close()


if __name__ == "__main__":
    main()
