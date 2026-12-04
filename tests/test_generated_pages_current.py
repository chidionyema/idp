"""A committed page that a generator writes is current when it merges (GOV-017, idp#9221).

docs/scheduling/CLOCKS.md is a function of scheduler/schedule.yml, every CronJob under platform/
and every workflow schedule. It was refreshed by hand, so a pull request that moved a cron left it
stale, merged with lane-tests red (nothing requires lane-tests), and main's own tree then failed
tests/test_estate_clocks.py::test_the_committed_clocks_page_is_current for every lane cut after it.

Two doors close that, and this file is the second. bin/idp-ci --fix writes the page before the gate
judges (the producer never sees the defect); the law-gate runs this check, and ci-success needs the
law-gate, so a stale page cannot merge even if the repair was skipped.

    python3 tests/test_generated_pages_current.py --scoped    exit 1 when THIS change leaves a page stale
    python3 tests/test_generated_pages_current.py             exit 1 when any committed page is stale
    python3 tests/test_generated_pages_current.py --falsify   exit 1: a known-stale page is caught
    python3 tests/test_generated_pages_current.py --optimus   -> optimus.generated_pages.stale <n>

The law is scoped to the change (--scoped): it fails the pull request whose diff touches a page's
sources and leaves the page stale, and does not fail an unrelated pull request for debt that main
already carries. Judging every lane by main's debt is the failure this closes, not one it adds.

A page is listed here only when its generator is a pure function of the repository: it reads no
ledger, no home directory and no network, so the same tree gives the same page on every machine.
"""

from __future__ import annotations

import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# committed page -> (generator argv whose stdout is exactly that page, the sources it is a function of).
GENERATED = {
    "docs/scheduling/CLOCKS.md": (
        ["python3", "bin/estate-clocks", "--stdout"],
        re.compile(
            r"^(scheduler/schedule\.yml|platform/.*\.ya?ml|\.github/workflows/.*\.ya?ml"
            r"|bin/estate-clocks|docs/scheduling/CLOCKS\.md)$"
        ),
    ),
}


def changed_files(root: Path = ROOT) -> list[str] | None:
    """Files this change touches against main, or None when that cannot be determined (a check
    that cannot see the diff judges everything, so it never fails open)."""
    for base in ("origin/main", "main"):
        run = subprocess.run(  # noqa: S603
            ["git", "diff", "--name-only", f"{base}...HEAD"],  # noqa: S607
            cwd=root,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if run.returncode == 0:
            return [line for line in run.stdout.splitlines() if line]
    return None


def expected(argv: list[str]) -> str | None:
    """What the generator says the page should hold, or None when the generator itself failed."""
    run = subprocess.run(  # noqa: S603
        argv, cwd=ROOT, capture_output=True, text=True, timeout=90, check=False
    )
    return run.stdout if run.returncode == 0 else None


def stale_pages(root: Path = ROOT, scoped: bool = False) -> list[str]:
    """Pages under `root` that differ from what their generator writes. A generator that failed,
    or a page that is missing, is stale: a check that examined nothing never reads as current.
    Scoped, only pages whose sources this change touches are judged."""
    out = []
    touched = changed_files(root) if scoped else None
    for rel, (argv, sources) in GENERATED.items():
        if (
            scoped
            and touched is not None
            and not any(sources.match(f) for f in touched)
        ):
            continue
        want = expected(argv)
        page = root / rel
        have = page.read_text(encoding="utf-8") if page.exists() else None
        if want is None or have != want:
            out.append(rel)
    return out


def test_this_change_leaves_every_generated_page_current() -> None:
    assert stale_pages(scoped=True) == [], (
        "stale: run bin/idp-ci --fix and commit the page"
    )


def test_a_stale_page_is_caught() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        for rel in GENERATED:
            page = Path(tmp) / rel
            page.parent.mkdir(parents=True, exist_ok=True)
            page.write_text("# stale\n", encoding="utf-8")
        assert stale_pages(Path(tmp)) == list(GENERATED)


def test_a_missing_page_is_stale_not_current() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        assert stale_pages(Path(tmp)) == list(GENERATED)


def test_the_repair_writes_the_page_when_a_source_changes() -> None:
    page = ROOT / "docs/scheduling/CLOCKS.md"
    original = page.read_text(encoding="utf-8")
    try:
        page.write_text(original + "# drift\n", encoding="utf-8")
        run = subprocess.run(  # noqa: S603
            ["bash", str(ROOT / "bin" / "idp-ci"), "--fix"],  # noqa: S607
            cwd=ROOT,
            env={
                "IDP_CI_FIX_CHANGED": ".github/workflows/example.yml",
                "PATH": "/usr/bin:/bin:/usr/local/bin",
            },
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
        assert "fixed  clocks" in run.stdout, run.stdout + run.stderr
        assert page.read_text(encoding="utf-8") == expected(
            GENERATED["docs/scheduling/CLOCKS.md"][0]
        )
    finally:
        page.write_text(original, encoding="utf-8")


if __name__ == "__main__":
    if "--falsify" in sys.argv:
        with tempfile.TemporaryDirectory() as tmp:
            for rel in GENERATED:
                (Path(tmp) / rel).parent.mkdir(parents=True, exist_ok=True)
                (Path(tmp) / rel).write_text("# stale\n", encoding="utf-8")
            bad = stale_pages(Path(tmp))
        print(f"falsifier: {len(bad)} stale page(s) caught: {', '.join(bad)}")
        sys.exit(1 if bad else 0)
    found = stale_pages(scoped="--scoped" in sys.argv)
    if "--optimus" in sys.argv:
        print(f"optimus.generated_pages.stale {len(found)}")
        sys.exit(0)
    for rel in found:
        print(
            f"FAIL  {rel} is not what its generator writes: run bin/idp-ci --fix",
            file=sys.stderr,
        )
    print(f"{len(GENERATED) - len(found)}/{len(GENERATED)} generated pages current")
    sys.exit(1 if found else 0)
