"""2026-11-30: main went red on a tree the landing gate had passed (#8864).

The rust rung JUDGES every platform/*/Cargo.toml but was TRIGGERED only by platform/dx,
platform/intercloud and bin/idp-ci -- two of which hold no crate any more. c4150db (2026-11-28) made
the root Cargo.toml a [workspace]; it touched none of the trigger paths, so every scoped queue run
said "no Rust change", and main's full sweep failed three crates nobody had touched. A scoped rung
equals the full rung only if its trigger covers every input of what it judges.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# The exact paths c4150db changed (git diff --name-only c4150db~1 c4150db, first eight).
INCIDENT_DIFF = [
    "Cargo.lock",
    "Cargo.toml",
    "catalog/estate-capability-registry.json",
    "catalog/issue-classes.json",
    "catalog/optimus-metrics.json",
    "crates/meridian-gate/Cargo.toml",
    "crates/meridian-gate/src/main.rs",
    "crates/mitp-core/Cargo.toml",
]


def triggers() -> list[str]:
    env = {**os.environ, "IDP_CI_PRINT_RUST_TRIGGERS": "1"}
    out = subprocess.run(
        ["bash", str(ROOT / "bin" / "idp-ci")],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    ).stdout
    return [line for line in out.splitlines() if line]


def fires(diff: list[str], trig: list[str]) -> bool:
    # bin/idp-ci touched(): a changed path matches a trigger by prefix (grep "^$p").
    return any(path.startswith(t) for t in trig for path in diff)


def test_every_crate_the_rung_judges_is_a_trigger():
    trig = triggers()
    crates = sorted(
        p.parent.relative_to(ROOT).as_posix() + "/"
        for p in (ROOT / "platform").glob("*/Cargo.toml")
    )
    assert crates, "the rung judges no crate: discovery is broken"
    missing = [c for c in crates if c not in trig]
    assert missing == [], f"judged but never triggered: {missing}"


def test_everything_cargo_reads_above_a_crate_is_a_trigger():
    trig = triggers()
    for path in (
        "Cargo.toml",
        "Cargo.lock",
        "rust-toolchain.toml",
        ".cargo/",
        "platform/Cargo.toml",
    ):
        assert path in trig, path


def test_the_change_that_broke_main_now_triggers_the_rung():
    assert fires(INCIDENT_DIFF, triggers())
    assert not fires(
        INCIDENT_DIFF, ["platform/dx", "platform/intercloud", "bin/idp-ci"]
    ), "the old trigger set must reproduce the miss, or this test proves nothing"


def test_scoping_still_skips_a_change_with_no_rust_input():
    assert not fires(
        ["docs/agents/coordination.md", "tests/test_pin_open.py"], triggers()
    )


def test_the_trigger_runs_on_the_macs_bash_3_2():
    """bin/idp-ci runs on macOS bash 3.2.57: no mapfile/readarray (bash 4 builtins), so the
    rung reads its trigger as a word list. Falsifier: a mapfile there makes the Mac's trigger
    list empty, and an empty "${a[@]}" under set -u aborts the whole gate."""
    src = (ROOT / "bin" / "idp-ci").read_text()
    assert "mapfile " not in src and "readarray " not in src
    assert "touched $_rust_triggers" in src
