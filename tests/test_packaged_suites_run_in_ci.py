"""Suites that lived outside every CI runner, now run by the one that runs tests/ (idp#9130).

A test file nothing executes is a declared capability, not an operating one. Measured
2026-12-03: forge/tests (the Forge export guards), platform/public-sites-edge/test (the website
deploy and its token lifecycle) and platform/prospector/test (Mumchimp deploy) were reached by no
workflow, bin/idp-ci rung or pytest wrapper. Each now runs here, and an empty run is a failure.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

NODE_SUITES = {
    # package dir: minimum passing tests (raise it when a falsifier is added; never lower it)
    "platform/public-sites-edge": 11,
    "platform/prospector": 1,
    # Mum's Concierge edge responder (I-9220): its .ts suite landed with no runner (idp#9137).
    "platform/concierge-edge": 6,
}
# forge/tests is bound by the Forge export lane (#8410), which also repairs the two guards that
# rotted on main while nothing ran them (FakeModel writes no tokenizer.json).
# bin/tests: the Cloudflare bootstrap falsifiers. No job ran them; 5 of 14 cases were red on main
# against the I-8455 scoped-R2 contract (idp#9137) until this lane bound them.
PY_SUITES: dict[str, int] = {"bin/tests": 9}


@pytest.mark.parametrize("pkg,minimum", sorted(NODE_SUITES.items()))
def test_node_suite_passes(pkg: str, minimum: int) -> None:
    if not shutil.which("node"):
        pytest.fail("BLIND: node is not installed, so the suite cannot run")
    files = sorted(
        str(p.relative_to(ROOT / pkg))
        for pattern in ("*.test.mjs", "*.test.ts")
        for p in (ROOT / pkg / "test").glob(pattern)
    )
    assert files, f"{pkg} has no test/*.test.mjs or test/*.test.ts to run"
    # A .ts suite needs type stripping: a no-op where Node already strips by default, and
    # required on Node 22.6-22.17. A Node without it fails here, never skips.
    strip = (
        ["--experimental-strip-types"] if any(f.endswith(".ts") for f in files) else []
    )
    out = subprocess.run(  # noqa: S603
        ["node", *strip, "--test", *files],  # noqa: S607
        cwd=ROOT / pkg,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    ).stdout
    passed = int((re.search(r"^# pass (\d+)$", out, re.M) or [0, 0])[1])
    failed = int((re.search(r"^# fail (\d+)$", out, re.M) or [0, -1])[1])
    assert failed == 0, f"{pkg}: {failed} failed\n{out[-2000:]}"
    assert passed >= minimum, f"{pkg}: only {passed} of at least {minimum} ran"


@pytest.mark.parametrize("suite,minimum", sorted(PY_SUITES.items()))
def test_python_suite_passes(suite: str, minimum: int) -> None:
    out = subprocess.run(  # noqa: S603
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            "-o",
            "addopts=",
            suite,
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    ).stdout
    tail = out.strip().splitlines()[-1] if out.strip() else ""
    passed = int((re.search(r"(\d+) passed", tail) or [0, 0])[1])
    assert "failed" not in tail and "error" not in tail, (
        f"{suite}: {tail}\n{out[-2000:]}"
    )
    assert passed >= minimum, (
        f"{suite}: only {passed} of at least {minimum} ran: {tail}"
    )
