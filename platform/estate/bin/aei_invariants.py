"""AEI /invariants: the estate's invariant console, live, on 8799 (idp#8925, Law 0).

Read-only by design. It serves what invariant_watch.py wrote (snapshot + hash-chained ledger) and
offers no control: a control any agent on this login could press is a forgeable approval. Founder
control arrives as a passkey-signed policy bundle (idp#8025); until it exists the page says so.

Routes:
  GET /invariants/console       the console (GET /invariants is the older JSON feed and stays)
  GET /invariants/console/data  the newest snapshot, with its age as the server sees it
  GET /invariants/console/events?after= anomaly-log events with seq > after (max 200)
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from urllib.parse import parse_qs

import invariant_watch as w

P = w.Paths()


def _send(h, code: int, ctype: str, body: bytes) -> None:
    h.send_response(code)
    h.send_header("Content-Type", ctype)
    h.send_header("Content-Length", str(len(body)))
    h.send_header("Cache-Control", "no-store")
    h.end_headers()
    h.wfile.write(body)


def data() -> dict:
    try:
        snap = json.loads(P.snapshot.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"error": "no snapshot: the watcher is not running", "age_s": None}
    snap["age_s"] = round(time.time() - float(snap.get("generated_at", 0)), 1)
    snap["max_age_s"] = w.SNAPSHOT_MAX_AGE_S
    return snap


def handle(h, path: str, raw_path: str) -> None:
    if path in ("/invariants/console", "/invariants/console/"):
        return _send(h, 200, "text/html; charset=utf-8", PAGE.encode())
    if path == "/invariants/console/data":
        return _send(h, 200, "application/json", json.dumps(data()).encode())
    if path == "/invariants/console/events":
        q = parse_qs(raw_path.split("?", 1)[1] if "?" in raw_path else "")
        try:
            after = int((q.get("after") or ["0"])[0])
        except ValueError:
            after = 0
        return _send(
            h,
            200,
            "application/json",
            json.dumps(w.ledger_events(P, after, 200)).encode(),
        )
    return _send(h, 404, "text/plain", b"not found")


PAGE = (
    Path(__file__).with_name("aei_invariants.html").read_text(encoding="utf-8")
    if Path(__file__).with_name("aei_invariants.html").exists()
    else "<h1>aei_invariants.html missing</h1>"
)
