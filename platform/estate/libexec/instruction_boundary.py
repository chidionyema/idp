"""Instruction-linked receipts in the existing executor ledger.

Valid means linkage and integrity against that ledger, not operational certification
or authenticity against a process that can rewrite the ledger.
"""

from __future__ import annotations
import hashlib
import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = "estate.response/v1"
FIELDS = ("instruction_id", "instruction_sha256", "claim", "agent", "session_id")


class Refused(ValueError):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def initialize(conn):
    conn.execute(
        "CREATE TABLE IF NOT EXISTS execution_reports (ticket_id TEXT PRIMARY KEY, document TEXT NOT NULL, sha256 TEXT NOT NULL)"
    )
    conn.commit()


def load_policy(path):
    p = Path(path)
    if not p.exists():
        return None
    try:
        policy = json.loads(p.read_text())
    except (OSError, ValueError) as exc:
        raise Refused("instruction policy unreadable: " + str(exc)) from exc
    return _validate_policy(policy)


def _validate_policy(policy):
    if (
        not isinstance(policy, dict)
        or policy.get("schema_version") != 1
        or policy.get("enforce") is not True
    ):
        raise Refused("instruction policy invalid; an agent cannot opt out")
    for key in ("instruction_id", "instruction_sha256"):
        if not isinstance(policy.get(key), str) or not policy[key]:
            raise Refused("instruction policy lacks " + key)
    return policy


def validate_context(context, policy):
    if not isinstance(context, dict):
        raise Refused("structured instruction context required")
    for key in FIELDS:
        if not isinstance(context.get(key), str) or not context[key].strip():
            raise Refused("missing context field: " + key)
    if not re.fullmatch(r"[0-9a-f]{64}", context["instruction_sha256"]):
        raise Refused("instruction digest must be SHA-256")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+#[1-9][0-9]*", context["claim"]):
        raise Refused("claim must be owner/repo#issue")
    for key in ("instruction_id", "instruction_sha256"):
        if context[key] != policy.get(key):
            raise Refused("stale or mismatched " + key)
    return {k: context[k] for k in FIELDS}


def verify_live_claim(context):
    """Reuse the estate's one focus reader and claim parser, not a second claim ledger."""
    import importlib.util
    import os
    import pwd
    import time

    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    candidates = [
        Path(__file__).resolve().parent.parent / "memory/focus.py",
        home / ".estate/memory/platform/estate/memory/focus.py",
        home / ".estate/runtime/idp/platform/estate/memory/focus.py",
    ]
    path = next((p for p in candidates if p.is_file()), None)
    if path is None:
        raise Refused("shared focus reader is unavailable")
    spec = importlib.util.spec_from_file_location("estate_instruction_focus", path)
    focus = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(focus)
    repo, number = context["claim"].rsplit("#", 1)
    raw = focus._gh(
        [
            "issue",
            "view",
            number,
            "--repo",
            repo,
            "--json",
            "number,title,state,body,comments",
        ],
        focus.STATE_TIMEOUT_S,
    )
    if raw is None:
        raise Refused("shared focus reader could not verify the claim")
    issue = json.loads(raw)
    if issue.get("state") != "OPEN":
        raise Refused("claim issue is not open")
    matches = [
        m
        for c in issue.get("comments", [])
        for m in [focus.CLAIM_COMMENT_RE.search(c.get("body", ""))]
        if m
    ]
    if not matches:
        raise Refused("claim declaration is missing")
    now = time.time()
    heartbeat = focus._parse_ts(matches[-1].group(3))
    if heartbeat is None or heartbeat > now + 60:
        raise Refused("claim heartbeat is invalid or future-dated")
    rows = focus.register_from_issues([issue], now)
    if (
        len(rows) != 1
        or rows[0]["agent"] != context["agent"]
        or rows[0]["live"] is not True
    ):
        raise Refused("claim is stale or belongs to another agent")
    return {
        "url": "https://github.com/" + repo + "/issues/" + number,
        "holder": rows[0]["agent"],
        "heartbeat": matches[-1].group(3),
        "paths": rows[0]["paths"],
        "work_instruction_sha256": hashlib.sha256(
            issue.get("body", "").encode()
        ).hexdigest(),
        "observed_at": datetime.now(timezone.utc).isoformat(),
        "verifier": "shared focus reader: " + str(path),
    }


def record(conn, ticket_id, context, status, steps, output):
    initialize(conn)
    if conn.execute(
        "SELECT 1 FROM execution_reports WHERE ticket_id=?", (ticket_id,)
    ).fetchone():
        raise Refused("ticket receipt cannot be reissued")
    success = (
        status == "ok"
        and bool(steps)
        and all(type(s.get("exit")) is int and s["exit"] == 0 for s in steps)
    )
    body = {
        "schema_version": SCHEMA,
        "ticket_id": ticket_id,
        "context": dict(context),
        "outcome": {
            "status": "succeeded" if success else "blocked",
            "scope": "intent_execution",
            "operational": False,
        },
        "proof": {
            "steps": steps,
            "output_sha256": hashlib.sha256(output.encode()).hexdigest(),
            "line": (output.strip().splitlines() or [""])[-1][:400],
        },
        "issued_at": datetime.now(timezone.utc).isoformat(),
    }
    report = dict(body, sha256=digest(body))
    conn.execute(
        "INSERT INTO execution_reports VALUES (?,?,?)",
        (ticket_id, canonical(report), report["sha256"]),
    )
    conn.commit()
    return report


def verify(conn, report):
    if not isinstance(report, dict) or report.get("schema_version") != SCHEMA:
        return {"valid": False, "reason": "structured estate response required"}
    try:
        row = conn.execute(
            "SELECT document,sha256 FROM execution_reports WHERE ticket_id=?",
            (report.get("ticket_id"),),
        ).fetchone()
    except sqlite3.Error:
        return {"valid": False, "reason": "executor receipt ledger unavailable"}
    if not row:
        return {"valid": False, "reason": "receipt not issued by this executor"}
    body = {k: v for k, v in report.items() if k != "sha256"}
    if (
        digest(body) != report.get("sha256")
        or canonical(report) != row[0]
        or row[1] != report.get("sha256")
    ):
        return {
            "valid": False,
            "reason": "receipt or binding differs from executor record",
        }
    return {
        "valid": True,
        "ticket_id": report["ticket_id"],
        "context": report["context"],
        "outcome": report["outcome"],
    }


def admit_policy(conn, path):
    initialize(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS response_policy_guard (id INTEGER PRIMARY KEY CHECK(id=1), required INTEGER NOT NULL)"
    )
    columns = {r[1] for r in conn.execute("PRAGMA table_info(response_policy_guard)")}
    for name in ("policy", "sha256"):
        if name not in columns:
            conn.execute(
                "ALTER TABLE response_policy_guard ADD COLUMN " + name + " TEXT"
            )
    prior = conn.execute(
        "SELECT required,policy,sha256 FROM response_policy_guard WHERE id=1"
    ).fetchone()
    problem = None
    try:
        policy = load_policy(path)
    except Refused as exc:
        policy, problem = None, exc
    if policy is None:
        if not prior or not prior[0]:
            if problem:
                raise problem
            return None
        if not prior[1] or hashlib.sha256(prior[1].encode()).hexdigest() != prior[2]:
            raise Refused(
                "activated instruction policy is missing or corrupt and its recorded anchor is unavailable; enforcement stays required"
            )
        try:
            policy = _validate_policy(json.loads(prior[1]))
        except (ValueError, TypeError) as exc:
            raise Refused("recorded instruction policy is invalid") from exc
        # Recover only the last recorded policy, never caller-supplied replacement authority.
        p = Path(path)
        tmp = p.with_name(p.name + ".recover-" + str(os.getpid()) + ".tmp")
        with tmp.open("x") as f:
            f.write(prior[1])
            f.flush()
            os.fsync(f.fileno())
        tmp.chmod(0o600)
        os.replace(tmp, p)
    raw = canonical(policy)
    conn.execute(
        "INSERT OR REPLACE INTO response_policy_guard (id,required,policy,sha256) VALUES (1,1,?,?)",
        (raw, hashlib.sha256(raw.encode()).hexdigest()),
    )
    conn.commit()
    return policy
