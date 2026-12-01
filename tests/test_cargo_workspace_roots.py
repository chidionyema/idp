"""Every Cargo package on main must belong to the workspace Cargo will pick for it (idp#8948).

On 2026-11-28, c4150dbfb (#8744) added a repo-root Cargo.toml declaring a workspace with two
members. Cargo makes the nearest ancestor workspace that does not exclude a package its owner, so
nine standalone crates that had no `[workspace]` of their own were refused with
"current package believes it's in a workspace when it's not", and offline-gate went red on main.
No check made #8744 prove that the crates it did not list still build. This is that check.
"""

from __future__ import annotations

import fnmatch
import subprocess
import tomllib
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]


def _workspace_owner(
    rel: PurePosixPath, manifests: dict[PurePosixPath, dict]
) -> PurePosixPath | None:
    """Return the directory of the workspace Cargo picks for the package at `rel` (a directory).

    Mirrors Cargo's search: the package's own manifest first, then each ancestor whose manifest
    has a `[workspace]` table and does not list the package under `exclude`.
    """
    own = manifests[rel]
    if "workspace" in own:
        return rel
    if isinstance(own.get("package"), dict) and "workspace" in own["package"]:
        return rel / own["package"]["workspace"]
    for parent in rel.parents:
        ws = manifests.get(parent, {}).get("workspace")
        if ws is None:
            continue
        sub = rel.relative_to(parent).as_posix()
        if any(
            sub == e or sub.startswith(e.rstrip("/") + "/")
            for e in ws.get("exclude", [])
        ):
            continue
        return parent
    return None


def orphans(manifests: dict[PurePosixPath, dict]) -> list[str]:
    """Packages whose chosen workspace neither is their own nor lists them as a member."""
    bad = []
    for rel, doc in sorted(manifests.items()):
        if "package" not in doc:
            continue
        owner = _workspace_owner(rel, manifests)
        if owner is None or owner == rel:
            continue
        sub = rel.relative_to(owner).as_posix()
        members = manifests.get(owner, {}).get("workspace", {}).get("members", [])
        if not any(fnmatch.fnmatchcase(sub, m.rstrip("/")) for m in members):
            bad.append(
                f"{rel.as_posix() or '.'} is swallowed by the workspace at {owner.as_posix() or '.'}"
            )
    return bad


def _load(tree: Path, paths: list[str]) -> dict[PurePosixPath, dict]:
    return {
        PurePosixPath(p).parent: tomllib.loads((tree / p).read_text()) for p in paths
    }


def test_every_cargo_package_on_main_belongs_to_its_workspace() -> None:
    listed = subprocess.run(  # noqa: S603 - fixed argv, no shell string
        ["git", "-C", str(ROOT), "ls-files", "--", "Cargo.toml", "*/Cargo.toml"],
        capture_output=True,
        text=True,
        check=True,
        timeout=20,
    ).stdout.split()
    assert listed, "git ls-files found no Cargo.toml, so this check would judge nothing"
    assert orphans(_load(ROOT, listed)) == []


def test_the_check_rejects_a_root_workspace_that_swallows_a_crate(
    tmp_path: Path,
) -> None:
    """Falsifier: the exact shape #8744 shipped must be refused, and each honest fix accepted."""
    (tmp_path / "crates/a").mkdir(parents=True)
    (tmp_path / "platform/b").mkdir(parents=True)
    (tmp_path / "Cargo.toml").write_text('[workspace]\nmembers = ["crates/*"]\n')
    (tmp_path / "crates/a/Cargo.toml").write_text('[package]\nname = "a"\n')
    b = tmp_path / "platform/b/Cargo.toml"
    paths = ["Cargo.toml", "crates/a/Cargo.toml", "platform/b/Cargo.toml"]

    b.write_text('[package]\nname = "b"\n')
    assert orphans(_load(tmp_path, paths)) == [
        "platform/b is swallowed by the workspace at ."
    ]

    b.write_text('[package]\nname = "b"\n\n[workspace]\n')
    assert orphans(_load(tmp_path, paths)) == []

    b.write_text('[package]\nname = "b"\n')
    (tmp_path / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/*"]\nexclude = ["platform/b"]\n'
    )
    assert orphans(_load(tmp_path, paths)) == []
