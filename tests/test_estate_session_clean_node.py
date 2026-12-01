"""idp#7771: a clean node with no ~/.estate joins through bin/estate-session and can resolve
law 1's push door. Measured before this door (2026-11-30, 064bf0a): `estate-execute --list`
printed no intents and `estate-execute lane-submit` answered "unknown harness or intent"."""

import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SESSION = ROOT / "bin" / "estate-session"


def _env(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "ESTATE_PREFIX": str(tmp_path / "prefix"),
        "ESTATE_MAIN_REF": "HEAD",
        "GH_CONFIG_DIR": str(tmp_path / "gh"),  # no GitHub access, by construction
        "ESTATE_AGENT": "test-agent",
        "QUAD_HOME": str(tmp_path / "quad"),
    }
    return home, env


def _run(args, env, cwd=ROOT):
    return subprocess.run(
        args, env=env, cwd=cwd, capture_output=True, text=True, timeout=90
    )


def test_clean_node_is_refused_before_join(tmp_path):
    _, env = _env(tmp_path)
    r = _run([str(SESSION), "--check"], env)
    assert r.returncode == 1, r.stdout + r.stderr
    assert "FAIL   estate-session  R2" in r.stderr


def test_join_makes_lane_submit_resolve_as_merged(tmp_path):
    home, env = _env(tmp_path)
    r = _run([str(SESSION)], env)
    out = r.stdout + r.stderr
    assert "ok     estate-session  R2" in out and "lane-submit resolves" in out, out
    assert "ok     estate-session  R3" in out, out
    # identity is absent on purpose: the door says BLIND and exits 2, never 0
    assert "BLIND  estate-session  R4" in out and r.returncode == 2, out
    head = _run(["git", "rev-parse", "HEAD"], env).stdout.strip()
    cur = (tmp_path / "prefix" / "releases" / "current").resolve()
    assert cur.name == head
    lst = _run(
        [str(home / ".estate" / "bin" / "estate-execute"), "--list"], env, cwd=tmp_path
    )
    assert "lane-submit" in lst.stdout + lst.stderr, (
        lst.stdout + lst.stderr
    )  # --list logs to stderr
    assert "UNCONVERGED" not in lst.stderr and "REFUSED" not in lst.stderr, lst.stderr


def test_join_is_idempotent_and_moves_a_hand_copy_aside(tmp_path):
    home, env = _env(tmp_path)
    hand = home / ".estate" / "intents"
    hand.mkdir(parents=True)
    (hand / "stale.yaml").write_text("name: stale\n")
    _run([str(SESSION)], env)
    r = _run([str(SESSION)], env)
    assert "ok     estate-session  R2" in r.stdout, r.stdout + r.stderr
    assert (home / ".estate" / "intents").is_symlink()
    aside = list((home / ".estate").glob("intents.pre-converge-*"))
    assert len(aside) == 1 and (aside[0] / "stale.yaml").exists()


def test_fleet_topology_is_created_not_crashed_on(tmp_path):
    home, env = _env(tmp_path)
    r = _run(["python3", str(ROOT / "bin" / "estate-fleet-board")], env, cwd=tmp_path)
    assert "FileNotFoundError" not in r.stderr, r.stderr
    assert (home / ".estate" / "topology" / "fleet.json").exists()


def test_fresh_bootstrap_lands_guards_where_its_own_check_looks(tmp_path):
    """The guards repo carries hook-run.py at its root; a fresh bootstrap must pass --check."""
    home, env = _env(tmp_path)
    src = tmp_path / "guards-src"
    src.mkdir()
    (src / "hook-run.py").write_text("print('fence')\n")
    for cmd in (
        ["git", "init", "-q", "-b", "main"],
        ["git", "add", "-A"],
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "guards"],
    ):
        subprocess.run(cmd, cwd=src, check=True, capture_output=True)
    env["ESTATE_GUARDS_REPO"] = str(src)
    boot = ROOT / "bin" / "idp-session-bootstrap"
    assert _run(["bash", str(boot), "--check"], env, cwd=tmp_path).returncode == 1
    r = _run(["bash", str(boot)], env, cwd=tmp_path)
    assert r.returncode == 0, r.stdout + r.stderr
    assert (home / ".estate" / "scripts" / "hook-run.py").exists()
    assert _run(["bash", str(boot), "--check"], env, cwd=tmp_path).returncode == 0


def test_join_records_the_session_on_any_node(tmp_path):
    """idp#7771 R6: a join on a clean node is a row in the board's sessions table."""
    import sqlite3

    home, env = _env(tmp_path)
    env["ESTATE_AGENT"] = "test-agent"
    r = _run([str(SESSION)], env)
    assert "ok     estate-session  R6" in r.stdout, r.stdout + r.stderr
    con = sqlite3.connect(home / ".estate" / "estate.db")
    rows = con.execute(
        "SELECT id FROM sessions WHERE id LIKE 'test-agent@%'"
    ).fetchall()
    assert len(rows) == 1, rows


def test_an_in_date_quad_identity_for_this_agent_is_r4(tmp_path):
    """idp#7771: the identity that counts is the estate-issued one every commit is signed with."""
    import json as _json

    _home, env = _env(tmp_path)
    quad = tmp_path / "quad"
    quad.mkdir()
    (quad / "s1.key").write_text("00" * 32 + "\n")
    cert = {
        "cert": {"agent": "test-agent", "expires_at": "2099-01-01T00:00:00Z"},
        "sig": "x",
    }
    (quad / "s1.cert.json").write_text(_json.dumps(cert))
    (quad / "current").write_text("s1\n")
    r = _run([str(SESSION), "--check"], env)
    assert "ok     estate-session  R4  QUAD identity for test-agent" in r.stdout, (
        r.stdout + r.stderr
    )
    cert["cert"]["agent"] = "someone-else"
    (quad / "s1.cert.json").write_text(_json.dumps(cert))
    r = _run([str(SESSION), "--check"], env)
    assert "FAIL   estate-session  R4" in r.stderr, (
        "another agent's identity is not this agent's"
    )


def test_no_agent_name_is_a_fail_not_a_shared_identity(tmp_path):
    _home, env = _env(tmp_path)
    env.pop("ESTATE_AGENT")
    r = _run([str(SESSION), "--check"], env)
    assert "FAIL   estate-session  R4  ESTATE_AGENT is not set" in r.stderr
