"""Every Cargo manifest in the repository must belong to an explicit Cargo workspace home.

idp#9160: root Cargo.toml declares a workspace (crates/mitp-core, crates/meridian-gate).
Any standalone crate below the repository root that neither joins a workspace, declares its
own `[workspace]` table, nor appears in root `[workspace].exclude` is captured by the root
workspace and fails `cargo` with:
    error: current package believes it's in a workspace when it's not

This gate enforces the invariant statically across every Cargo.toml in the tree (with a
known-bad falsifier) and verifies `cargo locate-project --workspace` when cargo is installed.
"""

from __future__ import annotations

import fnmatch
import os
import shutil
import subprocess
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python < 3.11 laptop fallback
    import tomli as tomllib  # type: ignore[no-redef]

REPO = Path(__file__).resolve().parents[1]
SKIP_PARTS = {".git", "target", "node_modules", ".venv", "__pycache__"}


def _iter_manifests(repo_root: Path) -> list[Path]:
    found: list[Path] = []
    for path in repo_root.rglob("Cargo.toml"):
        rel = path.relative_to(repo_root)
        if any(part in SKIP_PARTS for part in rel.parts):
            continue
        found.append(rel)
    return sorted(found)


def _expand_member_patterns(
    ws_dir: Path, patterns: list[str], all_dirs: set[str]
) -> set[str]:
    matched: set[str] = set()
    prefix = "" if ws_dir.as_posix() == "." else ws_dir.as_posix() + "/"
    for pat in patterns:
        full_pat = prefix + pat.strip("/")
        for candidate in all_dirs:
            if candidate == full_pat or fnmatch.fnmatch(candidate, full_pat):
                matched.add(candidate)
    return matched


def find_unowned_manifests(repo_root: Path) -> list[str]:
    root_manifest = repo_root / "Cargo.toml"
    root_doc = tomllib.loads(root_manifest.read_text(encoding="utf-8"))
    root_ws = root_doc.get("workspace") or {}

    manifests = _iter_manifests(repo_root)
    manifest_dirs = {
        "." if m.parent.as_posix() == "." else m.parent.as_posix() for m in manifests
    }

    root_members = _expand_member_patterns(
        Path("."), list(root_ws.get("members") or []), manifest_dirs
    )
    root_excludes = [p.strip("/") for p in (root_ws.get("exclude") or []) if p]

    subworkspace_roots: set[str] = set()
    subworkspace_members: set[str] = set()

    for rel_manifest in manifests:
        if rel_manifest.as_posix() == "Cargo.toml":
            continue
        doc = tomllib.loads((repo_root / rel_manifest).read_text(encoding="utf-8"))
        if "workspace" in doc:
            rel_dir = rel_manifest.parent.as_posix()
            subworkspace_roots.add(rel_dir)
            ws_members = list((doc.get("workspace") or {}).get("members") or [])
            subworkspace_members |= _expand_member_patterns(
                rel_manifest.parent, ws_members, manifest_dirs
            )

    unowned: list[str] = []
    for rel_manifest in manifests:
        if rel_manifest.as_posix() == "Cargo.toml":
            continue
        rel_dir = rel_manifest.parent.as_posix()
        if (
            rel_dir in root_members
            or rel_dir in subworkspace_roots
            or rel_dir in subworkspace_members
            or any(
                rel_dir == ex or rel_dir.startswith(ex + "/") for ex in root_excludes
            )
        ):
            continue
        unowned.append(rel_manifest.as_posix())
    return unowned


def _is_sparse_checkout(repo_root: Path) -> bool:
    proc = subprocess.run(  # noqa: S603 - fixed argv
        ["git", "-C", str(repo_root), "config", "--bool", "core.sparseCheckout"],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode == 0 and proc.stdout.strip() == "true"


def test_every_cargo_manifest_has_explicit_workspace_home() -> None:
    assert find_unowned_manifests(REPO) == []

    if not _is_sparse_checkout(REPO):
        root_doc = tomllib.loads((REPO / "Cargo.toml").read_text(encoding="utf-8"))
        root_ws = root_doc.get("workspace") or {}
        for entry in list(root_ws.get("members") or []) + list(
            root_ws.get("exclude") or []
        ):
            assert (REPO / entry / "Cargo.toml").is_file(), (
                f"Root Cargo.toml lists missing crate {entry!r}"
            )


def test_falsifier_unexcluded_standalone_crate_is_rejected(tmp_path: Path) -> None:
    (tmp_path / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/a"]\nexclude = ["crates/b"]\nresolver = "2"\n',
        encoding="utf-8",
    )
    for rel in ("crates/a", "crates/b", "platform/rogue"):
        d = tmp_path / rel
        d.mkdir(parents=True)
        (d / "Cargo.toml").write_text(
            f'[package]\nname = "{Path(rel).name}"\nversion = "0.1.0"\nedition = "2021"\n',
            encoding="utf-8",
        )
    sub = tmp_path / "sub"
    (sub / "crates" / "c").mkdir(parents=True)
    (sub / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n',
        encoding="utf-8",
    )
    (sub / "crates" / "c" / "Cargo.toml").write_text(
        '[package]\nname = "c"\nversion = "0.1.0"\nedition = "2021"\n',
        encoding="utf-8",
    )

    assert find_unowned_manifests(tmp_path) == ["platform/rogue/Cargo.toml"]

    (tmp_path / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/a"]\nexclude = ["crates/b", "platform/rogue"]\nresolver = "2"\n',
        encoding="utf-8",
    )
    assert find_unowned_manifests(tmp_path) == []


def test_cargo_locate_project_resolves_standalone_and_root_members() -> None:
    cargo_bin = shutil.which("cargo")
    if cargo_bin is None:
        return

    root_doc = tomllib.loads((REPO / "Cargo.toml").read_text(encoding="utf-8"))
    root_ws = root_doc.get("workspace") or {}
    root_manifest = (REPO / "Cargo.toml").resolve()
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "RUSTUP_TOOLCHAIN": os.environ.get("RUSTUP_TOOLCHAIN", "stable"),
    }

    for member in root_ws.get("members") or []:
        crate_dir = REPO / member
        if not (crate_dir / "Cargo.toml").is_file():
            continue
        res = subprocess.run(  # noqa: S603 - fixed argv
            [cargo_bin, "locate-project", "--workspace", "--message-format", "plain"],
            cwd=crate_dir,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            env=env,
        )
        assert res.returncode == 0, f"{member}: {res.stderr}"
        assert Path(res.stdout.strip()).resolve() == root_manifest

    for excluded in root_ws.get("exclude") or []:
        crate_dir = REPO / excluded
        if not (crate_dir / "Cargo.toml").is_file():
            continue
        res = subprocess.run(  # noqa: S603 - fixed argv
            [cargo_bin, "locate-project", "--workspace", "--message-format", "plain"],
            cwd=crate_dir,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            env=env,
        )
        assert res.returncode == 0, f"{excluded}: {res.stderr}"
        assert (
            Path(res.stdout.strip()).resolve() == (crate_dir / "Cargo.toml").resolve()
        )
