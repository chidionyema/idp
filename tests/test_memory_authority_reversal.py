"""Falsifiers for Slice 1 memory authority reversal & real-time learning (#8061, #8860, #7397).

Each test proves one invariant on a real loopback socket or real SQLite database:
  1. Cloud MCP Postgres is primary when reachable; local SQLite mirrors with synced=1.
  2. When cloud is unreachable, fallback is explicitly marked degraded (`local-fallback-degraded`)
     and `ESTATE_MEMORY_REQUIRE_CLOUD=1` fails closed.
  3. `runtimes.json` declares `https://mcp.meridianlabs.cloud/estate/mcp` (no legacy mumchimp.com
     or hardcoded Mac home path).
  4. `fresh.deliver` redistributes in-place updates (`v1 -> v2`) on an existing key.
  5. `fresh.deliver` + `fresh.ack_applied` separates receipt from application and refuses empty proof.
  6. `fresh.publish_memory_update` pushes `ESTATE.MEMORY.UPDATED` over NATS TCP and `#7397`
     `snapshot.py` encodes/decodes a verified DR snapshot.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import socket
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
MEM_DIR = REPO / "platform" / "estate" / "memory"


def _load(name: str):
    spec = importlib.util.spec_from_file_location(
        f"slice1_{name}", MEM_DIR / f"{name}.py"
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_cloud_primary_wins_and_mirrors_locally(tmp_path, monkeypatch):
    seen: list[dict] = []

    class CloudMCP(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def do_POST(self):  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            seen.append(req)
            args = req.get("params", {}).get("arguments", {})
            payload = {
                "written": True,
                "key": args.get("key") or "k.cloud",
                "version": 1,
                "storage": "cloud-primary",
                "authority": "cloud-postgres",
            }
            reply = {
                "jsonrpc": "2.0",
                "id": req.get("id", 1),
                "result": {
                    "structuredContent": payload,
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                },
            }
            raw = json.dumps(reply).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = HTTPServer(("127.0.0.1", 0), CloudMCP)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        db = tmp_path / "mirror.db"
        monkeypatch.setenv("ESTATE_MEMORY_DB", str(db))
        monkeypatch.setenv(
            "ESTATE_MEMORY_URL", f"http://127.0.0.1:{srv.server_port}/estate/mcp"
        )
        monkeypatch.setenv("ESTATE_MEMORY_ALLOW_LOOPBACK_HTTP", "1")
        monkeypatch.delenv("ESTATE_MEMORY_REQUIRE_CLOUD", raising=False)
        door = _load("door")
        bearer = "loopback-fixture"
        reply, err = door.post(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "remember",
                    "arguments": {
                        "key": "slice1.cloud.primary",
                        "content": "cloud authority verified",
                        "subject": "slice1",
                        "kind": "fact",
                    },
                },
            },
            bearer,
            5,
        )
        assert err == ""
        assert reply is not None
        sc = reply["result"]["structuredContent"]
        assert sc["storage"] == "cloud-primary"
        assert sc["authority"] == "cloud-postgres"
        assert len(seen) == 1
        with sqlite3.connect(db) as con:
            row = con.execute(
                "SELECT synced FROM memories WHERE key = ?", ("slice1.cloud.primary",)
            ).fetchone()
        assert row is not None and row[0] == 1
    finally:
        srv.shutdown()
        srv.server_close()


def test_honest_degraded_fallback_and_fail_closed_require_cloud(tmp_path, monkeypatch):
    # Bind and close a port so connections are deterministically refused
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    dead_port = sock.getsockname()[1]
    sock.close()

    db = tmp_path / "degraded.db"
    monkeypatch.setenv("ESTATE_MEMORY_DB", str(db))
    monkeypatch.setenv("ESTATE_MEMORY_URL", f"http://127.0.0.1:{dead_port}/estate/mcp")
    monkeypatch.setenv("ESTATE_MEMORY_ALLOW_LOOPBACK_HTTP", "1")
    monkeypatch.delenv("ESTATE_MEMORY_REQUIRE_CLOUD", raising=False)
    door = _load("door")

    msg = {
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "remember",
            "arguments": {
                "key": "slice1.degraded",
                "content": "offline fallback write",
            },
        },
    }
    bearer = "loopback-fixture"
    reply, _err = door.post(msg, bearer, 2)
    assert reply is not None
    sc = reply["result"]["structuredContent"]
    assert sc["storage"] == "local-fallback-degraded"
    assert sc["authority_degraded"] is True
    assert sc["cloud_error"]

    monkeypatch.setenv("ESTATE_MEMORY_REQUIRE_CLOUD", "1")
    with pytest.raises((OSError, RuntimeError)):
        door.post(msg, bearer, 2)


def test_runtimes_json_points_to_canonical_cloud_door():
    manifest = json.loads((MEM_DIR / "runtimes.json").read_text(encoding="utf-8"))
    door_cfg = manifest["door"]
    assert door_cfg["url"] == "https://mcp.meridianlabs.cloud/estate/mcp"
    assert door_cfg["authority"] == "cloud-primary"
    raw = json.dumps(manifest)
    assert "mcp.mumchimp.com" not in raw
    assert "/Users/" not in raw


def test_fresh_redistributes_in_place_updates_and_enforces_apply_ack(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("ESTATE_MEMORY_CURSORS", str(tmp_path / "cursors"))
    db = tmp_path / "fresh.db"
    local_store = _load("local_store")
    fresh = _load("fresh")

    store = local_store.Store(db)
    store.save(
        "estate",
        "k.base",
        {"content": "baseline", "provenance": {"kind": "fact"}},
        None,
    )
    assert fresh.deliver("sess-1", db) == ("", [])

    # Write v1
    store.save(
        "estate",
        "k.mutable",
        {"content": "version one", "provenance": {"kind": "lesson"}},
        None,
    )
    d1, items1 = fresh.deliver("sess-1", db)
    assert d1 and len(items1) == 1 and items1[0]["version"] == 1

    # Unacked delivery must be redelivered (receipt != application)
    d1_retry, items1_retry = fresh.deliver("sess-1", db)
    assert d1_retry == d1 and len(items1_retry) == 1

    # Empty evidence must be refused
    with pytest.raises(ValueError, match="ERR_ACK_REQUIRES"):
        fresh.ack_applied("sess-1", d1, "   ")

    ack1 = fresh.ack_applied("sess-1", d1, "applied v1 constraint in planner")
    assert ack1["ok"] is True

    # Ensure distinct updated_at / bumped version for in-place update v1 -> v2
    time.sleep(0.02)
    store.save(
        "estate",
        "k.mutable",
        {"content": "version two updated", "provenance": {"kind": "lesson"}},
        None,
    )
    d2, items2 = fresh.deliver("sess-1", db)
    assert d2 and d2 != d1
    assert len(items2) == 1
    assert items2[0]["key"] == "k.mutable"
    assert items2[0]["version"] == 2


def test_nats_realtime_push_and_7397_dr_snapshot_roundtrip():
    fresh = _load("fresh")
    snapshot = _load("snapshot")

    received: list[bytes] = []
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]

    def nats_stub():
        conn, _ = srv.accept()
        with conn:
            conn.sendall(b'INFO {"server_id":"test","version":"2.10.0"}\r\n')
            data = conn.recv(4096)
            received.append(data)
            conn.sendall(b"PONG\r\n")

    t = threading.Thread(target=nats_stub, daemon=True)
    t.start()
    try:
        pushed = fresh.publish_memory_update(
            {"key": "k.live", "version": 2, "storage": "cloud-primary"},
            host="127.0.0.1",
            port=port,
            timeout=2.0,
        )
        t.join(timeout=2.0)
        assert pushed is True
        wire = b"".join(received).decode("utf-8", errors="replace")
        assert "PUB ESTATE.MEMORY.UPDATED" in wire
        assert '"k.live"' in wire
    finally:
        srv.close()

    doc = {
        "version": snapshot.VERSION,
        "namespace": "estate",
        "source": "slice1b-test",
        "facts_at": 1796222000.0,
        "facts": [{"key": "k.live", "content": "dr proof", "kind": "fact"}],
        "focus_at": 1796222000.0,
        "focus": [],
    }
    encoded = snapshot.encode(doc)
    decoded = snapshot.decode(encoded)
    assert decoded is not None
    assert decoded["facts"][0]["key"] == "k.live"
    assert (
        hashlib.sha256(encoded).hexdigest()
        == hashlib.sha256(snapshot.encode(decoded)).hexdigest()
    )
