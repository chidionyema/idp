#!/usr/bin/env python3
"""infra/recovery/telegram-digest.py -- one message per window, not one per event.

The founder's complaint about the delivery lane was not that it was wrong, it was that it was a
feed: 42 messages at once, nothing findable. A digest is the same information in the shape a person
can read: a count, the classes that happened, and a pointer. Only alerts that need a decision get
their own card, and those go through the approval inbox, not this sender.

    telegram-digest.py --outbox PATH --cursor PATH [--window-minutes 15] [--dry-run]

It marks nothing delivered that it did not send, so a failed send is retried whole -- a digest that
half-sends would double-count and confuse the very thing it exists to clarify.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import json
import os
import sys
import time
import urllib.parse
import urllib.request


def _founder_gate_admits(kind: str, text: str, gate_path) -> tuple:
    """idp#7771 (founder rule 6, 2026-11-30): nothing reaches the founder unless
    bin/estate-founder-gate admits it. Returns (admitted, reasons); a gate that cannot judge
    admits nothing."""
    import importlib.machinery
    import importlib.util

    try:
        loader = importlib.machinery.SourceFileLoader(
            "estate_founder_gate", str(gate_path)
        )
        module = importlib.util.module_from_spec(
            importlib.util.spec_from_loader(loader.name, loader)
        )
        loader.exec_module(module)
        verdict, reasons = module.judge(kind, text)
    except Exception as exc:  # noqa: BLE001 -- blind is refused, never admitted
        return False, [f"GATE_BLIND:{type(exc).__name__}"]
    return verdict == "ADMIT", reasons


def load(path: str) -> list[str]:
    if not os.path.exists(path):
        return []
    with open(path, errors="replace") as fh:
        return [ln for ln in fh.read().splitlines() if ln.strip()]


def cursor(path: str) -> int:
    try:
        with open(path) as fh:
            return int(json.load(fh).get("delivered", 0))
    except (OSError, ValueError):
        return 0


def summarise(lines: list[str]) -> str:
    classes: dict[str, int] = {}
    for ln in lines:
        try:
            kind = json.loads(ln).get("kind") or json.loads(ln).get("class") or "event"
        except ValueError:
            kind = "event"
        classes[kind] = classes.get(kind, 0) + 1
    parts = [f"{n} {k}" for k, n in sorted(classes.items(), key=lambda kv: -kv[1])]
    return (
        f"{len(lines)} update(s): "
        + ", ".join(parts[:6])
        + (" \u2026" if len(parts) > 6 else "")
    )


def send(token: str, chat: str, text: str) -> bool:
    gate = Path(__file__).resolve().parents[2] / "bin" / "estate-founder-gate"
    admitted, reasons = _founder_gate_admits("DIGEST", text, gate)
    if not admitted:
        print(
            f"REFUSED telegram-digest  bin/estate-founder-gate: {', '.join(reasons)}",
            file=sys.stderr,
        )
        return False
    data = urllib.parse.urlencode(
        {"chat_id": chat, "text": text[:3900], "disable_notification": "false"}
    ).encode()
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage", data=data
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:  # noqa: S310 - fixed https host
            return json.loads(r.read().decode()).get("ok") is True
    except Exception:  # noqa: BLE001 - a failed digest is retried
        return False


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--outbox", required=True)
    ap.add_argument("--cursor", required=True)
    ap.add_argument("--window-minutes", type=int, default=15)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    lines = load(a.outbox)
    done = cursor(a.cursor)
    pending = lines[done:]
    if not pending:
        print("nothing to digest")
        return 0
    text = summarise(pending)
    if a.dry_run:
        print(text)
        return 0
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    chat = os.environ.get("TELEGRAM_HOME_CHANNEL", "")
    if not token or not chat:
        print("BLIND: no telegram credential; nothing sent", file=sys.stderr)
        return 0
    if not send(token, chat, text):
        print("send failed; cursor untouched", file=sys.stderr)
        return 1
    os.makedirs(os.path.dirname(a.cursor) or ".", exist_ok=True)
    with open(a.cursor, "w") as fh:
        json.dump(
            {
                "delivered": len(lines),
                "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
            fh,
        )
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
