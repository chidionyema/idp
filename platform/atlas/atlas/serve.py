"""Local, loopback-only Atlas web server. No write APIs."""

from __future__ import annotations
import argparse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class SafeHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; connect-src 'self'",
        )
        super().end_headers()

    def do_POST(self):
        self.send_error(405, "Read-only service")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8765)
    p.add_argument(
        "--directory", type=Path, default=Path(__file__).resolve().parent.parent
    )
    a = p.parse_args()
    if not 1 <= a.port <= 65535:
        p.error("port out of range")
    handler = lambda *args, **kwargs: SafeHandler(
        *args, directory=str(a.directory.resolve()), **kwargs
    )
    server = ThreadingHTTPServer(("127.0.0.1", a.port), handler)
    print(f"Atlas: http://127.0.0.1:{a.port}/viewer.html", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
