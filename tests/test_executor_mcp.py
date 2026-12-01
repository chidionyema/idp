"""The executor door's edge cases, graded offline with no daemon and no shell.

Order (founder, 2026-09-13): "nake syre evry agennt sessionns is wre" -- make sure every agent
session is aware -- and "60 secsos is the nnax". The ceiling itself was re-ruled 2026-10-19:
"100s as default instead of 60" (#6610), so the grades here are the ceiling's own boundary at
its current value and the refusals that keep a command from parking an agent.

Every test injects an `Executor` stub (the plugin's `executor=` parameter). Nothing here spawns a
process, so the suite is fast and cannot itself block -- a test that can hang would be the defect
it grades (LAW 45).
"""

from __future__ import annotations

import importlib.util
import os
import pathlib
import socket
import sys
import tempfile
import threading
import time

import pytest

PLUGIN = (
    pathlib.Path(__file__).resolve().parents[1]
    / "mcp"
    / "plugins"
    / "estate_executor.py"
)


def _load():
    """Load the plugin by file path, the way `workspace.yaml` loads a code location (LAW 45)."""
    spec = importlib.util.spec_from_file_location("estate_executor", PLUGIN)
    module = importlib.util.module_from_spec(spec)
    sys.modules["estate_executor"] = module
    spec.loader.exec_module(module)
    return module


ex = _load()

# The door refuses work below a free-space floor (added 2026-10-23, when this laptop reached 197 MB
# free of 113 GB and every agent kept accepting jobs). This suite is about the door's ceilings, its
# steering and its job records, so it declares a volume with room. The floor has its own suite:
# tests/test_door_refuses_a_full_volume.py.
ex._free_mb = lambda path="/": 500_000
# The assessment clause (idp#8414) admits effects on a fresh anticipatory assessment of the
# session's plan. Which session the door resolves is the host's (an agent's process tree, a
# pointer an earlier test wrote), so with it live this suite graded the host, not the door's
# ceilings: lane-tests 2026-12-01 read "No anticipatory assessment" for every case. The clause has
# its own suite (tests/test_foresight.py, including the door end to end); here it is held open.
ex._foresight_gate = lambda command, session_id="": None


@pytest.fixture()
def executor():
    """The in-process runner, which is what this module has always meant by "a stub".

    `Executor` used to mint jobs in this process. bd7666f80 ("the door runs commands again")
    made the base class the REAL one -- its `submit` opens the daemon's UNIX socket -- and moved
    the in-process mint to `LocalExecutor`. This fixture was never moved with it, so every test
    that expects an accepted job was grading a `ConnectionRefusedError` against a daemon that is
    not running in CI: `execute_command` returned `{"accepted": False}` and ten tests failed on
    `assert False is True` / `KeyError: 'job_id'`.

    `LocalExecutor.submit` mints a `Job` under the same lock and starts nothing, so the module
    docstring's promise above still holds: no subprocess, no shell, no socket.
    """
    return ex.LocalExecutor()


# --- THE CEILING: 100 is the max, and it is not expressible above in any spelling ---


def test_a_plain_command_is_accepted_at_the_ceiling(executor):
    out = ex.execute_command("git status --short", executor=executor)
    assert out["accepted"] is True
    assert out["ceiling_sec"] == ex.CEILING_SEC == 100
    assert out["job_id"]


@pytest.mark.parametrize(
    "command",
    [
        "timeout 101 git push",
        "timeout 110 pytest -q",
        "timeout 150 bin/idp-ci",
        "timeout 2m bin/idp-ci",
        "timeout 150s bin/idp-ci",
        "timeout 1h bin/idp-ci",
        "gtimeout -k 5 150 bin/idp-ci",
        "timeout --kill-after=10 300 bin/idp-ci",
    ],
)
def test_a_ceiling_above_the_cap_is_refused_in_every_spelling(command, executor):
    """The breach the founder watched six times: a number above the cap got through because the
    check read one spelling. Every spelling is now read, including the grace period that hid it."""
    out = ex.execute_command(command, executor=executor)
    assert out["accepted"] is False, f"{command!r} was accepted -- the cap is breached"
    assert "100" in out["error"]
    assert executor.get(out.get("job_id") or "none") is None  # nothing was queued


@pytest.mark.parametrize(
    "command",
    ["timeout 100 bin/idp-ci", "timeout 55 pytest -q", "gtimeout -k 5 100 make"],
)
def test_a_ceiling_at_or_below_the_cap_is_allowed(command, executor):
    """R38: a guard that refuses correct work is an outage. The cap itself is correct work."""
    out = ex.execute_command(command, executor=executor)
    assert out["accepted"] is True


def test_a_requested_ceiling_above_the_cap_is_clamped_not_refused(executor):
    """The caller's parameter is trimmed; the command's own written ceiling is refused. The
    difference is deliberate: a caller asking for less is a preference, a command hard-coding
    150 is a claim about how long it needs."""
    out = ex.execute_command("pytest -q", ceiling_sec=900, executor=executor)
    assert out["accepted"] is True
    assert out["ceiling_sec"] == 100


def test_a_requested_ceiling_of_zero_is_lifted_to_the_floor(executor):
    """A command bounded to zero seconds never runs, which is a guard refusing correct work."""
    out = ex.execute_command("pytest -q", ceiling_sec=0, executor=executor)
    assert out["accepted"] is True
    assert out["ceiling_sec"] == ex.MIN_CEILING_SEC >= 1


# --- THE REFUSALS: what the executor will not do, and why it says so ---


@pytest.mark.parametrize(
    "command", ["sleep 900", "watch kubectl get pods", "gh run watch 12345"]
)
def test_a_command_with_no_return_path_is_refused(command, executor):
    """A detached run of a waiting command is a job nobody is waiting for."""
    out = ex.execute_command(command, executor=executor)
    assert out["accepted"] is False


def test_an_empty_command_is_refused_not_raised(executor):
    """A guard that crashes is worse than the defect it reports (R38)."""
    assert ex.execute_command("", executor=executor)["accepted"] is False
    assert ex.execute_command("   \n  ", executor=executor)["accepted"] is False
    assert ex.execute_command(None, executor=executor)["accepted"] is False  # type: ignore[arg-type]


def test_a_relative_cwd_is_refused(executor):
    """A relative path resolves against the executor's directory, not the caller's -- so the
    command would run somewhere the author never named."""
    out = ex.execute_command("pytest -q", cwd="sub/dir", executor=executor)
    assert out["accepted"] is False
    assert "absolute" in out["error"]


def test_an_absolute_cwd_is_carried_to_the_job(executor):
    # tempfile.gettempdir(), not a hardcoded "/tmp": the point is that an ABSOLUTE path is carried
    # through to the job unchanged, and naming the machine's own temp directory proves that without
    # writing where this machine lives into a test (LAW 46, and the estate's S108 rule).
    where = tempfile.gettempdir()
    out = ex.execute_command("pytest -q", cwd=where, executor=executor)
    assert out["accepted"] is True
    assert executor.get(out["job_id"]).cwd == where


def test_a_non_numeric_ceiling_is_refused_not_raised(executor):
    out = ex.execute_command("pytest -q", ceiling_sec="soon", executor=executor)  # type: ignore[arg-type]
    assert out["accepted"] is False


# --- READ: the door never waits ---


def test_read_job_reports_a_finished_job_and_its_log(executor):
    out = ex.execute_command("pytest -q", executor=executor)
    executor.finish(out["job_id"], exit_code=0, log="3 passed")
    read = ex.read_job(out["job_id"], executor=executor)
    assert read["found"] is True
    assert read["state"] == "finished"
    assert read["exit_code"] == 0
    assert "3 passed" in read["log"]


def test_read_job_on_a_missing_id_is_a_clean_answer(executor):
    read = ex.read_job("exec-does-not-exist", executor=executor)
    assert read["found"] is False
    assert read["error"]


def test_read_job_has_no_wait_path_in_its_signature():
    """The boundary is structural: a door that can wait is the thing this replaces."""
    import inspect

    params = set(inspect.signature(ex.read_job).parameters)
    assert not (params & {"wait", "timeout", "poll", "block"})


# --- THE PROPOSE TWIN (MUM-288: no execute verb without a simulate twin) ---


def test_the_execute_door_has_a_simulate_twin():
    """`bin/idp-simulate-gate` refuses a state-changing MCP tool with no propose twin."""
    assert callable(ex.simulate_command)


def test_the_twin_agrees_with_the_door_both_ways():
    """A proposal that says accepted while execute refuses is a door reporting something the
    world does not do."""
    for command in ["git status", "timeout 150 x", "sleep 900", "timeout 60 make"]:
        proposal = ex.simulate_command(command)
        # LocalExecutor for the same reason as the `executor` fixture above: the base class now
        # reaches the daemon over its socket, so with no daemon every command would "disagree" --
        # grading the daemon's absence rather than the twin's agreement with the door.
        executed = ex.execute_command(command, executor=ex.LocalExecutor())
        assert proposal["would_accept"] == executed["accepted"], (
            f"{command!r} disagrees"
        )


def test_the_twin_runs_nothing(executor):
    before = dict(executor._jobs)
    ex.simulate_command("rm -rf /tmp/definitely-not-real")
    assert executor._jobs == before


# --- THE CEILING PARSER ITSELF, graded on its own ---


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("echo hi", None),
        ("timeout 60 x", 60),
        ("timeout 2m x", 120),
        ("timeout 150s x", 150),
        ("timeout 1h x", 3600),
        ("gtimeout -k 5 150 x", 150),
        ("timeout --kill-after=10 300 x", 300),
        # The unit is attached or absent -- NEVER scavenged from the next word. Measured
        # 2026-09-13, caught by this suite: `gtimeout -k 5 60 make` parsed as 3600 because the
        # pattern read `make`'s `m` as minutes, silently turning a one-minute bound into an hour.
        ("gtimeout -k 5 60 make", 60),
        ("timeout 2m git commit", 120),
        ("timeout 30 python3 manage.py migrate", 30),
        # THE TIGHTEST BOUND WINS. Two nested timeouts: the outer one governs the command, and
        # the inner one applies to a process that is already bounded. `timeout 45 gtimeout 60 make`
        # is therefore a 45-second command. Reading it as 60 would take the LOOSER number, which is
        # the wrong direction: a bound must never be widened by the way it is written.
        ("timeout 45 gtimeout 60 make", 45),
    ],
)
def test_the_parser_reads_every_spelling(command, expected):
    assert ex.explicit_ceiling_sec(command) == expected


def test_a_word_after_the_number_never_becomes_the_unit():
    """The exact defect: a trailing word starting with s/m/h/d must not scale the number."""
    assert ex.explicit_ceiling_sec("timeout 60 make") == 60
    assert ex.explicit_ceiling_sec("timeout 60 sed -i s/x/y/") == 60
    assert ex.explicit_ceiling_sec("timeout 60 head -1 f") == 60
    assert ex.explicit_ceiling_sec("timeout 60 date") == 60


# --- THE FAILURE PRODUCER (via-negativa Primitive D's missing supply, closed 2026-09-15) ---
# `_report_failure` is the only caller that ever XADDs onto `via_negativa:failures`; with no
# caller the RCA worker in bin/rca_worker/worker.py had a queue nothing ever fed.


def _restore_env(name, old):
    if old is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = old


def test_report_failure_never_touches_the_network_on_a_clean_exit(monkeypatch):
    monkeypatch.setattr(
        "redis.from_url",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("should not connect")),
    )
    ex._report_failure("job-ok", "pytest -q", "/tmp", 0, "3 passed")  # noqa: S108 - a cwd label in the report, nothing is written there


def test_report_failure_fails_open_when_redis_is_unreachable():
    """Matches the proxy's own fail-open proof earlier this session: a refused connection must
    not raise out of read_job's call path, and must not stall it."""
    old = os.environ.get("REDIS_URL")
    os.environ["REDIS_URL"] = (
        "redis://127.0.0.1:1"  # refused immediately, no listener there
    )
    try:
        start = time.monotonic()
        ex._report_failure("job-down", "false", "/tmp", 1, "boom")  # noqa: S108 - a cwd label in the report, nothing is written there
        elapsed = time.monotonic() - start
    finally:
        _restore_env("REDIS_URL", old)
    assert elapsed < 2.0


def _resp_command_names(chunk: bytes) -> list[bytes]:
    """The command name of every RESP array in a chunk, in order (upper-cased)."""
    names, i = [], 0
    while i < len(chunk) and chunk[i : i + 1] == b"*":
        end = chunk.index(b"\r\n", i)
        n = int(chunk[i + 1 : end])
        i = end + 2
        for k in range(n):
            end = chunk.index(b"\r\n", i)
            size = int(chunk[i + 1 : end])
            word = chunk[end + 2 : end + 2 + size]
            if k == 0:
                names.append(word.upper())
            i = end + 2 + size + 2
    return names


def test_resp_parser_splits_a_pipelined_handshake():
    chunk = (
        b"*2\r\n$5\r\nHELLO\r\n$1\r\n3\r\n"
        b"*3\r\n$6\r\nCLIENT\r\n$19\r\nMAINT_NOTIFICATIONS\r\n$2\r\nON\r\n"
    )
    assert _resp_command_names(chunk) == [b"HELLO", b"CLIENT"]


def test_report_failure_sends_a_real_xadd_over_the_wire_on_a_real_failure():
    """A raw TCP server stands in for redis: no mock of the client, a real socket accepts a real
    connection and the RESP bytes redis-py sends are inspected on the wire."""
    captured = {}
    ready = threading.Event()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]

    def serve():
        srv.settimeout(2)
        ready.set()
        try:
            conn, _ = srv.accept()
            conn.settimeout(2)
            buf = b""
            # redis-py negotiates (HELLO, then e.g. CLIENT MAINT_NOTIFICATIONS on redis-py 7,
            # maybe SELECT/PING) before the real command, and PIPELINES the handshake: several
            # commands arrive in one chunk. Each gets its own reply, or the client waits for the
            # missing one and this test reads a handshake with no XADD in it (lane-tests,
            # 2026-11-30: "assert b'XADD' in b'*2..HELLO..*5..CLIENT..MAINT_NOTIFICATIONS'").
            for _ in range(12):
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
                names = _resp_command_names(chunk)
                for name in names:
                    if name == b"XADD":
                        conn.sendall(b"$15\r\n1700000000-0\r\n")
                    elif name == b"HELLO":
                        # A real (if minimal) RESP3 HELLO reply, so the handshake succeeds and
                        # redis-py goes on to send the command this test cares about.
                        conn.sendall(
                            b"%7\r\n"
                            b"$6\r\nserver\r\n$5\r\nredis\r\n"
                            b"$7\r\nversion\r\n$5\r\n7.4.0\r\n"
                            b"$5\r\nproto\r\n:3\r\n"
                            b"$2\r\nid\r\n:1\r\n"
                            b"$4\r\nmode\r\n$10\r\nstandalone\r\n"
                            b"$4\r\nrole\r\n$6\r\nmaster\r\n"
                            b"$7\r\nmodules\r\n*0\r\n"
                        )
                    else:
                        conn.sendall(b"+OK\r\n")
                if b"XADD" in names:
                    break
            captured["raw"] = buf
        except OSError:
            pass
        finally:
            srv.close()

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    ready.wait(timeout=2)
    old = os.environ.get("REDIS_URL")
    os.environ["REDIS_URL"] = f"redis://127.0.0.1:{port}"
    try:
        ex._report_failure("job-x", "pytest -q", "/tmp", 1, "AssertionError: boom")  # noqa: S108 - a cwd label in the report, nothing is written there
    finally:
        _restore_env("REDIS_URL", old)
    t.join(timeout=3)
    raw = captured.get("raw", b"")
    assert b"XADD" in raw
    assert b"via_negativa:failures" in raw
    assert b"pytest -q" in raw


def test_read_job_triggers_the_failure_producer_exactly_once(
    executor, tmp_path, monkeypatch
):
    """Proves the docstring's own claim: `_sync_from_disk` only calls `_report_failure` while
    `job.state == "accepted"`, so `finish()` flipping the state makes a second read a no-op."""
    monkeypatch.setenv("ESTATE_RUNS", str(tmp_path))
    calls = []
    monkeypatch.setattr(ex, "_report_failure", lambda *a, **k: calls.append(a))
    out = ex.execute_command("false", executor=executor)
    job_id = out["job_id"]
    (tmp_path / f"{job_id}.exit").write_text("1")
    (tmp_path / f"{job_id}.log").write_text("boom")

    first = ex.read_job(job_id, executor=executor)
    assert first["state"] == "finished"
    assert len(calls) == 1
    assert calls[0][:4] == (job_id, "false", None, 1)

    second = ex.read_job(job_id, executor=executor)
    assert second["state"] == "finished"
    assert len(calls) == 1  # not reported twice


# --- ONE ADMISSION POINT FOR HEAVY WORK (idp#8061) ---


def test_a_heavy_command_is_handed_to_the_slot_and_a_light_one_is_not(
    executor, monkeypatch
):
    tc = ex._thin_client()
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.delenv("ESTATE_THIN_CLIENT", raising=False)
    monkeypatch.delenv("HEAVY_SLOT_ACTIVE", raising=False)
    monkeypatch.setattr(tc.platform, "system", lambda: "Darwin")
    slot = pathlib.Path(tc._repo_root()) / "bin" / "heavy-slot"
    if not slot.is_file():
        pytest.skip("bin/heavy-slot is not in this tree")

    heavy = ex.execute_command("pytest -q tests/test_x.py", executor=executor)
    assert heavy["accepted"] is True
    assert heavy["queued"] is True
    assert "bin/heavy-slot" in executor._jobs[heavy["job_id"]].command

    light = ex.execute_command("git status --short", executor=executor)
    assert light["accepted"] is True
    assert light["queued"] is False
    assert executor._jobs[light["job_id"]].command == "git status --short"
