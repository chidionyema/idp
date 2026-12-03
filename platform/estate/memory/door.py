"""The memory door, from any runtime: cloud-primary authority with honest local fallback (#6156, #8061).

Authority model (reversed 2026-12-02 per #8061):
  1. Cloud Postgres MCP gateway (`ESTATE_MEMORY_URL` or `runtimes.json` -> `https://mcp.meridianlabs.cloud/estate/mcp`)
     is ALWAYS the primary authority for `brief`, `recall`, and `remember`.
  2. Successful cloud writes are mirrored into local SQLite (`synced=1`) as a read-through cache
     and broadcast in real time over NATS (`ESTATE.MEMORY.UPDATED`) via `fresh.publish_memory_update`.
  3. Only when cloud transport fails (or no cloud key is present and `ESTATE_MEMORY_REQUIRE_CLOUD != "1"`)
     does the door degrade to local SQLite fallback -- explicitly stamped `storage="local-fallback-degraded"`,
     `authority_degraded=True`, and `cloud_error="<reason>"`, never masquerading as cloud authority.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Optional, Tuple

HERE = Path(__file__).resolve().parent
MANIFEST = json.loads((HERE / "runtimes.json").read_text(encoding="utf-8"))
import local_store  # noqa: E402

try:
    import fresh as _fresh_mod  # noqa: E402
except Exception:  # pragma: no cover
    _fresh_mod = None

_SYNC_GUARD = threading.Lock()
_LAST_SYNC_ATTEMPT = 0.0
_LOCAL_STORE = None
_LOCAL_NAMESPACE = os.environ.get("ESTATE_MEMORY_NAMESPACE", "estate")

MCP_TOOLS = [
    {
        "name": "brief",
        "description": "Relevant and recent estate memory for a task.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string"},
                "limit": {"type": "integer", "default": 8},
            },
        },
    },
    {
        "name": "recall",
        "description": "Recall estate memory by query and structured filters.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "subject": {"type": "string"},
                "kind": {"type": "string"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "limit": {"type": "integer", "default": 5},
            },
        },
    },
    {
        "name": "remember",
        "description": "Write one durable estate memory.",
        "inputSchema": {
            "type": "object",
            "required": ["content"],
            "properties": {
                "content": {"type": "string"},
                "subject": {"type": "string"},
                "kind": {"type": "string"},
                "tags": {"type": "array", "items": {"type": "string"}},
                "source": {"type": "string"},
                "runtime": {"type": "string"},
            },
        },
    },
]


def _store():
    global _LOCAL_STORE
    env_db = os.environ.get("ESTATE_MEMORY_DB", "").strip()
    target = Path(env_db) if env_db else local_store.DEFAULT_DB
    if _LOCAL_STORE is None or getattr(_LOCAL_STORE, "path", None) != target:
        _LOCAL_STORE = local_store.Store(target)
    return _LOCAL_STORE


def _door_url() -> str:
    door = MANIFEST["door"]
    url_env = door.get("url_env") or "ESTATE_MEMORY_URL"
    return (os.environ.get(url_env) or door["url"]).strip()


def _memory_key(content: str, metadata: dict) -> str:
    subject = (
        re.sub(r"[^a-z0-9_-]+", "-", metadata["subject"].lower()).strip("-")
        or "general"
    )
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()[:16]
    return f"{metadata['kind']}.{subject[:120]}.{digest}"


def _item(row: dict) -> dict:
    return {"text": row["content"], "metadata": row.get("provenance") or {}}


def _publish_push_event(
    key: str, version: int, metadata: dict, content: str, storage: str
) -> None:
    if _fresh_mod is None:
        return
    try:
        _fresh_mod.publish_memory_update(
            {
                "namespace": _LOCAL_NAMESPACE,
                "key": key,
                "version": version,
                "subject": metadata.get("subject", ""),
                "kind": metadata.get("kind", "fact"),
                "runtime": metadata.get("runtime", ""),
                "storage": storage,
                "content_sha256": hashlib.sha256(content.encode("utf-8")).hexdigest(),
                "ts": int(time.time()),
            }
        )
    except (ImportError, OSError, ValueError, TypeError, RuntimeError):
        return


def _mirror_cloud_remember(args: dict, cloud_payload: dict) -> None:
    """Write-through cache of an authoritative cloud remember into local SQLite (synced=1)."""
    try:
        content = str(args.get("content") or "").strip()
        if not content:
            return
        tags = sorted(
            {str(t).strip().lower() for t in (args.get("tags") or []) if str(t).strip()}
        )
        metadata = {
            "subject": str(args.get("subject") or "").strip(),
            "kind": str(args.get("kind") or "fact").strip().lower(),
            "tags": tags,
            "source": str(args.get("source") or "mcp").strip(),
            "runtime": str(args.get("runtime") or "").strip().lower(),
            "rung": "cloud-primary",
            "storage": "cloud-primary",
        }
        key = str(cloud_payload.get("key") or _memory_key(content, metadata))
        cloud_ver = int(cloud_payload.get("version") or 0)
        if cloud_ver < 1:
            return
        cloud_digest = str(
            cloud_payload.get("content_hash")
            or cloud_payload.get("commit_digest")
            or hashlib.sha256(content.encode("utf-8")).hexdigest()
        )
        saved = _store().save(
            _LOCAL_NAMESPACE,
            key,
            {"content": content, "trust_tier": "raw_source", "provenance": metadata},
            None,
        )
        if saved.get("_status", 500) < 400:
            _store().mark_synced(_LOCAL_NAMESPACE, [key])
            _publish_push_event(
                key,
                cloud_ver,
                {
                    **metadata,
                    "commit_digest": cloud_digest,
                    "operation_id": str(cloud_payload.get("operation_id") or ""),
                },
                content,
                "cloud-primary",
            )
    except (OSError, ValueError, TypeError, RuntimeError):
        return


def _operation_id(arguments: dict) -> str:
    """Stable deterministic idempotency key for a memory write (review 6160751218)."""
    existing = str(arguments.get("operation_id") or "").strip()
    if existing:
        return existing
    canonical = json.dumps(
        {
            "namespace": _LOCAL_NAMESPACE,
            "subject": str(arguments.get("subject") or "").strip(),
            "kind": str(arguments.get("kind") or "fact").strip().lower(),
            "content": str(arguments.get("content") or "").strip(),
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return "op-" + hashlib.sha256(canonical).hexdigest()[:24]


def classify_cloud_error(exc: BaseException, *, is_write: bool = False) -> str:
    """Distinguish AUTH_REFUSED vs AMBIGUOUS_COMMIT vs TRANSPORT_UNAVAILABLE."""
    if isinstance(exc, urllib.error.HTTPError):
        if exc.code in (401, 403):
            return "AUTH_REFUSED"
        if exc.code in (500, 502, 503, 504) and is_write:
            return "AMBIGUOUS_COMMIT"
        if exc.code in (520, 521, 522, 523, 524, 525, 526):
            return "TRANSPORT_UNAVAILABLE"
        return "AMBIGUOUS_COMMIT" if is_write else "TRANSPORT_UNAVAILABLE"
    if isinstance(exc, TimeoutError) or (
        isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, TimeoutError)
    ):
        return "AMBIGUOUS_COMMIT" if is_write else "TRANSPORT_UNAVAILABLE"
    return "TRANSPORT_UNAVAILABLE"


def _has_authoritative_commit_receipt(sc: Any) -> bool:
    """Explicit committed cloud receipt required before mirroring/publishing."""
    return (
        isinstance(sc, dict)
        and sc.get("written") is True
        and int(sc.get("version") or 0) >= 1
    )


def _local_memory(
    message: dict,
    *,
    cloud_error: str = "",
    error_class: str = "TRANSPORT_UNAVAILABLE",
    operation_id: str = "",
) -> Optional[dict]:
    method = message.get("method")
    mid = message.get("id")
    if mid is None:
        return None
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid, "result": {"tools": MCP_TOOLS}}
    if method != "tools/call":
        return None
    params = message.get("params") or {}
    name = params.get("name")
    args = params.get("arguments") or {}
    if name not in {"brief", "recall", "remember"}:
        return None
    try:
        if name == "remember":
            content = str(args.get("content") or "").strip()
            if not content:
                raise ValueError("content is empty")
            tags = sorted(
                {
                    str(t).strip().lower()
                    for t in (args.get("tags") or [])
                    if str(t).strip()
                }
            )
            metadata = {
                "subject": str(args.get("subject") or "").strip(),
                "kind": str(args.get("kind") or "fact").strip().lower(),
                "tags": tags,
                "source": str(args.get("source") or "mcp").strip(),
                "runtime": str(args.get("runtime") or "").strip().lower(),
                "rung": "local-fallback-degraded",
                "storage": "local-fallback-degraded",
            }
            key = _memory_key(content, metadata)
            saved = _store().save(
                _LOCAL_NAMESPACE,
                key,
                {
                    "content": content,
                    "trust_tier": "raw_source",
                    "provenance": metadata,
                },
                None,
            )
            if saved["_status"] >= 400:
                raise ValueError(json.dumps(saved["_body"]))
            ver = int(saved["_body"].get("version") or 1)
            _publish_push_event(key, ver, metadata, content, "local-fallback-degraded")
            payload = {
                "written": True,
                "namespace": _LOCAL_NAMESPACE,
                "key": key,
                "version": ver,
                "trust_tier": "raw_source",
                "rung": "local-fallback-degraded",
                "storage": "local-fallback-degraded",
                "authority": "local-cache-degraded",
                "authority_degraded": True,
                "error_class": error_class,
                "commit_ambiguous": error_class == "AMBIGUOUS_COMMIT",
                "operation_id": operation_id or _operation_id(args),
                "cloud_error": cloud_error or "cloud_unavailable",
                "queued_for_cloud_sync": True,
            }
        elif name == "recall":
            query = str(args.get("query") or "").strip()
            limit = int(args.get("limit") or 5)
            rows = (
                _store().search(query, _LOCAL_NAMESPACE, limit)
                if query
                else _store().list(_LOCAL_NAMESPACE, limit)
            )
            subject = str(args.get("subject") or "")
            kind = str(args.get("kind") or "").lower()
            tags = {str(t).lower() for t in (args.get("tags") or [])}
            rows = [
                row
                for row in rows
                if (not subject or row["provenance"].get("subject") == subject)
                and (not kind or row["provenance"].get("kind") == kind)
                and tags.issubset(set(row["provenance"].get("tags") or []))
            ]
            payload = {
                "memories": [_item(row) for row in rows],
                "count": len(rows),
                "namespace": _LOCAL_NAMESPACE,
                "ranking": "lexical",
                "storage": "local-fallback-degraded",
                "authority": "local-cache-degraded",
                "authority_degraded": True,
                "cloud_error": cloud_error or "cloud_unavailable",
            }
        else:
            task = str(args.get("task") or "").strip()
            limit = int(args.get("limit") or 8)
            relevant = (
                [_item(row) for row in _store().search(task, _LOCAL_NAMESPACE, limit)]
                if task
                else []
            )
            recent = [
                _item(row)
                for row in _store().recent(
                    [_LOCAL_NAMESPACE], ("decision", "incident"), limit
                )
            ]
            payload = {
                "relevant": relevant,
                "recent": recent,
                "namespace": _LOCAL_NAMESPACE,
                "search_by_meaning": False,
                "storage": "local-fallback-degraded",
                "authority": "local-cache-degraded",
                "authority_degraded": True,
                "cloud_error": cloud_error or "cloud_unavailable",
            }
        return {
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "content": [{"type": "text", "text": json.dumps(payload)}],
                "structuredContent": payload,
                "isError": False,
            },
        }
    except Exception as exc:
        payload = {
            "error": f"{type(exc).__name__}: {exc}",
            "storage": "local-fallback-degraded",
            "authority_degraded": True,
        }
        return {
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "content": [{"type": "text", "text": json.dumps(payload)}],
                "structuredContent": payload,
                "isError": True,
            },
        }


def key() -> str:
    door = MANIFEST["door"]
    for env_name in [door["key_env"], *(door.get("alt_key_envs") or [])]:
        val = os.environ.get(env_name, "").strip()
        if val:
            return val
    loader_env = door.get("vault_loader_env") or "ESTATE_VAULT_LOADER"
    loader_path = os.environ.get(loader_env) or door.get("vault_loader") or ""
    if not loader_path:
        return ""
    loader = Path(os.path.expanduser(loader_path))
    if not loader.exists():
        return ""
    try:
        out = subprocess.run(  # noqa: S603
            [str(loader), *(door.get("vault_entry") or [])],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def _stamp_cloud_authority(reply: Optional[dict]) -> Optional[dict]:
    if not isinstance(reply, dict):
        return reply
    res = reply.get("result")
    if not isinstance(res, dict) or res.get("isError"):
        return reply
    sc = res.get("structuredContent")
    if isinstance(sc, dict):
        sc = dict(sc)
        sc["storage"] = "cloud-primary"
        sc["authority"] = "cloud-postgres"
        sc["authority_degraded"] = False
        res["structuredContent"] = sc
        res["content"] = [{"type": "text", "text": json.dumps(sc)}]
    return reply


def post(
    message: dict, secret: str, timeout: float = 10, session: str = ""
) -> Tuple[Optional[dict], str]:
    """POST one JSON-RPC message; Cloud Postgres MCP gateway is primary, local SQLite is degraded fallback.

    Enforces review 6160751218 invariants:
    - ESTATE_MEMORY_REQUIRE_CLOUD=1 refuses even when ESTATE_MEMORY_MODE=local-only.
    - Distinguishes AUTH_REFUSED (never falls back to offline cache), AMBIGUOUS_COMMIT
      (carries stable operation_id for idempotent retry), and TRANSPORT_UNAVAILABLE.
    - Binds actual cloud-committed version/digest; post-commit local cache errors never
      reverse or mask a committed cloud write.
    """
    require_cloud = os.environ.get("ESTATE_MEMORY_REQUIRE_CLOUD", "0") == "1"
    local_only = os.environ.get("ESTATE_MEMORY_MODE", "").lower() == "local-only"
    method = message.get("method")
    if method == "tools/list":
        return {
            "jsonrpc": "2.0",
            "id": message.get("id"),
            "result": {"tools": MCP_TOOLS},
        }, session

    if require_cloud and local_only:
        raise RuntimeError("ERR_CLOUD_MEMORY_REQUIRED_LOCAL_ONLY_FORBIDDEN")

    params = message.get("params") or {}
    is_write = method == "tools/call" and params.get("name") == "remember"
    op_id = ""
    outbound = message
    if is_write:
        args = dict(params.get("arguments") or {})
        op_id = _operation_id(args)
        args["operation_id"] = op_id
        outbound = {**message, "params": {**params, "arguments": args}}

    cloud_err = ""
    err_class = "TRANSPORT_UNAVAILABLE"
    if not local_only and secret:
        try:
            reply, new_session = _remote_post(
                outbound,
                secret,
                timeout=timeout,
                session=session,
                idempotency_key=op_id,
            )
        except Exception as exc:
            err_class = classify_cloud_error(exc, is_write=is_write)
            cloud_err = f"{type(exc).__name__}: {exc}"
            if err_class == "AUTH_REFUSED":
                if require_cloud:
                    raise
                payload = {
                    "error": cloud_err,
                    "error_class": "AUTH_REFUSED",
                    "retryable": False,
                    "authority": "cloud-postgres",
                    "authority_degraded": False,
                }
                return (
                    {
                        "jsonrpc": "2.0",
                        "id": message.get("id"),
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(payload)}],
                            "structuredContent": payload,
                            "isError": True,
                        },
                    },
                    session,
                )
            if require_cloud:
                raise
        else:
            # Post-commit cache mirror & push are strictly isolated from cloud transport errors:
            # a local SQLite error can NEVER reverse a committed cloud write.
            stamped = _stamp_cloud_authority(reply)
            if is_write and isinstance(stamped, dict):
                res = stamped.get("result") or {}
                sc = res.get("structuredContent") or {}
                if not res.get("isError") and _has_authoritative_commit_receipt(sc):
                    sc = dict(sc)
                    sc["operation_id"] = op_id
                    sc["cloud_committed"] = True
                    try:
                        _mirror_cloud_remember(outbound["params"]["arguments"], sc)
                        _sync_pending_async(secret)
                    except Exception as cache_exc:
                        sc["local_cache_warning"] = (
                            f"{type(cache_exc).__name__}: {cache_exc}"
                        )
                    res["structuredContent"] = sc
                    res["content"] = [{"type": "text", "text": json.dumps(sc)}]
            return stamped, new_session
    elif not secret:
        cloud_err = "ERR_NO_CLOUD_KEY"
        err_class = "AUTH_REFUSED"
        if require_cloud:
            raise RuntimeError("ERR_CLOUD_MEMORY_REQUIRED_NO_KEY")

    local_reply = _local_memory(
        outbound,
        cloud_error=cloud_err,
        error_class=err_class,
        operation_id=op_id,
    )
    if local_reply is not None:
        return local_reply, session
    return _remote_post(
        outbound, secret, timeout=timeout, session=session, idempotency_key=op_id
    )


def _remote_post(
    message: dict,
    secret: str,
    timeout: float = 10,
    session: str = "",
    *,
    idempotency_key: str = "",
) -> Tuple[Optional[dict], str]:
    """Cloud Postgres authoritative MCP transport."""
    door = MANIFEST["door"]
    url = _door_url()
    if not (
        url.startswith("https://")
        or (
            os.environ.get("ESTATE_MEMORY_ALLOW_LOOPBACK_HTTP") == "1"
            and url.startswith("http://127.0.0.1:")
        )
    ):
        raise ValueError(f"memory door must be https, got {url}")
    headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        door["header"]: f"{door['scheme']} {secret}",
    }
    if session:
        headers["mcp-session-id"] = session
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    req = urllib.request.Request(  # noqa: S310
        url, json.dumps(message).encode("utf-8"), headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        session = resp.headers.get("mcp-session-id", session)
        body = resp.read().decode("utf-8")
    if "id" not in message:
        return None, session
    return _reply(body, message["id"]), session


def _sync_pending_async(secret: str) -> None:
    global _LAST_SYNC_ATTEMPT
    now = time.monotonic()
    if now - _LAST_SYNC_ATTEMPT < 30 or not _SYNC_GUARD.acquire(blocking=False):
        return
    _LAST_SYNC_ATTEMPT = now

    def run() -> None:
        try:
            sync_pending(secret, timeout=5)
        finally:
            _SYNC_GUARD.release()

    threading.Thread(target=run, name="memory-cloud-sync", daemon=True).start()


def drain_offline_outbox(
    secret: str,
    *,
    timeout: float = 5.0,
    batch_size: int = 500,
    max_batches: int = 20,
    conflict_dir: Optional[Path] = None,
) -> dict:
    """Drain ALL degraded-offline local writes into authoritative Cloud Postgres with conflict quarantine.

    Replays every pending row with a stable `operation_id` and `expected_version`.
    - HTTP 409 version conflict -> quarantined to `conflict_dir` (never blindly overwritten or deleted).
    - HTTP 401/403 auth refusal -> halts immediately with `auth_refused=True`.
    """
    drained = 0
    quarantined: list[dict] = []
    errors: list[str] = []
    auth_refused = False
    cdir = conflict_dir or (
        Path(
            os.environ.get("ESTATE_MEMORY_DB")
            or Path.home() / ".estate/memory/memory.db"
        ).parent
        / "quarantine"
        / "conflicts"
    )
    for _ in range(max_batches):
        rows = _store().pending(_LOCAL_NAMESPACE, limit=batch_size)
        if not rows:
            break
        batch_synced: list[str] = []
        stop = False
        for row in rows:
            args = {
                "content": row["content"],
                "subject": row["provenance"].get("subject", ""),
                "kind": row["provenance"].get("kind", "fact"),
                "tags": row["provenance"].get("tags", []),
                "source": row["provenance"].get("source", "mcp"),
                "runtime": row["provenance"].get("runtime", ""),
                "expected_version": int(row.get("version") or 1),
            }
            op_id = _operation_id(args)
            args["operation_id"] = op_id
            try:
                reply, _ = _remote_post(
                    {
                        "jsonrpc": "2.0",
                        "id": f"sync:{row['key']}",
                        "method": "tools/call",
                        "params": {"name": "remember", "arguments": args},
                    },
                    secret,
                    timeout=timeout,
                    idempotency_key=op_id,
                )
            except urllib.error.HTTPError as exc:
                if exc.code == 409:
                    cdir.mkdir(parents=True, exist_ok=True)
                    rec = {
                        "key": row["key"],
                        "operation_id": op_id,
                        "local_version": int(row.get("version") or 1),
                        "content_hash": row.get("content_hash")
                        or hashlib.sha256(row["content"].encode("utf-8")).hexdigest(),
                        "content": row["content"],
                        "quarantined_at": int(time.time()),
                        "reason": "HTTP_409_VERSION_CONFLICT",
                    }
                    qfile = cdir / f"conflict-{op_id}.json"
                    qfile.write_text(
                        json.dumps(rec, indent=2, sort_keys=True), encoding="utf-8"
                    )
                    quarantined.append({"key": row["key"], "path": str(qfile)})
                    batch_synced.append(row["key"])
                    continue
                if exc.code in (401, 403):
                    auth_refused = True
                    errors.append(f"AUTH_REFUSED:{exc.code}")
                    stop = True
                    break
                errors.append(f"HTTP_{exc.code}:{row['key']}")
                stop = True
                break
            except Exception as exc:
                errors.append(f"{type(exc).__name__}:{row['key']}")
                stop = True
                break
            result = (reply or {}).get("result") or {}
            payload = result.get("structuredContent") or {}
            if result.get("isError") or not _has_authoritative_commit_receipt(payload):
                errors.append(f"UNCOMMITTED:{row['key']}")
                stop = True
                break
            batch_synced.append(row["key"])
            drained += 1
        if batch_synced:
            _store().mark_synced(_LOCAL_NAMESPACE, batch_synced)
        if stop or not batch_synced:
            break
    remaining = len(_store().pending(_LOCAL_NAMESPACE, limit=batch_size))
    return {
        "drained": drained,
        "remaining": remaining,
        "quarantined_conflicts": quarantined,
        "auth_refused": auth_refused,
        "errors": errors,
    }


def sync_pending(secret: str, timeout: float = 5) -> int:
    """Drain any degraded-offline local writes into authoritative Cloud Postgres."""
    return int(drain_offline_outbox(secret, timeout=timeout)["drained"])


def _reply(body: str, want: Any) -> Optional[dict]:
    chunks = (
        [body]
        if body.lstrip().startswith("{")
        else [
            line[5:].strip() for line in body.splitlines() if line.startswith("data:")
        ]
    )
    for chunk in chunks:
        try:
            msg = json.loads(chunk)
        except json.JSONDecodeError:
            continue
        if isinstance(msg, dict) and msg.get("id") == want:
            return msg
    return None


def call(tool: str, arguments: dict, secret: str, timeout: float = 10):
    """Call one memory tool; return its structured result, or raise."""
    reply, _ = post(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool, "arguments": arguments},
        },
        secret,
        timeout,
    )
    if not reply or "error" in reply:
        raise RuntimeError((reply or {}).get("error", "no reply"))
    result = reply["result"]
    if result.get("isError"):
        raise RuntimeError(result.get("content"))
    if "structuredContent" in result:
        return result["structuredContent"]
    text = "".join(c.get("text", "") for c in result.get("content", []))
    return json.loads(text)
