"""Falsifier: a mutating tool call that holds no thinking-pack lease is refused (idp#8886).

Measured 2026-11-30: ~/.estate/hooks/mitp-gate had been hand-edited on 2026-11-29 to release every
call without BEAST_DECISION_ID ("fleet release"); 0 calls passed the packs on 11-30, 2062 bypassed
them. Run against that gate (the first commit of this lane), test_mutating_call_without_a_lease
_is_refused fails with exit 0. The gate runs under an isolated HOME, so it reads and writes only
the temp tree.
"""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GATE = ROOT / "platform" / "estate" / "bin" / "mitp-gate"
DISPATCH = ROOT / "platform" / "estate" / "bin" / "beast-dispatch"
SID = "0f1e2d3c-test-session"


def _home(tmp_path: Path) -> Path:
    home = tmp_path / "home"
    (home / ".estate" / "bin").mkdir(parents=True)
    shutil.copy(DISPATCH, home / ".estate" / "bin" / "beast-dispatch")
    return home


def _gate(home: Path, payload: dict):
    env = {k: v for k, v in os.environ.items() if k != "BEAST_DECISION_ID"}
    env["HOME"] = str(home)
    return subprocess.run(  # noqa: S603 - fixed argv
        [sys.executable, str(GATE)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )


def _decisions(home: Path) -> list:
    log = home / ".estate" / "state" / "mitp-gate.jsonl"
    return [json.loads(x) for x in log.read_text().splitlines()] if log.exists() else []


def _edit():
    return {
        "session_id": SID,
        "tool_name": "Edit",
        "tool_input": {
            "file_path": "platform/estate/x.py",
            "old_string": "a",
            "new_string": "b",
        },
    }


def test_mutating_call_without_a_lease_is_refused(tmp_path):
    home = _home(tmp_path)
    r = _gate(home, _edit())
    assert r.returncode == 2, (r.returncode, r.stderr)
    assert "ERR_NO_LEASE" in r.stderr
    assert f"--session {SID}" in r.stderr  # the refusal says how to mint
    assert _decisions(home)[-1]["error"] == "ERR_NO_LEASE"


def test_a_mutating_shell_without_a_lease_is_refused(tmp_path):
    home = _home(tmp_path)
    payload = {
        "session_id": SID,
        "tool_name": "Bash",
        "tool_input": {"command": "rm -f x"},
    }
    assert _gate(home, payload).returncode == 2


def test_read_only_calls_without_a_lease_pass(tmp_path):
    home = _home(tmp_path)
    for payload in (
        {
            "session_id": SID,
            "tool_name": "Read",
            "tool_input": {"file_path": "/etc/hosts"},
        },
        {"session_id": SID, "tool_name": "Bash", "tool_input": {"command": "ls -la"}},
        {
            "session_id": SID,
            "tool_name": "mcp__estate-memory__declare_plan",
            "tool_input": {},
        },
    ):
        r = _gate(home, payload)
        assert r.returncode == 0, (payload, r.stderr)
    assert {d.get("action") for d in _decisions(home)} == {"ALLOW_READ_NO_LEASE"}


def test_minting_the_lease_is_the_one_mutating_call_admitted(tmp_path):
    home = _home(tmp_path)
    mint = (
        f"~/.estate/bin/beast-dispatch pre-dispatch --session {SID} --scope a.py "
        "--goal 'fix x' --subgoals 'a;b' --prod-path /x --eta-minutes 10 --dependencies none"
    )
    ok = {"session_id": SID, "tool_name": "Bash", "tool_input": {"command": mint}}
    assert _gate(home, ok).returncode == 0
    assert _decisions(home)[-1]["action"] == "ALLOW_LEASE_MINT"
    chained = {
        "session_id": SID,
        "tool_name": "Bash",
        "tool_input": {"command": mint + "; rm x"},
    }
    assert _gate(home, chained).returncode == 2


def test_a_session_bound_lease_is_resolved_and_verified(tmp_path):
    home = _home(tmp_path)
    bind = (
        "import importlib.machinery as m, importlib.util as u, sys\n"
        "l = m.SourceFileLoader('bd', sys.argv[1])\n"
        "mod = u.module_from_spec(u.spec_from_loader('bd', l)); l.exec_module(mod)\n"
        "print(mod.bind_session_lease(sys.argv[2], 'DEC-20261130T000000Z-000000000000'))\n"
    )
    env = dict(os.environ, HOME=str(home))
    out = subprocess.run(  # noqa: S603 - fixed argv
        [sys.executable, "-c", bind, str(DISPATCH), SID],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=True,
    ).stdout.strip()
    assert out.endswith(f"by-session/{SID}")
    r = _gate(home, _edit())
    # bound to a decision that has no lease file: refused by lease verification, not ERR_NO_LEASE
    assert r.returncode == 2
    assert "ERR_NO_LEASE" not in r.stderr
    assert (
        _decisions(home)[-1].get("decision_id") == "DEC-20261130T000000Z-000000000000"
    )


def test_a_malformed_session_id_never_reaches_the_filesystem(tmp_path):
    home = _home(tmp_path)
    payload = dict(_edit(), session_id="../../etc/passwd")
    r = _gate(home, payload)
    assert r.returncode == 2 and "ERR_NO_LEASE" in r.stderr
    assert not (home / ".estate" / "leases" / "by-session").exists()
