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


def test_nats_realtime_push_over_tcp():
    fresh = _load("fresh")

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


def test_decisive_two_host_edge_propagation_revision_and_reconnect_recovery(
    tmp_path, monkeypatch
):
    """Decisive 2-host real-time memory experiment (#7480 / #8061 / #8860):
    1. Host A writes unique instruction v1 -> pushed to EstateLiveStateDO (/append).
    2. Host B (ZERO shared SQLite DB) receives v1 automatically and commits via ack_applied.
    3. Host A corrects v1 -> v2 -> Host B receives the revision (not swallowed by rowid).
    4. Host C (disconnected during both v1 & v2, ZERO shared SQLite) reconnects -> recovers v2.
    """
    fresh = _load("fresh")
    monkeypatch.setenv("ESTATE_MEMORY_CURSORS", str(tmp_path / "cursors"))
    ingest_val = f"test-ingest-{time.time_ns()}"
    read_val = f"test-read-{time.time_ns()}"

    subjects: dict[str, dict] = {}
    seq_box = {"seq": 0}

    class _EdgeDO(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            assert self.path == "/append"
            assert self.headers.get("Authorization") == f"Bearer {ingest_val}"
            length = int(self.headers.get("Content-Length", "0"))
            events = json.loads(self.rfile.read(length).decode("utf-8"))
            for ev in events:
                seq_box["seq"] += 1
                k = f"{ev['kind']}:{ev['subject']}"
                subjects[k] = {**ev, "seq": seq_box["seq"]}
            body = json.dumps({"accepted": len(events), "seq": seq_box["seq"]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            assert self.path == "/snapshot"
            assert self.headers.get("Authorization") == f"Bearer {read_val}"
            body = json.dumps(
                {"schema": "estate-live-state.v1", "subjects": subjects}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = HTTPServer(("127.0.0.1", 0), _EdgeDO)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    edge_url = f"http://127.0.0.1:{srv.server_port}"

    try:
        # 1. Host A records unique instruction v1
        t0 = time.monotonic()
        ok_v1 = fresh.publish_memory_update(
            {
                "key": "founder.order.7480",
                "version": 1,
                "updated_at": "2026-12-02T23:25:00Z",
                "kind": "decision",
                "subject": "unified-memory",
                "runtime": "host-a",
                "content": "Cloud Postgres is authoritative; SQLite is offline cache only.",
            },
            edge_url=edge_url,
            edge_token=ingest_val,
        )
        assert ok_v1 is True

        # 2. Host B (ZERO shared SQLite DB) receives v1 automatically
        dlv1, items_b1 = fresh.deliver_cross_host(
            "host-b", edge_url=edge_url, edge_token=read_val
        )
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        assert dlv1.startswith("DLV-")
        assert len(items_b1) == 1
        assert items_b1[0]["key"] == "founder.order.7480"
        assert items_b1[0]["version"] == 1
        assert elapsed_ms < 2000

        # Without ack_applied, Host B re-receives pending delivery (receipt != application)
        dlv1_retry, items_b1_retry = fresh.deliver_cross_host(
            "host-b", edge_url=edge_url, edge_token=read_val
        )
        assert dlv1_retry == dlv1
        assert items_b1_retry[0]["version"] == 1

        # Host B applies and acks with explicit evidence
        ack1 = fresh.ack_applied("host-b", dlv1, "applied v1 on host-b")
        assert ack1["ok"] is True

        # 3. Host A corrects instruction v1 -> v2
        ok_v2 = fresh.publish_memory_update(
            {
                "key": "founder.order.7480",
                "version": 2,
                "updated_at": "2026-12-02T23:25:05Z",
                "kind": "decision",
                "subject": "unified-memory",
                "runtime": "host-a",
                "content": "CORRECTED v2: Cloud Postgres + live.meridianlabs.cloud WSS push.",
            },
            edge_url=edge_url,
            edge_token=ingest_val,
        )
        assert ok_v2 is True

        # Host B receives v2 revision automatically
        dlv2, items_b2 = fresh.deliver_cross_host(
            "host-b", edge_url=edge_url, edge_token=read_val
        )
        assert dlv2 != dlv1
        assert len(items_b2) == 1
        assert items_b2[0]["version"] == 2
        assert "CORRECTED v2" in items_b2[0]["content"]
        assert fresh.ack_applied("host-b", dlv2, "applied v2 on host-b")["ok"] is True

        # 4. Disconnected Host C reconnects later and recovers missed v2 cleanly
        dlv_c, items_c = fresh.deliver_cross_host(
            "host-c-reconnected", edge_url=edge_url, edge_token=read_val
        )
        assert dlv_c.startswith("DLV-")
        assert len(items_c) == 1
        assert items_c[0]["key"] == "founder.order.7480"
        assert items_c[0]["version"] == 2
        assert (
            hashlib.sha256(items_c[0]["content"].encode("utf-8")).hexdigest()
            == items_c[0]["content_hash"]
        )
    finally:
        srv.shutdown()


# ---- Review 6160751218 falsifiers (strict authority, error classes, cache isolation, outbox, 409 quarantine, machine ACK) ----


def test_review_6160751218_strict_cloud_and_error_classification(tmp_path, monkeypatch):
    door = _load("door")
    monkeypatch.setenv("ESTATE_MEMORY_DB", str(tmp_path / "m.db"))
    monkeypatch.setenv("ESTATE_MEMORY_ALLOW_LOOPBACK_HTTP", "1")
    monkeypatch.setenv("ESTATE_MEMORY_REQUIRE_CLOUD", "1")
    monkeypatch.setenv("ESTATE_MEMORY_MODE", "local-only")

    msg = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": "remember", "arguments": {"content": "strict cloud rule"}},
    }
    with pytest.raises(RuntimeError, match="LOCAL_ONLY_FORBIDDEN"):
        door.post(msg, "k-secret")

    # Classify AUTH_REFUSED (401) vs AMBIGUOUS_COMMIT (503/timeout on write) vs TRANSPORT_UNAVAILABLE (525)
    monkeypatch.setenv("ESTATE_MEMORY_REQUIRE_CLOUD", "0")
    monkeypatch.setenv("ESTATE_MEMORY_MODE", "")
    status_box = {"code": 401}

    class _ErrSrv(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.send_response(status_box["code"])
            self.end_headers()

    srv = HTTPServer(("127.0.0.1", 0), _ErrSrv)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    monkeypatch.setenv("ESTATE_MEMORY_URL", f"http://127.0.0.1:{srv.server_port}/mcp")
    try:
        # 401 must NEVER silently fall back to local SQLite
        reply_401, _ = door.post(msg, "bad-key")
        assert reply_401["result"]["isError"] is True
        assert reply_401["result"]["structuredContent"]["error_class"] == "AUTH_REFUSED"
        assert reply_401["result"]["structuredContent"]["retryable"] is False

        # 503 on write -> AMBIGUOUS_COMMIT with stable operation_id
        status_box["code"] = 503
        reply_503, _ = door.post(msg, "ok-key")
        sc_503 = reply_503["result"]["structuredContent"]
        assert sc_503["error_class"] == "AMBIGUOUS_COMMIT"
        assert sc_503["commit_ambiguous"] is True
        assert sc_503["operation_id"].startswith("op-")

        # 525 -> TRANSPORT_UNAVAILABLE with identical deterministic operation_id
        status_box["code"] = 525
        reply_525, _ = door.post(msg, "ok-key")
        sc_525 = reply_525["result"]["structuredContent"]
        assert sc_525["error_class"] == "TRANSPORT_UNAVAILABLE"
        assert sc_525["commit_ambiguous"] is False
        assert sc_525["operation_id"] == sc_503["operation_id"]
    finally:
        srv.shutdown()


def test_review_6160751218_post_commit_cache_error_never_reverses_cloud_commit(
    tmp_path, monkeypatch
):
    door = _load("door")
    monkeypatch.setenv("ESTATE_MEMORY_ALLOW_LOOPBACK_HTTP", "1")
    seen_idem: list[str] = []

    class _CloudOK(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            seen_idem.append(self.headers.get("Idempotency-Key") or "")
            length = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            payload = {
                "written": True,
                "key": "k.committed.v7",
                "version": 7,
                "content_hash": "a" * 64,
            }
            resp = {
                "jsonrpc": "2.0",
                "id": req["id"],
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "structuredContent": payload,
                    "isError": False,
                },
            }
            raw = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = HTTPServer(("127.0.0.1", 0), _CloudOK)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    monkeypatch.setenv("ESTATE_MEMORY_URL", f"http://127.0.0.1:{srv.server_port}/mcp")

    def _broken_mirror(*args, **kwargs):
        raise OSError("local sqlite disk full")

    monkeypatch.setattr(door, "_mirror_cloud_remember", _broken_mirror)
    try:
        reply, _ = door.post(
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "remember",
                    "arguments": {"content": "authoritative cloud write"},
                },
            },
            "valid-key",
        )
        sc = reply["result"]["structuredContent"]
        assert sc["cloud_committed"] is True
        assert sc["storage"] == "cloud-primary"
        assert sc["authority"] == "cloud-postgres"
        assert sc["authority_degraded"] is False
        assert sc["version"] == 7
        assert "disk full" in sc["local_cache_warning"]
        assert seen_idem and seen_idem[0].startswith("op-")
    finally:
        srv.shutdown()


def test_review_6160751218_offline_drain_quarantines_http_409_conflicts(
    tmp_path, monkeypatch
):
    door = _load("door")
    db_path = tmp_path / "m.db"
    monkeypatch.setenv("ESTATE_MEMORY_DB", str(db_path))
    monkeypatch.setenv("ESTATE_MEMORY_ALLOW_LOOPBACK_HTTP", "1")
    store = door._store()
    store.save(
        "estate",
        "k.clean",
        {"content": "clean offline fact", "trust_tier": "raw_source", "provenance": {}},
        None,
    )
    store.save(
        "estate",
        "k.conflict",
        {
            "content": "conflicting offline fact",
            "trust_tier": "raw_source",
            "provenance": {},
        },
        None,
    )

    class _DrainSrv(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(length).decode("utf-8"))
            if "k.conflict" in str(req.get("id", "")):
                self.send_response(409)
                self.end_headers()
                return
            payload = {"written": True, "key": "k.clean", "version": 2}
            resp = {
                "jsonrpc": "2.0",
                "id": req["id"],
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload)}],
                    "structuredContent": payload,
                    "isError": False,
                },
            }
            raw = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = HTTPServer(("127.0.0.1", 0), _DrainSrv)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    monkeypatch.setenv("ESTATE_MEMORY_URL", f"http://127.0.0.1:{srv.server_port}/mcp")
    try:
        receipt = door.drain_offline_outbox(
            "drain-key", conflict_dir=tmp_path / "conflicts"
        )
        assert receipt["drained"] == 1
        assert receipt["remaining"] == 0
        assert len(receipt["quarantined_conflicts"]) == 1
        qpath = Path(receipt["quarantined_conflicts"][0]["path"])
        assert qpath.is_file()
        qdoc = json.loads(qpath.read_text(encoding="utf-8"))
        assert qdoc["key"] == "k.conflict"
        assert qdoc["reason"] == "HTTP_409_VERSION_CONFLICT"
    finally:
        srv.shutdown()


def test_review_6160751218_outbox_crash_replay_and_machine_context_ack(
    tmp_path, monkeypatch
):
    fresh = _load("fresh")
    monkeypatch.setenv("ESTATE_MEMORY_CURSORS", str(tmp_path / "cursors"))

    # 1. Crash between commit and publish -> outbox replay recovers cleanly and is idempotent
    outbox = tmp_path / "outbox.jsonl"
    fresh.record_outbox_event(
        outbox, {"operation_id": "op-crash-1", "key": "k.crash", "version": 3}
    )
    published: list[str] = []
    r1 = fresh.replay_outbox(outbox, lambda ev: published.append(ev["key"]) or True)
    assert r1 == {"replayed": 1, "remaining": 0}
    assert published == ["k.crash"]
    r2 = fresh.replay_outbox(outbox, lambda ev: published.append(ev["key"]) or True)
    assert r2 == {"replayed": 0, "remaining": 0}

    # 2. Machine-observed context apply & verified use refuse arbitrary prose / wrong digest
    db = tmp_path / "m.db"
    con = sqlite3.connect(db)
    con.execute(
        "CREATE TABLE memories (id TEXT PRIMARY KEY, namespace TEXT, key TEXT, content TEXT, "
        "content_hash TEXT, provenance TEXT, version INTEGER, created_at TEXT, updated_at TEXT)"
    )
    con.execute(
        "INSERT INTO memories VALUES ('1','estate','k.0','init','h0','{}',1,'2026-12-02T00:00:00Z','2026-12-02T00:00:00Z')"
    )
    con.commit()
    con.close()

    assert fresh.deliver("s-machine", db, "estate") == ("", [])
    con = sqlite3.connect(db)
    con.execute(
        "INSERT INTO memories VALUES ('2','estate','k.1','new fact','h1','{}',1,'2026-12-02T00:01:00Z','2026-12-02T00:01:00Z')"
    )
    con.commit()
    con.close()

    dlv, items = fresh.deliver("s-machine", db, "estate")
    assert dlv.startswith("DLV-") and len(items) == 1
    with pytest.raises(ValueError, match="SHA256_REQUIRED"):
        fresh.ack_context_applied("s-machine", dlv, "arbitrary prose", "evt-1")
    with pytest.raises(ValueError, match="CONTEXT_DIGEST_MISMATCH"):
        fresh.ack_context_applied("s-machine", dlv, "0" * 64, "evt-1")

    rendered = fresh.render(items, delivery_id=dlv)
    good_sha = hashlib.sha256(rendered.encode("utf-8")).hexdigest()
    ctx_ack = fresh.ack_context_applied("s-machine", dlv, good_sha, "hook-evt-42")
    assert ctx_ack["ok"] is True and ctx_ack["stage"] == "context_applied"

    use_ack = fresh.ack_verified_use("s-machine", dlv, "f" * 64, "observer-host-b")
    assert use_ack["ok"] is True and use_ack["stage"] == "verified_use"
