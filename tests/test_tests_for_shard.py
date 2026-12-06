"""The blanket suite is split into deterministic shares (d278826: one runner no longer finished it).

TESTS_FOR_SHARD=I/N keeps the files whose cksum(path) % N + 1 is I. The shares must be disjoint,
must add up to the whole selection, and ci.yml must run every one of them.
"""

import os
import pathlib
import re
import subprocess

import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin" / "idp-tests-for"
WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"


def selection(shard):
    env = {**os.environ, "TESTS_FOR_ALL": "1", "TESTS_FOR_SHARD": shard}
    r = subprocess.run(
        [str(SCRIPT), "--base", "HEAD", "--list"],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=90,
    )
    assert r.returncode == 0, r.stderr
    return {ln for ln in r.stdout.splitlines() if re.match(r"(tests|sovereign)/", ln)}


def test_the_shares_are_disjoint_and_add_up_to_the_whole_selection():
    whole = selection("all")
    shares = [selection(f"{i}/3") for i in (1, 2, 3)]
    assert len(whole) > 100, "the selection is blind"
    assert set().union(*shares) == whole
    assert sum(len(s) for s in shares) == len(whole), "a file is in two shares"
    assert all(shares), "an empty share is a runner doing nothing"


def test_a_malformed_shard_is_refused_not_run_whole():
    for bad in ("0/3", "4/3", "1/0", "x", "1-3"):
        env = {**os.environ, "TESTS_FOR_ALL": "1", "TESTS_FOR_SHARD": bad}
        r = subprocess.run(
            [str(SCRIPT), "--base", "HEAD", "--list"],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=90,
        )
        assert r.returncode == 2, (bad, r.returncode)


def test_ci_runs_every_share_and_hands_the_matrix_value_to_the_script():
    wf = yaml.safe_load(WORKFLOW.read_text())
    include = wf["jobs"]["bdd-suites"]["strategy"]["matrix"]["include"]
    shards = {m["shard"] for m in include if m["suite"] == "tests"}
    assert shards == {"1/3", "2/3", "3/3"}
    assert "TESTS_FOR_SHARD: ${{ matrix.shard }}" in WORKFLOW.read_text()
