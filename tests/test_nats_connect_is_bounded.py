# tests-for: always
"""idp#7771: no one-shot code waits on a NATS broker without a bound of its own.

Measured 2026-12-01 against nats-py (HEAD 6f02704) with no broker on 127.0.0.1:4222:
  max_reconnect_attempts=0                     -> still retrying at 25 s (and at 60 s)
  allow_reconnect=False                        -> still retrying at 25 s
  max_reconnect_attempts=1, reconnect_wait=0.1 -> NoServersError in 0.2 s
tests/test_estate_wait.py probed the broker with the first setting inside a skipif, so collection
of that file never finished on CI: lane-tests hung 25 minutes, four times, with no output.
The same setting sat in Greenlane's verdict publisher and the founder-eval gate.

Rule: a nats.connect that sets max_reconnect_attempts=0 or allow_reconnect=False must sit inside
asyncio.wait_for. Long-lived services that want to wait for their broker set neither.
"""

from __future__ import annotations

import ast
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _python_sources() -> list[Path]:
    files = subprocess.run(
        ["git", "ls-files", "*.py", "bin/*"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    out = []
    for f in files:
        p = ROOT / f
        if f.endswith(".py"):
            out.append(p)
        else:
            try:
                head = p.open("rb").readline()
            except OSError:
                continue
            if b"python" in head:
                out.append(p)
    return out


def _forever(call: ast.Call) -> bool:
    for kw in call.keywords:
        if (
            kw.arg == "max_reconnect_attempts"
            and isinstance(kw.value, ast.Constant)
            and kw.value.value == 0
        ):
            return True
        if (
            kw.arg == "allow_reconnect"
            and isinstance(kw.value, ast.Constant)
            and kw.value.value is False
        ):
            return True
    return False


def _check(path: Path) -> list[int]:
    """Line numbers of nats.connect calls that can retry forever and sit outside asyncio.wait_for."""
    try:
        tree = ast.parse(path.read_text(errors="strict"))
    except (SyntaxError, UnicodeDecodeError, OSError):
        return []
    bounded = {
        id(inner)
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and ast.unparse(node.func).endswith("wait_for")
        for inner in ast.walk(node)
    }
    return [
        n.lineno
        for n in ast.walk(tree)
        if isinstance(n, ast.Call)
        and ast.unparse(n.func).endswith("nats.connect")
        and _forever(n)
        and id(n) not in bounded
    ]


def test_no_nats_connect_can_retry_forever_unbounded():
    bad = [f"{p.relative_to(ROOT)}:{n}" for p in _python_sources() for n in _check(p)]
    assert not bad, f"unbounded nats.connect that retries forever with no broker: {bad}"


def test_the_rule_bites(tmp_path):
    src = tmp_path / "x.py"
    src.write_text(
        "import asyncio, nats\n"
        "async def a():\n    await nats.connect('u', max_reconnect_attempts=0)\n"
        "async def b():\n    await asyncio.wait_for(nats.connect('u', max_reconnect_attempts=0), timeout=2)\n"
        "async def c():\n    await nats.connect('u', allow_reconnect=False)\n"
        "async def d():\n    await nats.connect('u', max_reconnect_attempts=1)\n"
    )
    assert _check(src) == [3, 7]
