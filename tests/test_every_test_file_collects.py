"""A falsifier that cannot be collected proves nothing, and fails silently (idp#9153).

Measured 2026-12-03 with `pytest --co tests`: five test files died at collection because the code
they load had moved or gone, and nothing noticed for up to 70 days.

- tests/test_estate_simulate.py and tests/test_estate_simulate_blast.py load
  mcp/plugins/estate_simulate.py (the MUM-288 six-grader door), deleted by #3956 on 2026-09-24.
  The capability is lost; restoring it is idp#9153.
- tests/test_greenlane_tick_fits_runner_budget.py and tests/test_greenlane_verdicts_expire.py
  loaded greenlane/engine.py by path after it began importing its siblings relatively (#8701).
- tests/test_voice_metrics_renderer.py imported `metrics` after it moved into fleetview_backend.

An orphan is a collection error caused by the repository itself: a file that is not there, a
module loaded outside its package, or an import of a module the repository holds under another
path. A third-party package missing from this interpreter is the environment, not an orphan.
"""

from __future__ import annotations

import functools
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Each entry is a falsifier whose code is gone and is being restored under the named issue. It
# must still fail to collect: when it collects again, remove it here (the ratchet only shrinks).
KNOWN_ORPHANS = {
    "tests/test_estate_simulate.py": "idp#9153",
    "tests/test_estate_simulate_blast.py": "idp#9153",
}

HEADER = re.compile(r"^_+ ERROR collecting (\S+) _+$")


@functools.lru_cache(maxsize=1)
def _collection_errors() -> dict[str, str]:
    run = subprocess.run(  # noqa: S603
        [
            sys.executable,
            "-B",
            "-m",
            "pytest",
            "--co",
            "-q",
            "-p",
            "no:cacheprovider",
            "tests",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
    )
    errors: dict[str, str] = {}
    current = None
    for line in run.stdout.splitlines():
        head = HEADER.match(line)
        if head:
            current = head.group(1)
            continue
        if current and line.startswith("E   ") and current not in errors:
            errors[current] = line[4:].strip()
    return errors


def _repo_holds_module(name: str) -> bool:
    top = name.split(".")[0]
    files = subprocess.run(  # noqa: S603
        ["git", "ls-files", f"*{top}.py", f"*{top}/__init__.py"],  # noqa: S607
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    ).stdout.split()
    return any(Path(f).stem == top or Path(f).parent.name == top for f in files)


def _is_orphan(message: str) -> bool:
    if message.startswith("FileNotFoundError"):
        return True
    if "attempted relative import with no known parent package" in message:
        return True
    missing = re.match(r"ModuleNotFoundError: No module named '([\w.]+)'", message)
    return bool(missing and _repo_holds_module(missing.group(1)))


def test_no_test_file_is_orphaned_from_the_code_it_proves():
    errors = _collection_errors()
    orphans = {path: msg for path, msg in errors.items() if _is_orphan(msg)}
    new = {p: m for p, m in orphans.items() if p not in KNOWN_ORPHANS}
    assert not new, (
        "these test files no longer reach the code they prove; point them at where it lives now "
        f"or restore it: {new}"
    )


def test_the_known_orphans_are_still_orphaned():
    errors = _collection_errors()
    healed = [p for p in KNOWN_ORPHANS if p not in errors]
    assert not healed, f"these collect again; remove them from KNOWN_ORPHANS: {healed}"
    assert all(issue.startswith("idp#") for issue in KNOWN_ORPHANS.values())


def test_the_orphan_rule_tells_the_repository_from_the_environment():
    assert _is_orphan("FileNotFoundError: [Errno 2] No such file or directory: 'x.py'")
    assert _is_orphan(
        "ImportError: attempted relative import with no known parent package"
    )
    assert _is_orphan("ModuleNotFoundError: No module named 'metrics'")
    assert not _is_orphan("ModuleNotFoundError: No module named 'pytest_bdd'")
