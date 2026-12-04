"""Falsifiers for Unified Memory Server native /estate/mcp + transactional outbox (#8061)."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import sys
import types
from pathlib import Path

os.environ.setdefault("DATABASE_URL", "postgresql://test@127.0.0.1:5432/test")

import pytest
from fastapi import HTTPException
from starlette.requests import Request

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

if importlib.util.find_spec("psycopg") is None:
    _pg = types.ModuleType("psycopg")
    _pg_rows = types.ModuleType("psycopg.rows")
    _pg_rows.dict_row = object()
    _pg_types = types.ModuleType("psycopg.types")
    _pg_json = types.ModuleType("psycopg.types.json")

    class _Jsonb:
        def __init__(self, obj):
            self.obj = obj

    _pg_json.Jsonb = _Jsonb
    _pg_errors = types.ModuleType("psycopg.errors")
    _pg_errors.InvalidName = type("InvalidName", (Exception,), {})
    _pg.errors = _pg_errors
    _pg_pool = types.ModuleType("psycopg_pool")
    _pg_pool.AsyncConnectionPool = object
    sys.modules["psycopg"] = _pg
    sys.modules["psycopg.rows"] = _pg_rows
    sys.modules["psycopg.types"] = _pg_types
    sys.modules["psycopg.types.json"] = _pg_json
    sys.modules["psycopg.errors"] = _pg_errors
    sys.modules["psycopg_pool"] = _pg_pool

import main as ums  # noqa: E402


class _FakeTx:
    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False


class _FakeCursor:
    def __init__(self, state: dict):
        self.state = state
        self._last = None
        self._rows = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def execute(self, sql: str, params=None):
        self.state["sql"].append((sql.strip(), params))
        s = " ".join(sql.split()).upper()
        if "SELECT SEQ, MEMORY_ID, VERSION, CONTENT_HASH FROM MEMORY_OUTBOX" in s:
            tenant, op_id = params
            self._last = self.state["outbox_by_op"].get((tenant, op_id))
        elif "SELECT ID, VERSION, TRUST_TIER, VALID_FROM FROM MEMORIES" in s:
            ns, key = params
            self._last = self.state["memories"].get((ns, key))
        elif "INSERT INTO MEMORIES" in s:
            tenant, ns, key, content, chash, tier, prov, vfrom, _vec = params
            rec = {
                "id": "11111111-1111-1111-1111-111111111111",
                "version": 1,
                "trust_tier": tier,
                "valid_from": vfrom,
                "content": content,
                "content_hash": chash,
            }
            self.state["memories"][(ns, key)] = rec
            self._last = {"id": rec["id"], "version": rec["version"]}
        elif "INSERT INTO MEMORY_OUTBOX" in s:
            tenant, op_id, ns, key, mid, ver, chash, kind, payload = params
            self.state["seq"] += 1
            row = {
                "seq": self.state["seq"],
                "tenant_id": tenant,
                "operation_id": op_id,
                "namespace": ns,
                "key": key,
                "memory_id": mid,
                "version": ver,
                "content_hash": chash,
                "event_kind": kind,
                "payload": getattr(payload, "obj", payload),
                "published_at": None,
            }
            self.state["outbox_by_op"][(tenant, op_id)] = row
            self.state["outbox"].append(row)
            self._last = {"seq": row["seq"]}
        elif "FROM MEMORY_OUTBOX WHERE PUBLISHED_AT IS NULL" in s:
            self._rows = [r for r in self.state["outbox"] if r["published_at"] is None]
        elif "UPDATE MEMORY_OUTBOX SET PUBLISHED_AT" in s:
            (seq,) = params
            for r in self.state["outbox"]:
                if r["seq"] == seq:
                    r["published_at"] = "2026-12-03T00:00:00Z"
        elif "SELECT 1 AS OK" in s:
            self._last = {"ok": 1}

    async def fetchone(self):
        return self._last

    async def fetchall(self):
        return list(self._rows)


class _FakeConn:
    def __init__(self, state: dict):
        self.state = state

    def transaction(self):
        return _FakeTx()

    def cursor(self):
        return _FakeCursor(self.state)


def _json_request(body: dict) -> Request:
    raw = json.dumps(body).encode("utf-8")

    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/estate/mcp",
        "headers": [(b"content-type", b"application/json")],
    }
    return Request(scope, receive)


def test_schema_declares_transactional_memory_outbox_with_rls_and_idempotency():
    sql = (SERVER_DIR / "schema.sql").read_text(encoding="utf-8")
    assert "CREATE TABLE IF NOT EXISTS memory_outbox" in sql
    assert "UNIQUE (tenant_id, operation_id)" in sql
    assert "ALTER TABLE memory_outbox FORCE ROW LEVEL SECURITY;" in sql
    assert "GRANT SELECT, INSERT, UPDATE ON memory_outbox TO memory_app;" in sql


def test_native_estate_mcp_remember_outbox_idempotent_replay_and_relay(monkeypatch):
    monkeypatch.setattr(ums, "_embed", lambda *a, **k: None)
    state = {"sql": [], "memories": {}, "outbox": [], "outbox_by_op": {}, "seq": 0}
    conn = _FakeConn(state)
    auth = {
        "tenant_id": "22222222-2222-2222-2222-222222222222",
        "surface": "cloud-worker",
    }

    # 1. tools/list works natively without 3-hop OKE agentgateway
    list_res = asyncio.run(
        ums.estate_mcp_jsonrpc(
            _json_request({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            idempotency_key=None,
            auth=auth,
            conn=conn,
        )
    )
    tool_names = [t["name"] for t in list_res["result"]["tools"]]
    assert set(tool_names) == {"brief", "recall", "remember"}

    # 2. remember writes memories + memory_outbox atomically in one transaction
    req_body = {
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "remember",
            "arguments": {
                "namespace": "estate",
                "key": "k.native.mcp",
                "content": "Unified Memory serves /estate/mcp natively with outbox.",
                "subject": "unified-memory",
                "kind": "decision",
                "operation_id": "op-unique-001",
            },
        },
    }
    r1 = asyncio.run(
        ums.estate_mcp_jsonrpc(
            _json_request(req_body),
            idempotency_key="op-unique-001",
            auth=auth,
            conn=conn,
        )
    )
    sc1 = r1["result"]["structuredContent"]
    assert sc1["written"] is True
    assert sc1["storage"] == "cloud-primary"
    assert sc1["authority"] == "cloud-postgres"
    assert sc1["version"] == 1
    assert sc1["outbox_seq"] == 1
    assert len(sc1["content_hash"]) == 64
    assert len(state["outbox"]) == 1

    # 3. Duplicate Idempotency-Key replays exact committed receipt without bumping version
    r2 = asyncio.run(
        ums.estate_mcp_jsonrpc(
            _json_request(req_body),
            idempotency_key="op-unique-001",
            auth=auth,
            conn=conn,
        )
    )
    sc2 = r2["result"]["structuredContent"]
    assert sc2["status"] == "IDEMPOTENT_REPLAY"
    assert sc2["version"] == 1
    assert sc2["outbox_seq"] == 1
    assert sc2["content_hash"] == sc1["content_hash"]
    assert len(state["outbox"]) == 1

    # 4. Version drift raises HTTP 409 CONFLICT
    conflict_body = {
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "remember",
            "arguments": {
                "namespace": "estate",
                "key": "k.native.mcp",
                "content": "Conflicting update with stale version",
                "expected_version": 99,
                "operation_id": "op-conflict-002",
            },
        },
    }
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            ums.estate_mcp_jsonrpc(
                _json_request(conflict_body),
                idempotency_key="op-conflict-002",
                auth=auth,
                conn=conn,
            )
        )
    assert exc_info.value.status_code == 409

    # 5. Outbox relay recovers crash between commit and publish; failed publish keeps row pending
    fail_res = asyncio.run(ums.relay_outbox_once(conn, publish_fn=lambda _r: False))
    assert fail_res == {"published": 0, "failed": 1}
    assert state["outbox"][0]["published_at"] is None

    seen_published = []
    ok_res = asyncio.run(
        ums.relay_outbox_once(
            conn, publish_fn=lambda r: seen_published.append(r["operation_id"]) or True
        )
    )
    assert ok_res == {"published": 1, "failed": 0}
    assert seen_published == ["op-unique-001"]
    assert state["outbox"][0]["published_at"] is not None


def test_health_fails_closed_when_postgres_pool_uninitialized(monkeypatch):
    monkeypatch.setattr(ums, "pool", None)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(ums.health_check())
    assert exc_info.value.status_code == 503
