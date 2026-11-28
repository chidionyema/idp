"""context-monitor falsifiers: each invariant must fail on known-bad input.

The monitor exists because context went missing between sessions with nothing
saying so (founder, 2026-11-23). A monitor that cannot fail is not a monitor
(AGENTS.md 9.P1), so every test here feeds the real script a fixture store that
contains the exact condition the invariant guards against, and asserts the
verdict -- including the known-good cases that must NOT raise.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sqlite3
import time
from pathlib import Path

SCRIPT = (
    Path(__file__).resolve().parents[2] / "platform/estate/libexec/context-monitor.py"
)
spec = importlib.util.spec_from_file_location("context_monitor", SCRIPT)
cm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cm)

NOW = time.time()


def fixture_db(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(path)
    con.executescript(cm.SCHEMA_SQL)
    return con


def add_session(con, sid, title, updated_age_s, messages=0, directory="/work/agent"):
    con.execute(
        "INSERT INTO session_v2 (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)",
        (
            sid,
            title,
            directory,
            int((NOW - updated_age_s - 60) * 1000),
            int((NOW - updated_age_s) * 1000),
        ),
    )
    for i in range(messages):
        add_message(
            con, f"{sid}_m{i}", sid, updated_age_s - 1, {"kind": "text", "text": "x"}
        )


def add_message(con, mid, sid, age_s, payload, seq=None):
    con.execute(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) "
        "VALUES (?,?,?,?,?,?,?)",
        (
            mid,
            sid,
            payload.get("type", "assistant"),
            seq if seq is not None else int(-NOW * 1000),
            int((NOW - age_s) * 1000),
            int((NOW - age_s) * 1000),
            json.dumps(payload),
        ),
    )


def tool_message(mid, sid, age_s, name, path, status="completed", **extra):
    part = {
        "type": "tool",
        "name": name,
        "state": {"status": status, "input": {"path": path, **extra}},
    }
    return {
        "type": "assistant",
        "time": {"created": int((NOW - age_s) * 1000)},
        "content": [part],
    }


def test_zero_message_session_past_grace_is_a_violation(tmp_path):
    """I1 known-bad: session updated an hour ago, no persisted messages."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_bad", "Gortex work", updated_age_s=3600, messages=0)
    con.commit()
    state = cm.persistence_state(con, window_s=7200, now=NOW)
    assert [v["id"] for v in state["zero_message_sessions"]] == ["ses_bad"]
    assert state["zero_message_sessions"][0]["invariant"] == "I1_PERSISTENCE"


def test_fresh_session_without_messages_is_not_yet_a_violation(tmp_path):
    """I1 grace: a session updated a minute ago may not have flushed yet."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_new", "just opened", updated_age_s=60, messages=0)
    con.commit()
    state = cm.persistence_state(con, window_s=7200, now=NOW)
    assert state["zero_message_sessions"] == []


def test_healthy_session_is_not_flagged(tmp_path):
    """I1 known-good: session with persisted messages passes clean."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_ok", "fine", updated_age_s=600, messages=3)
    con.commit()
    state = cm.persistence_state(con, window_s=7200, now=NOW)
    assert state["zero_message_sessions"] == []
    assert state["sessions_with_messages"] == 1


def test_messages_lagging_behind_sessions_is_a_stall(tmp_path):
    """I2 known-bad: sessions kept updating 1m ago, last message is 3h old."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_live", "live", updated_age_s=60, messages=0)
    add_session(con, "ses_old", "old", updated_age_s=3 * 3600, messages=2)
    con.commit()
    state = cm.persistence_state(con, window_s=6 * 3600, now=NOW)
    assert state["persistence_stalled"]["invariant"] == "I2_FRESHNESS"
    assert state["last_message_lag_s"] > cm.FRESHNESS_SLACK_S


def test_fresh_store_is_not_stalled(tmp_path):
    """I2 known-good: message written after the last session update."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_ok", "fine", updated_age_s=600, messages=1)
    add_message(con, "late", "ses_ok", 300, {"kind": "text", "text": "x"})
    con.commit()
    state = cm.persistence_state(con, window_s=7200, now=NOW)
    assert state["persistence_stalled"] is None


def test_work_map_verdicts_and_recovery(tmp_path):
    """I3: the four disk truths, including byte-for-byte recovery from the
    producer's own recorded write (3a: the producer's oracle is the judge)."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_w", "writer", updated_age_s=600, directory=str(tmp_path))

    identical = tmp_path / "identical.txt"
    identical.write_text("final content\n")
    gone = str(tmp_path / "gone.txt")

    con.execute("DELETE FROM session_message")
    add_message(
        con,
        "m1",
        "ses_w",
        500,
        tool_message(
            "t1", "ses_w", 500, "write", str(identical), content="final content\n"
        ),
    )
    add_message(
        con,
        "m2",
        "ses_w",
        400,
        tool_message("t2", "ses_w", 400, "write", gone, content="recoverable body\n"),
    )
    add_message(
        con,
        "m3",
        "ses_w",
        300,
        tool_message("t3", "ses_w", 300, "edit", gone, oldString="a", newString="b"),
    )
    add_message(
        con,
        "m4",
        "ses_w",
        200,
        tool_message(
            "t4",
            "ses_w",
            200,
            "write",
            str(tmp_path / "differ.txt"),
            content="original\n",
        ),
    )
    add_message(
        con,
        "m5",
        "ses_w",
        100,
        tool_message(
            "t5",
            "ses_w",
            100,
            "edit",
            str(tmp_path / "unverified.txt"),
            oldString="a",
            newString="b",
        ),
    )
    (tmp_path / "differ.txt").write_text("changed later\n")
    (tmp_path / "unverified.txt").write_text("whatever\n")
    con.commit()

    wm = cm.work_map(con, since_days=1)
    v = {f["path"]: f["verdict"] for f in wm["files"]}
    assert v[str(identical)] == "PRESENT-IDENTICAL"
    assert v[str(tmp_path / "differ.txt")] == "PRESENT-DIFFERS"
    assert v[str(tmp_path / "unverified.txt")] == "PRESENT-UNVERIFIED"
    assert (
        v[gone] == "MISSING-PARTIAL"
    )  # edits followed the surviving write: holes named, not guessed

    entry = next(f for f in wm["files"] if f["path"] == gone)
    assert (
        entry["recorded_write_sha256"]
        == hashlib.sha256(b"recoverable body\n").hexdigest()
    )


def test_missing_file_with_only_a_write_is_recoverable(tmp_path):
    """I3 recovery: gone file, full write content in the record, no edits after."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_r", "recovery", updated_age_s=600, directory=str(tmp_path))
    gone = str(tmp_path / "vanished.txt")
    add_message(
        con,
        "m1",
        "ses_r",
        500,
        tool_message("t1", "ses_r", 500, "write", gone, content="byte truth\n"),
    )
    con.commit()
    wm = cm.work_map(con, since_days=1)
    entry = next(f for f in wm["files"] if f["path"] == gone)
    assert entry["verdict"] == "MISSING-RECOVERABLE"
    assert entry["recorded_write_sha256"] == hashlib.sha256(b"byte truth\n").hexdigest()
    assert "disk_sha256" not in entry


def test_errored_tool_calls_are_not_work(tmp_path):
    """A refused write never reached the disk, so it must not enter the map."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_e", "errors", updated_age_s=600, directory=str(tmp_path))
    add_message(
        con,
        "m1",
        "ses_e",
        500,
        tool_message(
            "t1",
            "ses_e",
            500,
            "write",
            str(tmp_path / "nope.txt"),
            status="error",
            content="x",
        ),
    )
    con.commit()
    wm = cm.work_map(con, since_days=1)
    assert wm["files"] == []


def test_main_exit_codes(tmp_path, capsys):
    """The monitor's own gate: exit 1 naming the invariant on known-bad, 0 on
    known-good. This is the falsifier of last resort (AGENTS.md 9.P1)."""
    bad = tmp_path / "bad.db"
    con = fixture_db(bad)
    add_session(con, "ses_bad", "lost context", updated_age_s=3600, messages=0)
    con.commit()
    con.close()
    rc_bad = cm.main(
        ["--db", str(bad), "--report", str(tmp_path / "bad.json"), "--window-s", "7200"]
    )
    assert rc_bad == 1
    out = capsys.readouterr().out
    assert "CONTEXT-LOSS-DETECTED" in out and "I1_PERSISTENCE" in out

    good = tmp_path / "good.db"
    con = fixture_db(good)
    add_session(con, "ses_good", "healthy", updated_age_s=600, messages=2)
    con.commit()
    con.close()
    rc_good = cm.main(
        [
            "--db",
            str(good),
            "--report",
            str(tmp_path / "good.json"),
            "--window-s",
            "7200",
        ]
    )
    assert rc_good == 0
    assert "CONTEXT-OK" in capsys.readouterr().out


# --- defects measured 2026-11-28 (the recovered suite had no falsifier for
# --- any of them, which is why they survived) ---------------------------


def test_relative_path_resolves_against_the_session_directory(tmp_path):
    """F1: a relative recorded path means the session's own directory.

    Known-bad case: work_map() resolved relative paths against session_v2
    .directory while recover() used the RAW path, so the two disagreed about
    the same chain and a recovery could quarantine a file that was still on
    disk. Both must now resolve identically.
    """
    session_dir = tmp_path / "sess"
    session_dir.mkdir()
    con = fixture_db(tmp_path / "d.db")
    add_session(
        con, "ses_rel", "relative", updated_age_s=600, directory=str(session_dir)
    )
    con.execute("DELETE FROM session_message")
    add_message(
        con,
        "m1",
        "ses_rel",
        500,
        tool_message(
            "t1", "ses_rel", 500, "write", "sub/dir/file.txt", content="rel\n"
        ),
    )
    con.commit()

    wm = cm.work_map(con, since_days=1)
    expected = str(session_dir / "sub/dir/file.txt")
    assert [f["path"] for f in wm["files"]] == [expected]
    assert wm["files"][0]["verdict"] == "MISSING-RECOVERABLE"

    # the same chain, seen by recover(): it must ALSO be missing at that path
    rec = cm.recover(
        str(tmp_path / "d.db"), since_days=1, quarantine=str(tmp_path / "q")
    )
    assert rec["counts"]["original_still_present"] == 0
    assert [r["original_path"] for r in rec["files"]] == [expected]


def test_recover_never_quarantines_a_file_that_is_still_on_disk(tmp_path):
    """F1 known-bad: the file exists, so recovery must leave it alone."""
    session_dir = tmp_path / "sess"
    session_dir.mkdir()
    present = session_dir / "alive.txt"
    present.write_text("still here\n")
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_live", "live", updated_age_s=600, directory=str(session_dir))
    add_message(
        con,
        "m1",
        "ses_live",
        500,
        tool_message(
            "t1", "ses_live", 500, "write", "alive.txt", content="still here\n"
        ),
    )
    con.commit()
    rec = cm.recover(
        str(tmp_path / "d.db"), since_days=1, quarantine=str(tmp_path / "q")
    )
    assert rec["counts"]["original_still_present"] == 1
    assert rec["counts"]["recovered"] == 0
    assert not (tmp_path / "q").exists()


def test_tilde_recorded_path_is_expanded(tmp_path):
    """F1 known-bad: a recorded '~/...' path was never expanded, so it landed
    in the quarantine under a literal '~' directory."""
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_t", "tilde", updated_age_s=600, directory=str(tmp_path))
    add_message(
        con,
        "m1",
        "ses_t",
        500,
        tool_message(
            "t1", "ses_t", 500, "write", "~/definitely/not/here.txt", content="t\n"
        ),
    )
    con.commit()
    wm = cm.work_map(con, since_days=1)
    path = wm["files"][0]["path"]
    assert "~" not in path.split("/")[1:]
    assert path.startswith(os.path.expanduser("~"))


def test_manifest_is_cumulative_across_runs(tmp_path):
    """F2: the manifest must not lose the evidence of an earlier run.

    Known-bad case (measured 2026-11-28): recover() appended a manifest row
    only for files it wrote in THAT run, so the second, idempotent run rewrote
    manifest.json with zero rows -- erasing the record that 55 files had been
    recovered. The manifest is the evidence; it must be cumulative.
    """
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_m", "manifest", updated_age_s=600, directory=str(tmp_path))
    add_message(
        con,
        "m1",
        "ses_m",
        500,
        tool_message(
            "t1",
            "ses_m",
            500,
            "write",
            str(tmp_path / "gone.txt"),
            content="byte truth\n",
        ),
    )
    con.commit()
    q = tmp_path / "q"

    first = cm.recover(
        str(tmp_path / "d.db"), since_days=1, quarantine=str(q), execute=True
    )
    assert first["counts"]["recovered"] == 1
    m1 = json.loads((q / "manifest.json").read_text())
    assert len(m1["files"]) == 1

    second = cm.recover(
        str(tmp_path / "d.db"), since_days=1, quarantine=str(q), execute=True
    )
    assert second["counts"]["recovered"] == 0
    assert second["counts"]["skipped_existing_target"] == 1
    m2 = json.loads((q / "manifest.json").read_text())
    assert len(m2["files"]) == 1, "the second run erased the first run's evidence"
    assert m2["files"][0]["status"] == "already_quarantined"
    assert m2["files"][0]["sha256"] == m1["files"][0]["sha256"]


def test_partial_edit_deltas_are_extracted_not_guessed(tmp_path):
    """F3: the last lost work is the edit-only chain.

    The base file is gone, so the final bytes are NOT reconstructable -- and
    must never be presented as if they were. What survives is the producer's
    own old/new delta, which is recovered to quarantine as labelled evidence.
    """
    con = fixture_db(tmp_path / "d.db")
    add_session(con, "ses_p", "partial", updated_age_s=600, directory=str(tmp_path))
    add_message(
        con,
        "m1",
        "ses_p",
        500,
        tool_message(
            "t1",
            "ses_p",
            500,
            "edit",
            str(tmp_path / "only-edited.txt"),
            oldString="before",
            newString="after",
        ),
    )
    con.commit()

    rec = cm.recover_partial(
        str(tmp_path / "d.db"),
        since_days=1,
        quarantine=str(tmp_path / "q"),
        execute=True,
    )
    assert rec["counts"]["extracted"] == 1
    assert rec["files"][0]["verdict"] == "MISSING-PARTIAL"
    payload = json.loads(Path(rec["files"][0]["quarantine_path"]).read_text())
    assert payload["edits"][0]["old"] == "before"
    assert payload["edits"][0]["new"] == "after"
    assert "NOT reconstructable" in payload["note"]

    # idempotent
    again = cm.recover_partial(
        str(tmp_path / "d.db"),
        since_days=1,
        quarantine=str(tmp_path / "q"),
        execute=True,
    )
    assert again["counts"]["extracted"] == 0
    assert again["counts"]["skipped_existing_target"] == 1


def test_a_write_backed_chain_is_not_reported_as_partial_only(tmp_path):
    """F3 known-good: a chain whose base survived is recovered byte-for-byte,
    and the partial extractor must leave it alone."""
    con = fixture_db(tmp_path / "d.db")
    add_session(
        con, "ses_wb", "write-backed", updated_age_s=600, directory=str(tmp_path)
    )
    add_message(
        con,
        "m1",
        "ses_wb",
        500,
        tool_message(
            "t1", "ses_wb", 500, "write", str(tmp_path / "based.txt"), content="base\n"
        ),
    )
    add_message(
        con,
        "m2",
        "ses_wb",
        400,
        tool_message(
            "t2",
            "ses_wb",
            400,
            "edit",
            str(tmp_path / "based.txt"),
            oldString="base",
            newString="based2",
        ),
    )
    con.commit()
    rec = cm.recover_partial(
        str(tmp_path / "d.db"), since_days=1, quarantine=str(tmp_path / "q")
    )
    assert rec["counts"]["covered_by_a_write"] == 1
    assert rec["counts"]["extracted"] == 0
