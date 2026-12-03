"""An expected failure is a recorded gap, never a hidden one (idp#9137).

Ten tests on main specified behaviour that was never built (#7905, #7983) and sat red for three
weeks because no PR check ran them. They are now strict xfails against the issue that builds or
retires them. That is honest only if every xfail in tests/ is:

  strict=True   -- the day the behaviour lands, the test passes, strict turns that into a failure,
                   and the marker must come off. A non-strict xfail would hide the fix forever.
  tracked       -- its reason names an issue (`#<n>`), so the gap has an owner and an exit.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

TESTS = Path(__file__).resolve().parent
ISSUE = "#"
# Strict xfails that predate this guard and name a gap but no issue (measured 2026-12-03). This
# set may only shrink: give one an issue number and delete its line here.
KNOWN_UNTRACKED = {
    ("tests/test_agent_prison_falsification.py", 78),
    ("tests/test_agent_prison_falsification.py", 87),
    ("tests/test_agent_prison_falsification.py", 99),
    ("tests/test_estate_homes.py", 501),
}


def _xfail_marks():
    for path in sorted(TESTS.rglob("*.py")):
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        except (SyntaxError, UnicodeDecodeError):
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            f = node.func
            if not (isinstance(f, ast.Attribute) and f.attr == "xfail"):
                continue
            if not (isinstance(f.value, ast.Attribute) and f.value.attr == "mark"):
                continue
            kws = {k.arg: k.value for k in node.keywords if k.arg}
            yield path.relative_to(TESTS.parent), node.lineno, kws


def _const(node):
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(v.value for v in node.values if isinstance(v, ast.Constant))
    return None


def test_the_scan_sees_the_estates_xfails():
    # If discovery broke, the real test below would pass by grading nothing.
    assert len(list(_xfail_marks())) >= 8


@pytest.mark.parametrize(
    "where,line,kws",
    list(_xfail_marks()),
    ids=[f"{w}:{n}" for w, n, _ in _xfail_marks()],
)
def test_every_xfail_is_strict_and_names_an_issue(where, line, kws):
    strict = kws.get("strict")
    assert isinstance(strict, ast.Constant) and strict.value is True, (
        f"{where}:{line}: xfail without strict=True hides the day it starts passing"
    )
    reason = _const(kws.get("reason")) or ""
    if (str(where), line) in KNOWN_UNTRACKED:
        return
    assert ISSUE in reason, f"{where}:{line}: xfail reason names no issue: {reason!r}"


def test_the_untracked_baseline_only_names_xfails_that_still_exist():
    present = {(str(w), n) for w, n, _ in _xfail_marks()}
    stale = KNOWN_UNTRACKED - present
    assert not stale, (
        f"remove from KNOWN_UNTRACKED (gone or renumbered): {sorted(stale)}"
    )


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        bad = 0
        for _w, _n, kws in _xfail_marks():
            strict = kws.get("strict")
            ok = isinstance(strict, ast.Constant) and strict.value is True
            ok = ok and ISSUE in (_const(kws.get("reason")) or "")
            bad += 0 if ok else 1
        print(f"optimus.tests.untracked_xfails {bad}")
