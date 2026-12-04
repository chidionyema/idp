"""A falsifier that cannot reach the code it proves proves nothing, and fails silently (idp#9153).

Measured 2026-12-03: six test files loaded code by path that had moved or gone, and nothing
noticed for up to 70 days.

- tests/test_estate_simulate.py, tests/test_estate_simulate_blast.py and
  tests/test_estate_mcp_register_door.py load mcp/plugins/estate_simulate.py (the MUM-288
  six-grader door), deleted by #3956 on 2026-09-24. The capability is lost; restoring it is
  idp#9153.
- tests/test_greenlane_tick_fits_runner_budget.py and tests/test_greenlane_verdicts_expire.py
  loaded greenlane/engine.py by path after it began importing its siblings relatively (#8701).
- tests/test_the_fleetview_launcher_can_start_the_board_on_this_machine.py loaded fleetview's
  graph.py from the path it had before the package restructure (2e364b4b9).

The check is static, so it costs about a second: every `spec_from_file_location(name, <path>)`
whose path is built from `__file__`, names and string segments is resolved, and the file must
exist and must not import its siblings relatively (a file loaded by path has no parent package).
Collecting the whole suite to find the same thing took over 90 s on a CI runner.
"""

from __future__ import annotations

import ast
import functools
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT / "tests"

# Each entry is a falsifier whose code is gone and is being restored under the named issue. It
# must still be orphaned: when it reaches its code again, remove it here (the ratchet only shrinks).
# idp#9153 emptied it: the MUM-288 door's core is mcp/plugins/estate_world_model.py, inside the one
# execute door; its two falsifiers reach it again, and the third proved an MCP registration the
# founder chose not to keep (consolidated in catalog/capability-retirements.json).
KNOWN_ORPHANS: dict[str, str] = {}


def _evaluate(node: ast.AST, env: dict, here: Path):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return env.get(node.id)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        left = _evaluate(node.left, env, here)
        right = _evaluate(node.right, env, here)
        return left / right if isinstance(left, Path) and right is not None else None
    if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute):
        base = _evaluate(node.value.value, env, here)
        index = node.slice
        if (
            node.value.attr == "parents"
            and isinstance(base, Path)
            and isinstance(index, ast.Constant)
            and isinstance(index.value, int)
        ):
            return base.parents[index.value]
        return None
    if isinstance(node, ast.Attribute) and node.attr == "parent":
        base = _evaluate(node.value, env, here)
        return base.parent if isinstance(base, Path) else None
    if isinstance(node, ast.Call):
        fn = node.func
        if (
            isinstance(fn, ast.Attribute)
            and fn.attr in ("resolve", "absolute")
            and not node.args
        ):
            return _evaluate(fn.value, env, here)
        if isinstance(fn, ast.Name) and fn.id == "Path" and len(node.args) == 1:
            arg = node.args[0]
            if isinstance(arg, ast.Name) and arg.id == "__file__":
                return here
            value = _evaluate(arg, env, here)
            return Path(value) if value is not None else None
    return None


def _imports_relatively(path: Path) -> bool:
    try:
        tree = ast.parse(path.read_text())
    except (SyntaxError, UnicodeDecodeError):
        return False
    return any(isinstance(n, ast.ImportFrom) and n.level > 0 for n in tree.body)


def _loader_problems(test_file: Path) -> list[str]:
    try:
        tree = ast.parse(test_file.read_text())
    except SyntaxError:
        return []  # fixture files that are invalid on purpose
    env: dict = {}
    for stmt in tree.body:
        if (
            isinstance(stmt, ast.Assign)
            and len(stmt.targets) == 1
            and isinstance(stmt.targets[0], ast.Name)
        ):
            value = _evaluate(stmt.value, env, test_file)
            if value is not None:
                env[stmt.targets[0].id] = value
    problems = []
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and len(node.args) >= 2):
            continue
        name = getattr(node.func, "attr", getattr(node.func, "id", ""))
        if name != "spec_from_file_location":
            continue
        target = _evaluate(node.args[1], env, test_file)
        if not isinstance(target, Path) or not target.is_relative_to(ROOT):
            continue
        rel = target.relative_to(ROOT)
        if not target.exists():
            problems.append(f"loads {rel}, which does not exist")
        elif target.suffix == ".py" and _imports_relatively(target):
            problems.append(f"loads {rel} by path, but it imports its package siblings")
    return problems


@functools.lru_cache(maxsize=1)
def _orphans() -> dict:
    """Every tracked Python file, not only tests (idp#9153): production loaders orphaned the same
    way -- platform/intent/observer.py (signals.py), platform/executor/fleetview_register.py
    (mutations.py, from platform/ as root) and bin/redteam_promoter/promoter.py (bin/bin/...)
    each failed to load the module it exists to call. About 4 s for ~1,700 files."""
    tracked = subprocess.run(  # noqa: S603
        ["git", "ls-files", "*.py"],  # noqa: S607
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    ).stdout.split()
    found = {}
    for rel in sorted(tracked):
        problems = _loader_problems(ROOT / rel)
        if problems:
            found[rel] = problems
    return found


def test_no_test_file_is_orphaned_from_the_code_it_proves():
    new = {path: why for path, why in _orphans().items() if path not in KNOWN_ORPHANS}
    assert not new, (
        "these test files no longer reach the code they prove; point them at where it lives now "
        f"or restore it: {new}"
    )


def test_the_known_orphans_are_still_orphaned():
    healed = [path for path in KNOWN_ORPHANS if path not in _orphans()]
    assert not healed, (
        f"these reach their code again; remove them from KNOWN_ORPHANS: {healed}"
    )
    assert all(issue.startswith("idp#") for issue in KNOWN_ORPHANS.values())


def test_the_rule_sees_a_missing_file_and_a_relative_importer(tmp_path):
    expr = ast.parse(
        'Path(__file__).resolve().parents[1] / "nowhere" / "gone.py"'
    ).body[0]
    assert _evaluate(expr.value, {}, TESTS / "probe.py") == ROOT / "nowhere" / "gone.py"
    pkg = tmp_path / "pkg"
    pkg.mkdir()
    (pkg / "engine.py").write_text("from .sibling import x\n")
    assert _imports_relatively(pkg / "engine.py")
    (pkg / "flat.py").write_text("import os\n")
    assert not _imports_relatively(pkg / "flat.py")
