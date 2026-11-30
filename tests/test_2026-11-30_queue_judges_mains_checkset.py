"""2026-11-30: main went red on a tree the landing gate had passed (#8864, founder: never again).

queue/b6565 and main 064bf0a04e carried the IDENTICAL tree (209524ab). The queue ran bin/idp-ci with
IDP_CI_BASE=origin/main ("no Rust change against origin/main" -> ok); main ran the full sweep and
failed three Rust crates nobody had touched. A landing gate that judges a strict subset of main's
checks lets every latent break reach main first, however many agents land in parallel.

Invariant: the candidate that becomes main is judged by exactly main's check set --
  (1) bin/idp-ci never scopes on a queue/** ref, and
  (2) every ci.yml job that runs on a push to main also runs on a push to queue/**.
"""

from __future__ import annotations

import ast
import os
import re
import subprocess
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
IDP_CI = ROOT / "bin" / "idp-ci"


def _scope(ref: str, base: str) -> str:
    env = {
        **os.environ,
        "GITHUB_REF": ref,
        "IDP_CI_BASE": base,
        "IDP_CI_PRINT_SCOPE": "1",
    }
    out = subprocess.run(
        ["bash", str(IDP_CI)],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    ).stdout
    return out.strip().splitlines()[-1]


def test_the_queue_always_runs_mains_full_sweep():
    assert _scope("refs/heads/queue/b6565", "origin/main") == "scope=FULL"


def test_lanes_and_pull_requests_may_still_scope():
    assert _scope("refs/heads/lane/x", "origin/main") == "scope=origin/main"
    assert _scope("refs/pull/5/merge", "origin/main") == "scope=origin/main"


def test_main_runs_the_full_sweep():
    assert _scope("refs/heads/main", "") == "scope=FULL"


def _runs(condition: str | None, event: str, ref: str) -> bool:
    """Evaluate a GitHub `if:` over the only contexts ci.yml's job conditions use."""
    if condition is None:
        return True
    expr = condition.split(" #", 1)[0].strip()
    expr = expr.replace("${{", "").replace("}}", "")
    expr = re.sub(r"\balways\(\)", "True", expr)
    expr = re.sub(r"\bstartsWith\(", "_sw(", expr)
    expr = expr.replace("github.event_name", repr(event)).replace(
        "github.ref", repr(ref)
    )
    expr = expr.replace("||", " or ").replace("&&", " and ")
    expr = re.sub(r"!(?!=)", " not ", expr)
    return bool(_eval(ast.parse(expr, mode="eval").body))


def _eval(node: ast.AST):
    """Only the node types GitHub job conditions here use; anything else is a test failure."""
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.BoolOp):
        values = [_eval(v) for v in node.values]
        return all(values) if isinstance(node.op, ast.And) else any(values)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
        return not _eval(node.operand)
    if isinstance(node, ast.Compare) and len(node.ops) == 1:
        left, right = _eval(node.left), _eval(node.comparators[0])
        if isinstance(node.ops[0], ast.Eq):
            return left == right
        if isinstance(node.ops[0], ast.NotEq):
            return left != right
    if (
        isinstance(node, ast.Call)
        and getattr(node.func, "id", "") == "_sw"
        and len(node.args) == 2
    ):
        return str(_eval(node.args[0])).startswith(str(_eval(node.args[1])))
    if isinstance(node, ast.Name) and node.id == "True":
        return True
    raise AssertionError(f"unsupported condition node {ast.dump(node)[:80]}")


def test_every_job_main_runs_also_runs_on_the_queue():
    wf = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())
    missing = []
    for name, job in wf["jobs"].items():
        cond = job.get("if")
        on_main = _runs(cond, "push", "refs/heads/main")
        on_queue = _runs(cond, "push", "refs/heads/queue/b1")
        if on_main and not on_queue and name != "estate-graph-sync":
            missing.append(name)
    # estate-graph-sync publishes main's state after it lands; it judges nothing.
    assert missing == [], f"main runs jobs the landing gate never runs: {missing}"


def test_the_condition_evaluator_reads_the_real_shapes():
    assert _runs("github.event_name != 'pull_request'", "push", "refs/heads/queue/b1")
    assert not _runs(
        "github.event_name != 'pull_request'", "pull_request", "refs/pull/1/merge"
    )
    assert _runs(
        "github.event_name == 'pull_request' || startsWith(github.ref, 'refs/heads/queue/')",
        "push",
        "refs/heads/queue/b1",
    )
    assert not _runs(
        "github.ref == 'refs/heads/main' && github.event_name == 'push'",
        "push",
        "refs/heads/queue/b1",
    )
