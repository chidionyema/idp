"""Falsifiers for bin/estate-context-loss -- the part that runs with NO agent.

Every test drives the real binary as a subprocess against a throwaway store, a
stub monitor and a stub notifier, so the ALARM path is exercised, not only the
happy one. The known-bad shapes pinned here are the defects this door shipped
with on 2026-11-28:

  * a first run that alarmed about a loss that did not exist (exit 1, "new=0");
  * a count-based delta: three files lost while three others were recovered
    leaves the count unchanged, so a real new loss produced no alarm at all
    (AGENTS.md 9.P12 -- deduplicate on identity, never on a count);
  * a missing store reported as health (exit 0 "SKIPPED"), which is the
    fail-open class of 9.R1: the job says fine while judging nothing;
  * --dry-run still writing latest.json, though it promises to write nothing.

Each test must FAIL on the old script and PASS on the fixed one.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

DRIVER = Path(__file__).resolve().parents[2] / "bin" / "estate-context-loss"

# Synthetic session paths for the stub store. Nothing is created at these paths and the driver
# only ever compares them as strings, so a real temp directory buys nothing -- and a literal
# /tmp in a test is the S108 shape the estate's Python standard refuses (measured 2026-11-28:
# the pre-push python-strict rung listed 9 of them here).
WORK = "/work/agent"

STUB_MONITOR = """
import hashlib, json, os


def _report():
    with open(os.environ["STUB_REPORT"]) as fh:
        return json.load(fh)


def run(db, grace, days):
    return _report()


def recover(db, days, quarantine, execute=False):
    return {"counts": {"recovered": 0}, "files": []}


def recover_partial(db, days, quarantine, execute=False):
    return {"counts": {"extracted": 0}, "files": []}


def connect(db):
    import sqlite3
    return sqlite3.connect(db)


def load_session_dirs(con):
    return {}


def _tool_ops(con, since_ms):
    return []


def resolve_path(raw, session_dir):
    return raw


def sha256_text(text):
    return hashlib.sha256(text.encode()).hexdigest()
"""

STUB_NOTIFY = """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
text = args[args.index("--text") + 1] if "--text" in args else ""
key = args[args.index("--key") + 1] if "--key" in args else ""
with open(os.environ["STUB_NOTIFY_LOG"], "a") as fh:
    fh.write(json.dumps({"text": text, "key": key}) + "\\n")
sys.exit(0)
"""


def _report(paths, violations=None, verdict="MISSING-RECOVERABLE"):
    return {
        "db": "stub",
        "violations": violations or [],
        "work_map": {
            "verdicts": {verdict: len(paths)},
            "files": [{"path": p, "verdict": verdict} for p in paths],
        },
        "persistence": {
            "sessions_in_window": 1,
            "zero_message_sessions": [],
            "persistence_stalled": False,
        },
    }


class Run:
    def __init__(self, proc, notified, state, state_file, state_before):
        self.proc = proc
        self.notified = notified  # one dict per delivery call
        self.state = state
        self.state_file = state_file
        self.state_before = state_before

    @property
    def out(self) -> str:
        return self.proc.stdout + self.proc.stderr

    @property
    def rc(self) -> int:
        return self.proc.returncode

    @property
    def keys(self) -> list[str]:
        return [d["key"] for d in self.notified]

    @property
    def texts(self) -> list[str]:
        return [d["text"] for d in self.notified]


def drive(tmp_path, rep, *, args=(), seed_paths=None, digest_age_s=None, store=True):
    state_dir = tmp_path / "state"
    state_dir.mkdir(exist_ok=True)
    store_file = tmp_path / "store.db"
    if store:
        store_file.touch()
    monitor = tmp_path / "stub_monitor.py"
    monitor.write_text(STUB_MONITOR)
    notifier = tmp_path / "stub_notify.sh"
    notifier.write_text(STUB_NOTIFY)
    notifier.chmod(0o755)
    report_file = tmp_path / "report.json"
    report_file.write_text(json.dumps(rep))
    log = tmp_path / "notify.log"

    state_file = state_dir / "automation-state.json"
    if seed_paths is not None or digest_age_s is not None:
        state_file.write_text(
            json.dumps(
                {
                    "at": "seed",
                    "missing_now": len(seed_paths or []),
                    "missing_now_paths": list(seed_paths or []),
                    "quarantined_files": 0,
                    "partial_evidence_files": 0,
                    "last_digest_at": int(time.time()) - (digest_age_s or 0),
                    "total_recovered": 0,
                    "total_partial_extracted": 0,
                }
            )
        )

    env = dict(os.environ)
    env.update(
        {
            "ESTATE_CONTEXT_STATE": str(state_dir),
            "ESTATE_CONTEXT_MONITOR": str(monitor),
            "ESTATE_NOTIFY": str(notifier),
            "STUB_REPORT": str(report_file),
            "STUB_NOTIFY_LOG": str(log),
        }
    )
    state_before = state_file.read_bytes() if state_file.exists() else b""
    proc = subprocess.run(
        [sys.executable, str(DRIVER), "--db", str(store_file), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    notified = (
        [json.loads(line) for line in log.read_text().splitlines() if line.strip()]
        if log.exists()
        else []
    )
    state = json.loads(state_file.read_text()) if state_file.exists() else {}
    return Run(proc, notified, state, state_file, state_before)


def test_a_clean_store_never_alarms_about_a_loss_that_is_not_there(tmp_path):
    """The first run on a clean store must say nothing is lost. The old script
    exited 1 with 'CONTEXT-LOSS-NEW ... new=0' -- an alarm for a loss that does
    not exist, which is how a founder learns to ignore the alarm."""
    r = drive(tmp_path, _report([]))
    assert r.rc == 0, r.out
    assert "CONTEXT-LOSS-NEW" not in r.out
    assert "CONTEXT-DIGEST" in r.out
    assert len(r.notified) == 1
    assert "digest" in r.keys[0]


def test_one_loss_replacing_another_still_alarms(tmp_path):
    """Three files lost while three others are recovered leaves the COUNT
    unchanged. A count-based delta says 'no news'; the identity delta says
    'three new losses'. This is the alarm the founder never received."""
    r = drive(
        tmp_path,
        _report([f"{WORK}/new-a", f"{WORK}/new-b", f"{WORK}/new-c"]),
        seed_paths=[f"{WORK}/old-1", f"{WORK}/old-2", f"{WORK}/old-3"],
        digest_age_s=60,
    )
    assert r.rc == 1, r.out
    assert "CONTEXT-LOSS-NEW" in r.out
    assert "new=3" in r.texts[0]
    assert len(r.notified) == 1
    assert "context-loss-" in r.keys[0] and "digest" not in r.keys[0]


def test_an_unchanged_loss_set_is_not_repeated(tmp_path):
    """The same losses, already reported, must not page again every 15 minutes."""
    same = [f"{WORK}/lost-x", f"{WORK}/lost-y"]
    r = drive(tmp_path, _report(same), seed_paths=same, digest_age_s=60)
    assert r.rc == 0, r.out
    assert "CONTEXT-OK" in r.out
    assert r.notified == []


def test_dry_run_writes_nothing_and_notifies_nobody(tmp_path):
    r = drive(
        tmp_path,
        _report([f"{WORK}/lost-z"]),
        args=("--dry-run",),
        seed_paths=[],
        digest_age_s=0,
    )
    assert r.rc == 1, r.out  # it still SAYS the loss is there
    assert "CONTEXT-LOSS-NEW" in r.out
    assert r.notified == []  # ... but tells nobody and records nothing
    assert r.state_file.read_bytes() == r.state_before
    assert not (tmp_path / "state" / "latest.json").exists()


def test_a_missing_store_is_blind_not_healthy(tmp_path):
    """No store means the monitor judged nothing. Exit 3 names the blindness;
    exit 0 would be the fail-open class the estate refuses."""
    r = drive(tmp_path, _report([]), store=False)
    assert r.rc == 3, r.out
    assert "BLIND" in r.out
    assert r.notified == []


def test_an_invariant_violation_exits_1_and_alarms_by_identity(tmp_path):
    rep = _report([], violations=[{"invariant": "I1", "detail": "zed"}])
    r = drive(tmp_path, rep, seed_paths=[], digest_age_s=60)
    assert r.rc == 1, r.out
    assert "CONTEXT-LOSS-DETECTED" in r.out
    assert len(r.notified) == 1
    assert "violation" in r.keys[0]


def test_the_digest_fires_once_a_day_not_every_fifteen_minutes(tmp_path):
    """The founder asked to SEE this intelligence; the cost is one message a
    day, so a clean run inside the interval is silent."""
    r = drive(tmp_path, _report([]), seed_paths=[], digest_age_s=3600)
    assert r.rc == 0, r.out
    assert "CONTEXT-OK" in r.out
    assert r.notified == []
