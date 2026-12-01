# tests-for: always
"""idp#7771: deterministic work is the machine's, never an agent's hand-work.

Founder, 2026-11-30: "why manually formatting ruff ... would Google or Anthropic be doing this?"
Measured that day: an agent hand-fetched the pinned ruff, hand-formatted, and hand-regenerated
two committed files to get one lane through its gates, because the commit-time fixer refused a
node whose ruff was another version. Three invariants close the class:

1. the pinned tool is provisioned by checksum, by bin/estate-tool, from the one pin;
2. every committed derived file is registered with its generator in
   catalog/deterministic-fixes.json, and bin/idp-ci --fix regenerates it at commit time;
3. refusals that print a command for an agent to run may only fall: a new gate ships with its
   fixer, so no new class of hand-work enters the estate.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG = json.loads((ROOT / "catalog" / "deterministic-fixes.json").read_text())
SCOPES = ("bin", ".githooks", "greenlane", "platform/estate/gates")
PRINT_THE_FIX = re.compile(
    r"(echo|say|fail|blind|print|refuse|die|warn|>&2|f\").*\b(fix|run|then run|re-run|regenerate with)"
    r":? +`?(bin/[A-Za-z0-9_.-]+|ruff [a-z]+|python3 bin/[A-Za-z0-9_.-]+)"
)


def _print_the_fix_sites() -> list[str]:
    files = subprocess.run(
        ["git", "ls-files", "--", *SCOPES],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    sites = []
    for f in files:
        try:
            lines = (ROOT / f).read_text(errors="strict").splitlines()
        except (OSError, UnicodeDecodeError):
            continue
        for n, line in enumerate(lines, 1):
            if line.lstrip().startswith("#"):
                continue
            if PRINT_THE_FIX.search(line):
                sites.append(f"{f}:{n}")
    return sites


def test_refusals_that_hand_an_agent_a_command_only_ever_fall():
    sites = _print_the_fix_sites()
    ceiling = CATALOG["print_the_fix_ceiling"]["count"]
    assert len(sites) <= ceiling, (
        f"{len(sites)} refusals print a command for an agent to run (ceiling {ceiling}). "
        "A gate that can compute its fix applies it: register it in "
        "catalog/deterministic-fixes.json and have bin/idp-ci --fix run it. New: "
        f"{sites[-5:]}"
    )


def test_every_derived_file_is_registered_with_a_generator_that_exists():
    for e in CATALOG["derived"]:
        assert (ROOT / e["path"]).is_file(), e
        script = (
            e["generator"].split()[1]
            if e["generator"].startswith("python3")
            else e["generator"].split()[0]
        )
        assert (ROOT / script).is_file(), e
        assert e["triggers"], e


def test_the_commit_time_fixer_reads_the_catalog_and_the_one_pin():
    ci = (ROOT / "bin" / "idp-ci").read_text()
    assert "catalog/deterministic-fixes.json" in ci and 'bin/estate-tool" ruff' in ci
    assert '!= "ruff 0.15.18"' not in ci, (
        "the version comes from greenlane/ferrari.py alone"
    )
    hook = (ROOT / ".githooks" / "pre-commit").read_text()
    assert 'bin/idp-ci" --fix' in hook


def _release(tmp: Path, version: str, good_sum: bool, answers: str = "") -> str:
    rel = tmp / "rel" / version
    rel.mkdir(parents=True)
    stage = tmp / "stage" / "ruff-x"
    stage.mkdir(parents=True)
    fake = stage / "ruff"
    fake.write_text(f'#!/bin/sh\necho "ruff {answers or version}"\n')
    fake.chmod(0o755)
    triple = {
        ("Linux", "x86_64"): "x86_64-unknown-linux-gnu",
        ("Linux", "aarch64"): "aarch64-unknown-linux-gnu",
        ("Darwin", "arm64"): "aarch64-apple-darwin",
        ("Darwin", "x86_64"): "x86_64-apple-darwin",
    }[(os.uname().sysname, os.uname().machine)]
    asset = rel / f"ruff-{triple}.tar.gz"
    with tarfile.open(asset, "w:gz") as t:
        t.add(stage, arcname="ruff-x")
    digest = hashlib.sha256(asset.read_bytes()).hexdigest() if good_sum else "0" * 64
    (rel / f"ruff-{triple}.tar.gz.sha256").write_text(
        f"{digest}  ruff-{triple}.tar.gz\n"
    )
    return f"file://{tmp / 'rel'}"


def _pin() -> str:
    m = re.search(
        r'^TRUSTED_RUFF_VERSION = "([0-9.]+)"',
        (ROOT / "greenlane/ferrari.py").read_text(),
        re.M,
    )
    return m.group(1)


def _tool(tmp: Path, releases: str) -> subprocess.CompletedProcess:
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(tmp),
        "ESTATE_TOOLS": str(tmp / "cache"),
        "ESTATE_TOOL_RELEASES": releases,
    }
    return subprocess.run(
        [str(ROOT / "bin/estate-tool"), "ruff"], env=env, capture_output=True, text=True
    )


def test_the_pinned_tool_is_provisioned_by_checksum_and_cached(tmp_path):
    pin = _pin()
    r = _tool(tmp_path, _release(tmp_path, pin, good_sum=True))
    assert r.returncode == 0, r.stderr
    path = r.stdout.strip()
    assert path == str(tmp_path / "cache" / f"ruff-{pin}" / "ruff")
    assert (
        subprocess.run(
            [path, "--version"], capture_output=True, text=True
        ).stdout.strip()
        == f"ruff {pin}"
    )
    again = _tool(tmp_path, "file:///nonexistent")
    assert again.returncode == 0 and again.stdout.strip() == path, (
        "the cache answers without the network"
    )


def test_a_checksum_mismatch_is_refused_and_nothing_is_installed(tmp_path):
    r = _tool(tmp_path, _release(tmp_path, _pin(), good_sum=False))
    assert r.returncode == 2 and "checksum mismatch" in r.stderr
    assert not (tmp_path / "cache").exists() or not any(
        (tmp_path / "cache").rglob("ruff")
    )


def test_an_archive_answering_another_version_is_refused(tmp_path):
    r = _tool(tmp_path, _release(tmp_path, _pin(), good_sum=True, answers="0.0.1"))
    assert r.returncode == 2 and "does not answer ruff" in r.stderr
    assert (
        not any((tmp_path / "cache").rglob("ruff"))
        if (tmp_path / "cache").exists()
        else True
    )
