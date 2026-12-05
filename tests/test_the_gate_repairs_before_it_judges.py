"""The gate repairs what a machine can repair before it judges.

2026-11-19: a release failed on ruff formatting and a stale registry after 86 tests
passed. The PR was discovering defects the gate could have removed. bin/idp-ci --fix is
that correction; this test fails if the repair stops happening.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
UGLY = "def add(a,b):\n    return a+b\nprint( add(1,2) )\n"
PRETTY = "def add(a, b):\n    return a + b\n\n\nprint(add(1, 2))\n"


def probe(tmp_path):
    rel = "tests/.fmt_probe_%s.py" % tmp_path.name.replace("-", "")[:8]
    f = REPO / rel
    f.write_text(UGLY)
    return rel, f


def pinned_ruff(tmp_path):
    """The pinned formatter, hermetically: reports the pin, formats with whichever ruff the test
    host has. The probe is trivial Python that every ruff 0.15+ formats alike, so the host's own
    version is no part of what this test proves (idp#8719: it was, and the test failed on any host
    whose ruff was not on the gate's restricted PATH)."""
    real = shutil.which("ruff")
    assert real, "no ruff on the test host to forward to"
    bindir = tmp_path / "pin"
    bindir.mkdir(exist_ok=True)
    stub = bindir / "ruff"
    stub.write_text(
        '#!/bin/sh\nif [ "$1" = --version ]; then echo "ruff 0.15.18"; exit 0; fi\nexec %s "$@"\n'
        % real
    )
    stub.chmod(0o755)
    return bindir


def run_fix(rel, tmp_path):
    return subprocess.run(
        ["bash", str(REPO / "bin" / "idp-ci"), "--fix"],
        cwd=REPO,
        env={
            "IDP_CI_FIX_FILES": rel,
            "PATH": "%s:/usr/bin:/bin:/usr/local/bin" % pinned_ruff(tmp_path),
        },
        capture_output=True,
        text=True,
    )


def test_unformatted_is_repaired(tmp_path):
    rel, f = probe(tmp_path)
    try:
        r = run_fix(rel, tmp_path)
        assert r.returncode == 3, r.stdout + r.stderr
        assert "fixed  ruff" in r.stdout
        assert f.read_text() == PRETTY
    finally:
        f.unlink()


def test_a_repair_is_idempotent(tmp_path):
    rel, f = probe(tmp_path)
    try:
        assert run_fix(rel, tmp_path).returncode == 3
        r2 = run_fix(rel, tmp_path)
        assert r2.returncode == 0, r2.stdout + r2.stderr
        assert "fixed  ruff" not in r2.stdout
    finally:
        f.unlink()


def stub_ruff(tmp_path, version):
    """A ruff that only reports a version: the host's formatter is the thing under test."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    stub = bindir / "ruff"
    stub.write_text(
        '#!/bin/sh\n[ "$1" = --version ] && echo "ruff %s"\nexit 0\n' % version
    )
    stub.chmod(0o755)
    return bindir


def run_fix_with(rel, bindir, **extra):
    return subprocess.run(
        ["bash", str(REPO / "bin" / "idp-ci"), "--fix"],
        cwd=REPO,
        env={
            "IDP_CI_FIX_FILES": rel,
            "PATH": "%s:/usr/bin:/bin:/usr/local/bin" % bindir,
            **extra,
        },
        capture_output=True,
        text=True,
    )


def test_a_host_with_another_ruff_defers_the_format_repair_to_the_cloud(tmp_path):
    """idp#8719: ruff 0.16.9 and no package network refused every commit touching Python."""
    rel, f = probe(tmp_path)
    try:
        r = run_fix_with(rel, stub_ruff(tmp_path, "0.16.9"))
        assert r.returncode == 0, r.stdout + r.stderr
        assert "DEFER  ruff-format" in r.stderr
        assert "0.15.18" in r.stderr
        assert f.read_text() == UGLY, "an unpinned ruff must not rewrite the file"
    finally:
        f.unlink()


def test_ci_with_another_ruff_stays_blind(tmp_path):
    rel, f = probe(tmp_path)
    try:
        r = run_fix_with(rel, stub_ruff(tmp_path, "0.16.9"), GITHUB_ACTIONS="true")
        assert r.returncode == 2, r.stdout + r.stderr
        assert "BLIND  ruff-format" in r.stderr
    finally:
        f.unlink()
