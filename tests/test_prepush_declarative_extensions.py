"""The pre-push gate must treat Gherkin as declarative content, not as a script.

The defect this pins down
-------------------------
`.githooks/pre-push` classifies every file in the pushed diff. Files with a shell shebang are
parsed with `bash -n`, Python files with `py_compile`, TypeScript with node. Everything else
falls into the unknown bucket, which accepts a file only when one of those parsers can read it
and otherwise refuses the push with

    pre-push REFUSED: <file> is readable as neither shell nor Python

Gherkin has no parser at all: `bash -n` and `py_compile` both fail on it. So a `.feature`
file could never be pushed -- the gate refused the estate's own BDD work, while main already
carried 194 feature files. The declarative list (`.tf`, `.tfvars`, `.hcl`, `.json`, `.md`,
`.txt`, `.yml`, `.yaml`) exists for exactly this reason: declarative formats have no local
parser and are validated in CI. Gherkin belongs in that class; `pytest-bdd` binds it and
`bin/idp-ci`'s bdd rung proves an unbound step is refused.

The gate must fail open for nothing else: a file that is neither declarative nor readable as
shell or Python must still be refused, with the same message, after the fix.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
HOOK = REPO / ".githooks" / "pre-push"

_CASE_RE = re.compile(r'case "\$f" in ([^)]*)\) continue ;; esac')

# The extensions the declarative class carried before Gherkin was added. They must all survive:
# a repair that fixes one refusal by dropping another is not a repair.
PRE_EXISTING_DECLARATIVE = (
    "*.tf",
    "*.tfvars",
    "*.hcl",
    "*.json",
    "*.md",
    "*.txt",
    "*.yml",
    "*.yaml",
)


def _declarative_patterns() -> list[str]:
    """The hook's own declarative pattern list, read out of the hook itself."""
    match = _CASE_RE.search(HOOK.read_text())
    assert match, "the pre-push hook no longer carries a declarative case statement"
    return [p for p in match.group(1).split("|") if p]


def _hook_says_declarative(path: str) -> bool:
    """Run the hook's own `case` statement, extracted verbatim, against one path."""
    patterns = "|".join(_declarative_patterns())
    script = f'case "$1" in {patterns}) echo DECLARE ;; *) echo REFUSE ;; esac'
    out = subprocess.run(
        ["bash", "-c", script, "--", path],
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.strip() == "DECLARE"


def _readable_as_shell_or_python(path: Path) -> bool:
    """The hook's unknown-bucket test: accept when EITHER parser reads the file."""
    shell = subprocess.run(["bash", "-n", str(path)], capture_output=True, text=True)
    python = subprocess.run(
        [sys.executable, "-m", "py_compile", str(path)], capture_output=True, text=True
    )
    return shell.returncode == 0 or python.returncode == 0


def test_gherkin_is_in_the_declarative_class() -> None:
    """The fix itself: *.feature is classified as declarative, not parsed."""
    patterns = _declarative_patterns()
    assert "*.feature" in patterns, (
        "Gherkin is not in the hook's declarative class, so every .feature file is refused as "
        f"readable as neither shell nor Python. Declarative patterns: {patterns}"
    )


def test_no_pre_existing_declarative_extension_was_dropped() -> None:
    patterns = _declarative_patterns()
    missing = [p for p in PRE_EXISTING_DECLARATIVE if p not in patterns]
    assert not missing, f"the repair dropped declarative extensions: {missing}"


def test_a_real_feature_file_is_declarative_and_unparseable() -> None:
    """The falsifier that makes the fix load-bearing.

    A real Gherkin file from the tree is neither readable as shell nor as Python -- so before
    the fix the unknown bucket refused it -- and it is declarative now, so the hook lets it
    through.
    """
    feature = REPO / "features" / "assurance" / "method-selector.feature"
    assert feature.is_file(), "the fixture feature file is missing from the tree"
    assert not _readable_as_shell_or_python(feature), (
        "the fixture is readable as shell or Python, so it no longer proves that Gherkin "
        "needs the declarative class"
    )
    assert _hook_says_declarative("features/assurance/method-selector.feature")


def test_an_unknown_non_declarative_file_is_still_refused(tmp_path: Path) -> None:
    """The other direction: the repair must not open the unknown bucket."""
    unknown = tmp_path / "mystery.bin"
    # A file neither parser reads: an unbalanced Python call is a bash syntax error too.
    unknown.write_text("def f(:\n    return 1\n")
    assert not _readable_as_shell_or_python(unknown)
    assert not _hook_says_declarative("docs/whatever/mystery.bin")


def test_the_hook_still_carries_the_unknown_buckets_refusal() -> None:
    """The refusal message the gate uses for an unknown file is still there."""
    hook = HOOK.read_text()
    assert (
        'echo "pre-push REFUSED: $f is readable as neither shell nor Python"' in hook
    ), "the unknown bucket's refusal message is gone; the gate would fail open"
