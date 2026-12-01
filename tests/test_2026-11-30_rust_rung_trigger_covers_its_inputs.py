"""2026-11-30: main went red on a tree the landing gate had passed (#8864).

The rust rung JUDGES every platform/*/Cargo.toml but was TRIGGERED only by platform/dx,
platform/intercloud and bin/idp-ci -- two of which hold no crate any more. c4150db (2026-11-28) made
the root Cargo.toml a [workspace]; it touched none of the trigger paths, so every scoped queue run
said "no Rust change", and main's full sweep failed three crates nobody had touched. A scoped rung
equals the full rung only if its trigger covers every input of what it judges.
"""

from __future__ import annotations

import fnmatch
import os
import subprocess
import sys
import tomllib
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


def _matches(crate: str, pattern: str) -> bool:
    """Cargo glob: each path segment matches its own pattern segment, `*` never crosses a `/`."""
    parts, pats = crate.split("/"), pattern.strip("/").split("/")
    return len(parts) == len(pats) and all(
        fnmatch.fnmatchcase(a, b) for a, b in zip(parts, pats, strict=True)
    )


def _parse(path: Path) -> dict | None:
    try:
        return tomllib.loads(path.read_text())
    except (tomllib.TOMLDecodeError, OSError):
        return None


def swallowed_manifests(root: Path, manifests: list[str]) -> list[str]:
    """Manifests the ROOT [workspace] captures without owning, or that cannot be parsed.

    Cargo walks up from a crate to the nearest Cargo.toml holding a [workspace]. If that is the
    root, the crate must be listed (members), excluded (exclude), or hold a [workspace] of its
    own; otherwise cargo refuses: "current package believes it's in a workspace when it's not".
    A crate whose nearest workspace is a nested one is that workspace's business, not the root's.
    """
    top = (_parse(root / "Cargo.toml") or {}).get("workspace")
    if top is None:
        return []
    claimed = [*top.get("members", []), *top.get("exclude", [])]
    parsed = {rel: _parse(root / rel) for rel in manifests}
    swallowed = []
    for rel in sorted(manifests):
        if rel == "Cargo.toml":
            continue
        crate = rel.removesuffix("/Cargo.toml")
        own = parsed[rel]
        if own is None:
            swallowed.append(rel)
            continue
        if "workspace" in own or any(_matches(crate, p) for p in claimed):
            continue
        nearer = [
            f"{a.as_posix()}/Cargo.toml"
            for a in Path(crate).parents
            if a.as_posix() != "." and f"{a.as_posix()}/Cargo.toml" in parsed
        ]
        if any("workspace" in (parsed[n] or {}) for n in nearer):
            continue
        swallowed.append(rel)
    return swallowed


def _tree(tmp_path: Path, root_toml: str, crates: dict[str, str]) -> list[str]:
    (tmp_path / "Cargo.toml").write_text(root_toml)
    for rel, text in crates.items():
        path = tmp_path / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return list(crates)


def test_a_crate_the_root_workspace_neither_lists_nor_excludes_is_swallowed(tmp_path):
    """The falsifier for the measure: the c4150dbf shape must count, every owned shape must not."""
    manifests = _tree(
        tmp_path,
        '[workspace]\nmembers = ["crates/a"]\nexclude = ["vendor/*"]\n',
        {
            "crates/a/Cargo.toml": '[package]\nname = "a"\n',
            "vendor/x/Cargo.toml": '[package]\nname = "x"\n',
            "platform/own/Cargo.toml": '[package]\nname = "own"\n\n[workspace]\n',
            "platform/lost/Cargo.toml": '[package]\nname = "lost"\n',
            "platform/broken/Cargo.toml": "[package\n",
        },
    )
    assert swallowed_manifests(tmp_path, manifests) == [
        "platform/broken/Cargo.toml",
        "platform/lost/Cargo.toml",
    ]


def test_a_root_that_is_not_a_workspace_swallows_nothing(tmp_path):
    manifests = _tree(
        tmp_path,
        '[package]\nname = "root"\n',
        {"platform/a/Cargo.toml": '[package]\nname = "a"\n'},
    )
    assert swallowed_manifests(tmp_path, manifests) == []


def test_a_crate_under_a_nested_workspace_is_not_the_roots_to_refuse(tmp_path):
    """Measured on the real tree: nested-workspace members were counted as swallowed."""
    manifests = _tree(
        tmp_path,
        '[workspace]\nmembers = ["crates/*"]\n',
        {
            "crates/a/Cargo.toml": '[package]\nname = "a"\n',
            "crates/a/deep/Cargo.toml": '[package]\nname = "deep"\n',
            "eng/Cargo.toml": '[workspace]\nmembers = ["crates/m"]\n',
            "eng/crates/m/Cargo.toml": '[package]\nname = "m"\n',
            "lone/Cargo.toml": '[package]\nname = "lone"\n',
        },
    )
    # `crates/*` claims crates/a only (a `*` never crosses a `/`); crates/a/deep has no nearer
    # workspace, so the root swallows it; eng/crates/m belongs to eng's workspace.
    assert swallowed_manifests(tmp_path, manifests) == [
        "crates/a/deep/Cargo.toml",
        "lone/Cargo.toml",
    ]


if __name__ == "__main__" and "--optimus" in sys.argv:
    tracked = subprocess.run(  # noqa: S603, S607 -- fixed argv, read-only
        ["git", "-C", str(ROOT), "ls-files", "*Cargo.toml"],
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    ).stdout.split()
    found = [p for p in tracked if Path(p).name == "Cargo.toml"]
    print(f"optimus.idp.crate_manifests_load={len(swallowed_manifests(ROOT, found))}")
