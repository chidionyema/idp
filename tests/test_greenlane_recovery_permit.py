"""Greenlane proves a deadlocked repair in CI and issues the permit bin/dof-gate verifies (#8856 class).

2026-11-30: lane/recovery-8856 repaired estate-doors but also carried the security-scan fix every
candidate needed; DoF refused it for files outside the estate-doors repairScope, security-scan
refused everything else, and only the founder could break the cycle. These pin the issuer: it builds
FULL and SCOPED candidates, waits for CI, and issues only on a proven cycle -- never on a guess.
"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest

from greenlane.github import GitHubBackend

REQUIRED = ["security-scan", "claim-gate"]
REGISTRY = {
    "immutableWhileRed": ["bin/dof-gate", "catalog/dof-registry.json"],
    "substrateScope": [],
    "components": {
        "estate-doors": {"repairScope": ["platform/ladder/critical-lanes.json"]}
    },
    "control": {"recoveryPermit": {"app": "estate-agents", "requiredChecks": REQUIRED}},
}
WHY = "trusted DoF [abc]: files outside estate-doors repairScope"


def _git(repo: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.test",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.test",
    }
    return subprocess.run(
        ["git", *args], cwd=repo, env=env, capture_output=True, text=True, check=True
    ).stdout.strip()


def _write(repo: Path, rel: str, body: str) -> None:
    (repo / rel).parent.mkdir(parents=True, exist_ok=True)
    (repo / rel).write_text(body)


@pytest.fixture()
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for k, v in {
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.test",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.test",
    }.items():
        monkeypatch.setenv(k, v)
    _git(tmp_path, "init", "-q", "-b", "main")
    _write(tmp_path, "catalog/dof-registry.json", json.dumps(REGISTRY))
    _write(tmp_path, "platform/ladder/critical-lanes.json", '{"doors": "active"}\n')
    _write(tmp_path, "platform/spire/proof.yaml", "securityContext: {}\n")
    _write(tmp_path, "bin/dof-gate", "gate\n")
    _git(tmp_path, "add", "-A")
    _git(tmp_path, "commit", "-q", "-m", "base")
    monkeypatch.chdir(tmp_path)
    return tmp_path


def _candidate(repo: Path, files: dict[str, str]) -> tuple[str, str]:
    base = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "-b", "lane/recovery")
    for rel, body in files.items():
        _write(repo, rel, body)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "repair")
    head = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "-q", "main")
    return base, head


class Fake(GitHubBackend):
    """The real issuer logic, with GitHub replaced by a table of check runs."""

    def __init__(self, runs: dict[str, list]):
        self.repo = "chidionyema/idp"
        self.runs, self.pushed, self.posted = runs, {}, []

    def push_candidate(self, batch_id: str, tip: str) -> None:
        self.pushed[batch_id] = tip

    def main(self) -> str:
        return self._main

    def gh(self, path: str, method: str = "GET", fields=None):
        if method == "POST" and path == "check-runs":
            self.posted.append(
                {
                    **fields,
                    "id": 100 + len(self.posted),
                    "app": {"slug": "estate-agents"},
                }
            )
            return self.posted[-1]
        sha = path.split("/")[1]
        if "check_name=" in path:
            return {"check_runs": [p for p in self.posted if p["head_sha"] == sha]}
        return {"check_runs": self.runs.get(sha, [])}


def run(name, conclusion="success", rid=1):
    return {"id": rid, "name": name, "status": "completed", "conclusion": conclusion}


CURE = {
    "platform/ladder/critical-lanes.json": '{"doors": "planned"}\n',
    "platform/spire/proof.yaml": "securityContext: {readOnlyRootFilesystem: true}\n",
}


def test_first_tick_builds_both_candidates_and_waits_for_ci(repo: Path) -> None:
    base, head = _candidate(repo, CURE)
    gl = Fake({})
    why = gl.recovery_permit("lane/recovery", head, base, head, WHY)
    assert why.startswith("permit pending")
    full = next(v for k, v in gl.pushed.items() if k.startswith("permit-full-"))
    scoped = next(v for k, v in gl.pushed.items() if k.startswith("permit-scoped-"))
    assert full == head
    # SCOPED is base + ONLY the in-scope file: the out-of-scope cure is left out on purpose.
    assert _git(repo, "rev-parse", f"{scoped}^") == base
    assert _git(repo, "diff", "--name-only", base, scoped).splitlines() == [
        "platform/ladder/critical-lanes.json"
    ]
    assert not gl.posted


def test_a_proven_cycle_issues_a_permit_bound_to_base_and_tree(repo: Path) -> None:
    base, head = _candidate(repo, CURE)
    gl = Fake({})
    gl.recovery_permit("lane/recovery", head, base, head, WHY)
    scoped = next(v for k, v in gl.pushed.items() if k.startswith("permit-scoped-"))
    gl.runs = {
        head: [run(n) for n in REQUIRED],
        scoped: [run("security-scan", "failure"), run("claim-gate")],
    }
    why = gl.recovery_permit("lane/recovery", head, base, head, WHY)
    assert why.startswith("recovery permit issued"), why
    [permit] = gl.posted
    claim = json.loads(permit["output"]["text"])
    assert permit["head_sha"] == base and permit["name"] == "dof-recovery-permit"
    assert claim["tree"] == _git(repo, "rev-parse", f"{head}^{{tree}}")
    assert claim["witness"] == ["security-scan"] and claim["lane_head"] == head
    gl._main = base
    assert gl.permit_ready("lane/recovery", head)
    assert not gl.permit_ready("lane/recovery", "0" * 40), (
        "a new head needs its own proof"
    )
    # Idempotent: the next tick reports the permit, never posts a second one.
    assert gl.recovery_permit("lane/recovery", head, base, head, WHY).startswith(
        "recovery permit"
    )
    assert len(gl.posted) == 1


def test_passengers_get_no_permit_when_the_scoped_repair_is_green_alone(
    repo: Path,
) -> None:
    base, head = _candidate(repo, CURE)
    gl = Fake({})
    gl.recovery_permit("lane/recovery", head, base, head, WHY)
    scoped = next(v for k, v in gl.pushed.items() if k.startswith("permit-scoped-"))
    gl.runs = {head: [run(n) for n in REQUIRED], scoped: [run(n) for n in REQUIRED]}
    assert "split the lane" in gl.recovery_permit(
        "lane/recovery", head, base, head, WHY
    )
    assert not gl.posted


def test_a_red_full_candidate_gets_no_permit(repo: Path) -> None:
    base, head = _candidate(repo, CURE)
    gl = Fake({})
    gl.recovery_permit("lane/recovery", head, base, head, WHY)
    scoped = next(v for k, v in gl.pushed.items() if k.startswith("permit-scoped-"))
    gl.runs = {
        head: [run("security-scan"), run("claim-gate", "failure")],
        scoped: [run("security-scan", "failure"), run("claim-gate")],
    }
    assert "full candidate red" in gl.recovery_permit(
        "lane/recovery", head, base, head, WHY
    )
    assert not gl.posted


def test_a_frozen_control_never_gets_a_permit(repo: Path) -> None:
    base, head = _candidate(repo, {**CURE, "bin/dof-gate": "weakened\n"})
    gl = Fake({})
    assert "frozen control" in gl.recovery_permit(
        "lane/recovery", head, base, head, WHY
    )
    assert not gl.pushed and not gl.posted


def test_only_a_repair_scope_refusal_is_considered(repo: Path) -> None:
    base, head = _candidate(repo, CURE)
    gl = Fake({})
    out = gl.recovery_permit(
        "lane/recovery", head, base, head, "trusted DoF [x]: BLIND incident inventory"
    )
    assert out.startswith("no permit") and not gl.pushed
