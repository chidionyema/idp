"""Foresight and Negative Foresight: the anticipatory assessment clause (idp#8414, #8835).

The shared contract (extensions/pi-plan-lock/foresight-cases.json) is replayed here and by
extensions/pi-plan-lock/foresight.test.ts, so the Python surfaces (plan hook, executor door, MCP
bridge) and the pi extension cannot drift apart: the cross-harness inheritance the requirement
names. The extra tests below grade what the cases cannot express (evaluation arithmetic,
transcript extraction, the receipt binding).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "platform" / "estate" / "memory"))
import foresight  # noqa: E402

CASES = json.loads(
    (ROOT / "extensions" / "pi-plan-lock" / "foresight-cases.json").read_text()
)


@pytest.mark.parametrize(
    "case", CASES["cases"], ids=[c["name"] for c in CASES["cases"]]
)
def test_the_shared_contract(case):
    if "receipt_of" in case:
        got = foresight.validate(case["receipt_of"], case["plan"])
        assert got["ok"] and got["receipt"]["digest"] == case["expect_digest"]
        assert got["receipt"]["bound"] == case["expect_bound"]
        return
    if "validate" in case:
        prev = None
        if "prev" in case:
            first = foresight.validate(case["prev"])
            assert first["ok"], first
            prev = first["receipt"]
        got = foresight.validate(case["validate"], None, prev)
    else:
        plan, receipt = foresight.replay(case["events"])
        got = foresight.admit(plan, receipt, case["tool"], case["args"])
    assert got["ok"] is case["expect"], got
    if "reason" in case:
        assert case["reason"] in got.get("reason", ""), got


def _routine():
    return next(
        c for c in CASES["cases"] if c["name"].startswith("the routine template")
    )["validate"]


def test_a_receipt_is_bound_to_its_plan_and_digested():
    plan = {
        "goal": "ship it",
        "subgoals": [{"id": "g1", "text": "step"}],
        "instruction": "x",
    }
    r = foresight.validate(_routine(), plan)["receipt"]
    assert (
        r["bound"] == foresight.plan_binding(plan) and r["policy"] == foresight.POLICY
    )
    assert len(r["digest"]) == 64
    again = foresight.validate(_routine(), plan)["receipt"]
    assert again["digest"] == r["digest"], (
        "the same assessment of the same plan is one receipt"
    )
    other = foresight.validate(_routine(), {**plan, "goal": "something else"})[
        "receipt"
    ]
    assert other["bound"] != r["bound"]


def test_a_receipt_from_another_policy_revision_is_stale():
    plan = {"goal": "ship it", "subgoals": [{"id": "g1", "text": "step"}]}
    r = dict(foresight.validate(_routine(), plan)["receipt"], policy="foresight-v0")
    got = foresight.admit(plan, r, "Edit", {"file_path": "/x"})
    assert not got["ok"] and "policy" in got["reason"]


def test_transcript_events_keep_plan_and_assessment_calls_in_order():
    blocks = [
        {
            "type": "tool_use",
            "name": "mcp__estate-memory__declare_plan",
            "input": {"goal": "g"},
        },
        {"type": "tool_use", "name": "Read", "input": {}},
        {
            "type": "tool_use",
            "name": "mcp__estate-memory__assess_foresight",
            "input": {"risk": "routine"},
        },
    ]
    text = "\n".join(json.dumps({"message": {"content": [b]}}) for b in blocks)
    assert foresight.transcript_events(text) == [
        ["declare_plan", {"goal": "g"}],
        ["assess_foresight", {"risk": "routine"}],
    ]


def test_the_scorecard_counts_accuracy_false_exclusions_and_missed_hazards():
    prot = next(c for c in CASES["cases"] if "known infeasible" in c["name"])[
        "validate"
    ]
    r = foresight.validate(prot)["receipt"]
    card = foresight.scorecard(
        [r],
        [
            {"digest": r["digest"], "prediction": 0, "held": True},
            {"digest": r["digest"], "prediction": 0, "held": False},
            {"digest": r["digest"], "happened": "the lane lands tonight"},
            {"digest": r["digest"], "happened": "the disk fills"},
            {
                "digest": r["digest"],
                "happened": "a red lane reaches the founder's phone",
            },
        ],
    )
    assert card["predictive_accuracy"] == 0.5
    assert card["false_exclusions"] == ["the lane lands tonight"]
    assert card["missed_hazards"] == ["the disk fills"]


@pytest.mark.parametrize(
    ("command", "kind"),
    [
        ("git status", "read"),
        ("git push origin HEAD:refs/heads/lane/x", "protected"),
        ("FOO=1 git -C /r push", "protected"),
        ("gh pr create --fill", "protected"),
        ("ls -la", "read"),
        ("gh pr view 12", "read"),
        ("gh api repos/o/r/pulls", "read"),
        ("git -C /r log -1", "read"),
        ("find . -name x -delete", "effect"),
        ("cat x > y", "effect"),
        ("gh api repos/o/r/issues/1/comments -f body=x", "protected"),
        ("gh api -X PATCH repos/o/r/issues/comments/9 -f body=x", "protected"),
        ("kubectl apply -f x.yaml", "protected"),
        ("kubectl get pods", "effect"),
        ("rm -rf build/", "protected"),
        ("rm build/x.o", "effect"),
        ("curl -X POST https://x/y", "protected"),
        ("python3 -m pytest -q", "effect"),
        ("echo 'git push is how you ship'", "read"),
    ],
)
def test_classify_shell_commands(command, kind):
    assert foresight.classify("Bash", {"command": command}) == kind


def test_the_cli_checks_a_receipt():
    assert foresight.main(["check", json.dumps(_routine())]) == 0
    assert foresight.main(["check", json.dumps({"risk": "routine"})]) == 1


# --- the durable ledger, the executor door and the shell door -----------------------------------

PROT = next(c for c in CASES["cases"] if "known infeasible" in c["name"])["validate"]
PLAN = {
    "goal": "ship the assessed change",
    "subgoals": [{"id": "g1", "text": "first step"}],
}


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    plan_mod = foresight._plan_module()
    monkeypatch.setattr(plan_mod, "PLAN_LEDGER_DIR", str(tmp_path))
    monkeypatch.setattr(plan_mod, "plan_lock_disabled", lambda: False)
    monkeypatch.delenv("ESTATE_SESSION_ID", raising=False)
    plan_mod.append_plan_event("s1", "declare_plan", PLAN)
    return plan_mod


def test_the_door_refuses_an_unassessed_push_and_names_the_shell_door(ledger):
    v = foresight.door_admit("git push origin HEAD:refs/heads/lane/x", "s1")
    assert (
        not v["ok"] and v["reason"] == "foresight_missing" and v["class"] == "protected"
    )
    assert "bin/estate-foresight --session s1" in v["detail"]
    assert foresight.door_admit("git status", "s1")["ok"], "a read is never refused"


def test_a_receipt_recorded_through_the_shell_admits_the_push_at_the_door(ledger):
    assert foresight.record("s1", {"risk": "routine", "predictions": []})["ok"] is False
    assert not foresight.door_admit("git push origin x", "s1")["ok"], (
        "a refused receipt records nothing"
    )
    assert foresight.record("s1", PROT)["ok"]
    assert foresight.door_admit("git push origin x", "s1") == {
        "ok": True,
        "reason": "assessed",
        "class": "protected",
    }


def test_a_receipt_written_by_another_runtime_counts_here(ledger):
    """pi's extension appends {"tool": "assess_foresight", "args": ...} to the same ledger."""
    ledger.append_plan_event("s1", "assess_foresight", PROT)
    assert foresight.door_admit("gh pr create --fill", "s1")["ok"]


def test_revising_the_plan_in_the_ledger_makes_the_door_refuse_again(ledger):
    assert foresight.record("s1", PROT)["ok"]
    ledger.append_plan_event(
        "s1", "revise_plan", {**PLAN, "goal": "a different change entirely"}
    )
    v = foresight.door_admit("git push origin x", "s1")
    assert not v["ok"] and "stale" in v["detail"]


def test_no_session_is_automation_and_passes(ledger, monkeypatch):
    monkeypatch.setattr(ledger, "resolve_session_id", lambda: "")
    assert foresight.door_admit("git push origin x")["reason"] == "no_session_presented"


def test_an_assessment_needs_a_plan_in_the_ledger(tmp_path, monkeypatch):
    plan_mod = foresight._plan_module()
    monkeypatch.setattr(plan_mod, "PLAN_LEDGER_DIR", str(tmp_path))
    got = foresight.record("nobody", PROT)
    assert not got["ok"] and "declare" in got["reason"]


def test_the_shell_door_records_and_shows(ledger, tmp_path):
    import subprocess

    env = {**__import__("os").environ, "ESTATE_PLAN_LEDGER_DIR": str(tmp_path)}
    cli = [sys.executable, str(ROOT / "bin" / "estate-foresight"), "--session", "s1"]
    bad = subprocess.run(
        [*cli, json.dumps({"risk": "routine"})],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )
    assert bad.returncode == 1 and "refused" in bad.stderr
    good = subprocess.run(
        [*cli, json.dumps(PROT)], capture_output=True, text=True, env=env, timeout=30
    )
    assert good.returncode == 0 and "recorded protected assessment" in good.stdout, (
        good.stderr
    )
    shown = subprocess.run(
        [*cli, "--show"], capture_output=True, text=True, env=env, timeout=30
    )
    assert json.loads(shown.stdout)["fresh"] is True


def _executor():
    import importlib.util
    import types

    spec = importlib.util.spec_from_file_location(
        "estate_executor_foresight", ROOT / "mcp" / "plugins" / "estate_executor.py"
    )
    door = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(door)
    # Every other gate is held open: this suite grades the assessment clause at the door.
    door._free_mb = lambda path="/": 500_000
    door._plan_gate = lambda command, session_id="": {
        "ok": True,
        "reason": "plan_active",
    }
    door._plan_ledger_write = lambda command, session_id="": None
    door._spawn_verdict = lambda command: (door._ZERO_ALLOW, "")
    door._thin_client = lambda: None
    door.record_friction = lambda *a, **k: None
    door._record_refusal = lambda *a, **k: None
    door._record_unenforced_work = lambda *a, **k: None

    class Accepting:
        def submit(self, command, cwd=None, ceiling_sec=None):
            return types.SimpleNamespace(job_id="job-foresight")

    door._REGISTRY = Accepting()
    return door


def test_the_executor_door_refuses_an_unassessed_push_then_admits_it(
    ledger, monkeypatch
):
    monkeypatch.setenv("ESTATE_SESSION_ID", "s1")
    door = _executor()
    refused = door.execute_command("git push origin HEAD:refs/heads/lane/x")
    assert refused["refused"] and refused["reason"] == "foresight_missing", refused
    assert "estate-foresight --session s1" in refused["error"]
    assert foresight.record("s1", PROT)["ok"]
    admitted = door.execute_command("git push origin HEAD:refs/heads/lane/x")
    assert admitted.get("accepted") is True, admitted


def _bridge():
    import importlib.machinery
    import importlib.util

    loader = importlib.machinery.SourceFileLoader(
        "estate_memory_mcp_foresight", str(ROOT / "bin" / "estate-memory-mcp")
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _call(b, name, args, mid=1):
    return b.handle(
        {
            "jsonrpc": "2.0",
            "id": mid,
            "method": "tools/call",
            "params": {"name": name, "arguments": args},
        }
    )


def test_the_bridge_lists_serves_and_ledgers_the_assessment(ledger, monkeypatch):
    monkeypatch.setenv("ESTATE_SESSION_ID", "s2")
    mod = _bridge()
    b = mod.Bridge()
    monkeypatch.setattr(
        b,
        "forward",
        lambda mid, msg: {"jsonrpc": "2.0", "id": mid, "result": {"tools": []}},
    )
    listed = b.handle({"jsonrpc": "2.0", "id": 0, "method": "tools/list"})
    assert "assess_foresight" in [t["name"] for t in listed["result"]["tools"]]
    early = _call(b, "assess_foresight", PROT)
    assert "no plan declared" in json.dumps(early)
    assert "result" in _call(b, "declare_plan", PLAN, 2)
    bad = _call(b, "assess_foresight", {"risk": "routine"}, 3)
    assert "Refused" in json.dumps(bad)
    good = _call(b, "assess_foresight", PROT, 4)
    assert "Assessment recorded (protected" in json.dumps(good)
    # The receipt is in the session's ledger, so the executor door admits by it.
    assert foresight.door_admit("git push origin x", "s2")["ok"]


# --- the two copies stay one contract -------------------------------------------------------------

TS = (ROOT / "extensions" / "pi-plan-lock" / "foresight.ts").read_text()


def _ts_set(name: str) -> set:
    import re

    m = re.search(rf"const {name} = new Set(?:<string>)?\(\[(.*?)\]\)", TS, re.S)
    assert m, name
    return set(re.findall(r'"([^"]+)"', m.group(1)))


def test_the_typescript_copy_holds_the_same_constants():
    """Runs on every runner, with or without a TypeScript-capable node."""
    import re

    assert f'POLICY = "{foresight.POLICY}"' in TS and f'TOOL = "{foresight.TOOL}"' in TS
    for k in ("MIN_TEXT", "CAP_ITEMS", "CAP_CHARS"):
        assert f"const {k} = {getattr(foresight, k)};" in TS, k
    assert _ts_set("READ_WORDS") == set(foresight._READ_WORDS)
    assert _ts_set("GIT_READS") == set(foresight._GIT_READS)
    assert _ts_set("WEAK_EVIDENCE") == set(foresight.WEAK_EVIDENCE)
    ts_protected = "".join(
        re.findall(
            r"String\.raw`([^`]*)`", TS.split("const PROTECTED_CMD")[1].split(");")[0]
        )
    )
    assert ts_protected.replace("(?:", "").replace(
        ")", ""
    ) in foresight._PROTECTED_CMD.pattern.replace("(?:", "").replace(")", "")


def test_the_typescript_copy_replays_the_shared_contract():
    """The full replay where this runner's node can load TypeScript (>= 22.6); the constants test
    above holds the copies together where it cannot."""
    import shutil
    import subprocess

    node = shutil.which("node")
    probe = (
        subprocess.run(
            [node or "node", "--experimental-strip-types", "-e", ""],
            capture_output=True,
            timeout=30,
        )
        if node
        else None
    )
    if probe is None or probe.returncode != 0:
        assert (ROOT / "extensions" / "pi-plan-lock" / "foresight.test.ts").exists()
        return
    d = ROOT / "extensions" / "pi-plan-lock"
    for args in (
        ["--test", "foresight.test.ts"],
        ["--import", "./typebox-stub.mjs", "--test", "foresight.index.test.ts"],
    ):
        out = subprocess.run(
            [node, "--experimental-strip-types", *args],
            cwd=d,
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert out.returncode == 0, out.stdout[-2000:] + out.stderr[-2000:]
        assert "# fail 0" in out.stdout
