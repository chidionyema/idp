"""The six-grader world model is enforced by the one execute door (MUM-288, idp#9153).

#3956 deleted `mcp/plugins/estate_simulate.py` on 2026-09-24, and with it the only guard that
refused a cluster change unless six graders answered SAFE, the grading was fresh, and the cluster
state had not moved since. The founder's recovery boundary (2026-12-03): consolidate the door,
conserve the function. These tests drive the REAL executor daemon over its socket.
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
DAEMON = ROOT / "platform" / "executor" / "daemon.py"
MANIFEST = (
    "--- a/wm_deploy.yaml\n+++ b/wm_deploy.yaml\n@@ -0,0 +1,2 @@\n"
    "+apiVersion: apps/v1\n+kind: Deployment\n"
)
CODE = (
    "--- a/wm_tool.py\n+++ b/wm_tool.py\n@@ -0,0 +1,2 @@\n"
    "+def add(a, b):\n"
    "+    return a + b\n"
)
# The gauntlet's execution stage runs the supplied tests over the code; a ledger without one has
# nothing to prove and fails there (measured on PR #9166's lane-tests).
TESTS = "def test_add():\n    from wm_tool import add\n    assert add(1, 2) == 3\n"


def _module():
    spec = importlib.util.spec_from_file_location(
        "estate_world_model_under_test",
        ROOT / "mcp" / "plugins" / "estate_world_model.py",
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


WM = _module()


def _world(root: Path, unsafe: str = "") -> dict[str, str]:
    (root / "bin").mkdir(parents=True, exist_ok=True)
    for program, grader in (
        ("idp-admission-dryrun", "admission"),
        ("estate-law-gate", "laws"),
        ("idp-blast-grade", "blast"),
        ("idp-calico-deny-log", "network"),
        ("idp-fits-a-node", "placement"),
        ("idp-shadow-verify", "converge"),
    ):
        mark = (
            ("FAIL" if grader == unsafe else "PASS")
            if grader == "laws"
            else ("FAIL" if grader == unsafe else "ok")
        )
        code = 1 if grader == unsafe else 0
        line = f"{mark}  {'GOV-STUB' if grader == 'laws' else grader}  stub"
        (root / "bin" / program).write_text(
            f"import sys\nprint({line!r})\nsys.exit({code})\n"
        )
    for feed in ("calico", "receipt", "observation"):
        (root / feed).write_text("{}\n")
    return {
        "ESTATE_REPO_ROOT": str(root),
        "ESTATE_MCP_SIMULATE_GRADERS": "1",
        "ESTATE_MCP_GRADE_LAWS_DOOR": "1",
        "ESTATE_MCP_CALICO_FEED": str(root / "calico"),
        "ESTATE_MCP_PLACEMENT_RECEIPT": str(root / "receipt"),
        "ESTATE_MCP_SHADOW_OBSERVATION": str(root / "observation"),
    }


class _Door:
    def __init__(self, root: Path, world: dict[str, str]) -> None:
        self.sock = root / "executor.sock"
        runs = root / "runs"
        runs.mkdir(parents=True, exist_ok=True)
        env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("ESTATE_MCP_") and k != "ESTATE_REPO_ROOT"
        }
        env.update(
            IDP_EXECUTOR_SOCKET=str(self.sock),
            IDP_EXECUTOR_RUNS=str(runs),
            PI_SUBAGENT="",
        )
        env.update(world)
        self.log = (root / "daemon.log").open("wb")
        self.proc = subprocess.Popen(  # noqa: S603
            [sys.executable, str(DAEMON)],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=self.log,
            stderr=self.log,
        )
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                pytest.fail(
                    f"the daemon exited: {(root / 'daemon.log').read_text()[-800:]}"
                )
            if self.sock.exists():
                try:
                    if self.request({"verb": "health"}).get("ok"):
                        return
                except OSError:
                    pass
            time.sleep(0.1)
        pytest.fail("the executor daemon never answered")

    def request(self, payload: dict) -> dict:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(60)
            sock.connect(str(self.sock))
            sock.sendall((json.dumps(payload) + "\n").encode())
            data = b""
            while not data.endswith(b"\n"):
                chunk = sock.recv(65536)
                if not chunk:
                    break
                data += chunk
        return json.loads(data)

    def close(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.log.close()


@pytest.fixture
def door(tmp_path, request):
    opened = []

    def make(world: dict[str, str]) -> _Door:
        d = _Door(tmp_path / f"d{len(opened)}", world)
        opened.append(d)
        return d

    yield make
    for d in opened:
        d.close()


def _envelope() -> dict:
    flags = {"code": True, "manifest": True, "sql": False}
    return {
        "mutation_id": "ldg-world-model",
        "target": "deployment/wm",
        "forward": {"action": "apply_bundle", "parameters": flags},
        "inverse_spec": {
            "type": "deterministic_inverse",
            "action": "delete_bundle",
            "parameters": flags,
            "verification_probe": "the estate's checkout reports no wm_* file from this ledger",
        },
    }


def _verify(d: _Door) -> tuple[str, dict]:
    proposal = d.request(
        {
            "verb": "propose_mutation",
            "code_patch": CODE,
            "manifest_patch": MANIFEST,
            "sql_migration": "",
            "tests": TESTS,
            "claim": "world model",
            "envelope": _envelope(),
        }
    )
    assert proposal.get("ok") is True, proposal
    ledger = proposal["ledger_id"]
    return ledger, d.request({"verb": "verify_mutation", "ledger_id": ledger})


def test_without_the_graders_door_a_manifest_mutation_is_refused_unknown(
    door, tmp_path
):
    d = door({})
    _, verdict = _verify(d)
    assert verdict.get("ok") is False, verdict
    assert verdict.get("violation_code") == "WORLD_MODEL_UNKNOWN", verdict
    assert set(verdict["world_model"]["grader_results"]) == set(WM.GRADER_NAMES)


def test_one_unsafe_grader_refuses_the_mutation(door, tmp_path):
    d = door(_world(tmp_path / "w", unsafe="blast"))
    _, verdict = _verify(d)
    assert verdict.get("violation_code") == "WORLD_MODEL_UNSAFE", verdict
    assert verdict["world_model"]["grader_results"]["blast"]["verdict"] == "UNSAFE"


def test_a_safe_mutation_verifies_and_admits_only_against_its_graded_state(
    door, tmp_path
):
    d = door(_world(tmp_path / "w"))
    ledger, verdict = _verify(d)
    assert verdict["world_model"]["verdict"] == "SAFE", verdict
    if importlib.util.find_spec("z3") is None:
        # The verifier's symbolic stage needs z3 (sovereign/requirements.txt); without it the
        # bundle fails THAT stage, after the world model passed it. CI installs z3 and proves
        # the admit half below.
        assert verdict.get("violation_code") is None, verdict
        assert "z3" in verdict.get("stderr", ""), verdict
        return
    assert verdict.get("ok") is True, (verdict.get("stderr"), verdict.get("stages"))
    sealed = d.request({"verb": "seal_mutation", "ledger_id": ledger})
    assert sealed.get("ok") is True, sealed
    moved = d.request(
        {
            "verb": "admit_mutation",
            "ledger_id": ledger,
            "attestation": sealed["attestation"],
            "cluster_state_hash": "0" * 64,
        }
    )
    assert moved.get("violation_code") == "WORLD_MODEL_REFUSED", moved
    assert "re-simulate" in moved["error"], moved


def test_the_admit_rule_is_the_deleted_doors_rule():
    now = dt.datetime(2026, 12, 3, 12, tzinfo=dt.timezone.utc)
    safe = {name: (lambda: {"verdict": "SAFE"}) for name in WM.GRADER_NAMES}
    record = WM.simulate_change(
        "apiVersion: v1\nkind: ConfigMap\n",
        graders=safe,
        registry=WM.Registry(),
        now=now,
    )
    graded = record["computed_against"]["cluster_state_hash"]
    assert WM.admit_check(record, graded, now=now)["executed"] is True
    later = now + dt.timedelta(seconds=WM.config()["proposal_ttl_s"] + 1)
    assert WM.admit_check(record, graded, now=later)["executed"] is False
    assert WM.admit_check(record, "moved", now=now)["executed"] is False
    assert WM.admit_check({}, graded, now=now)["executed"] is False


def test_the_world_model_registers_no_door_of_its_own():
    text = (ROOT / "mcp" / "plugins" / "estate_world_model.py").read_text()
    assert "register_mcp_tools" not in text and "hookimpl" not in text
