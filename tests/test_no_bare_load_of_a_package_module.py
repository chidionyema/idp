"""No test loads a package module as a bare file when that module imports its siblings relatively.

idp#8969: greenlane/engine.py gained `from .learning import ...` in 047213ff73 (2026-11-11). Two
tests still loaded it with `spec_from_file_location(..., "greenlane/engine.py")`, which has no
parent package, so both failed at collection with "attempted relative import with no known parent
package" on every lane that touched greenlane/ for three weeks. The collection error never named a
test, so lane-tests reported it as "no reason in the log". This scan refuses the pattern itself,
whatever module it names, before CI selects the test.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOADERS = {"spec_from_file_location", "SourceFileLoader"}
RELATIVE = re.compile(r"^\s*from \.", re.MULTILINE)


def _path_parts(node: ast.AST) -> list[str] | None:
    """The string pieces of `"a/b.py"`, `X / "a" / "b.py"` or `Path(...) / "b.py"`; None if none."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        left = _path_parts(node.left) or []
        right = _path_parts(node.right) or []
        return left + right or None
    if (
        isinstance(node, ast.Call)
        and node.func
        and getattr(node.func, "id", "") == "str"
    ):
        return _path_parts(node.args[0]) if node.args else None
    return None


def bare_loads(test: Path, root: Path) -> list[str]:
    """`<test>:<line> loads <module> bare, but it imports relatively` for each offending call."""
    found = []
    tree = ast.parse(test.read_text(encoding="utf-8"), filename=str(test))
    for call in ast.walk(tree):
        if not isinstance(call, ast.Call):
            continue
        name = getattr(call.func, "attr", None) or getattr(call.func, "id", None)
        if name not in LOADERS or len(call.args) < 2:
            continue
        parts = _path_parts(call.args[1])
        if not parts or not parts[-1].endswith(".py"):
            continue
        rel = "/".join(p.strip("/") for p in parts if p.strip("/"))
        target = root / rel
        if target.is_file() and RELATIVE.search(target.read_text(encoding="utf-8")):
            found.append(
                f"{test.relative_to(root)}:{call.lineno} loads {rel} bare, but it imports "
                f"relatively; import it as a package module instead"
            )
    return found


def test_no_test_on_this_tree_loads_a_relatively_importing_module_bare():
    found = [
        f for t in sorted((ROOT / "tests").glob("*.py")) for f in bare_loads(t, ROOT)
    ]
    assert found == [], "\n".join(found)


def test_the_scan_rejects_a_bare_load_and_accepts_a_package_import(tmp_path):
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("")
    (tmp_path / "pkg" / "sib.py").write_text("X = 1\n")
    (tmp_path / "pkg" / "mod.py").write_text("from .sib import X\n")
    (tmp_path / "pkg" / "flat.py").write_text("import json\n")
    tests = tmp_path / "tests"
    tests.mkdir()
    bad = tests / "test_bad.py"
    bad.write_text(
        "import importlib.util\nfrom pathlib import Path\n"
        "ROOT = Path(__file__).resolve().parents[1]\n"
        'spec = importlib.util.spec_from_file_location("m", ROOT / "pkg" / "mod.py")\n'
    )
    bad_str = tests / "test_bad_str.py"
    bad_str.write_text(
        "import importlib.machinery\n"
        'importlib.machinery.SourceFileLoader("m", str(ROOT / "pkg/mod.py"))\n'
    )
    flat = tests / "test_flat.py"
    flat.write_text(
        "import importlib.util\n"
        'importlib.util.spec_from_file_location("f", ROOT / "pkg" / "flat.py")\n'
    )
    good = tests / "test_good.py"
    good.write_text("from pkg import mod\n")
    assert bare_loads(bad, tmp_path) == [
        "tests/test_bad.py:4 loads pkg/mod.py bare, but it imports relatively; "
        "import it as a package module instead"
    ]
    assert len(bare_loads(bad_str, tmp_path)) == 1
    assert bare_loads(flat, tmp_path) == []
    assert bare_loads(good, tmp_path) == []
