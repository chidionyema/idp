"""The contract for the estate's pi harness: one source of truth, one installed copy.

WHAT THIS IS. pi loads its extensions from ``~/.pi/agent/extensions``. Until now those files
were copied there by hand, so the running harness could be months behind ``origin/main`` and
nothing could say so. This module is the mapping that turns "the harness IS main" into a
checkable claim: every tracked extension source has exactly one installed path, and the two
sides are compared by the sha256 of their bytes.

THE MAPPING (four lines, no magic):

    extensions/<rel>                              -> <pi home>/<rel>
    platform/estate/pi/<rel>                      -> <pi home>/<rel>
    platform/estate/memory/extensions/<rel>       -> <pi home>/<rel>
    platform/estate/memory/pi-estate-memory.ts    -> <pi home>/estate-memory.ts

The last line is the estate's one rename: the memory runtime installs its hook as
``estate-memory.ts`` so pi's loader sees a ``.ts`` file carrying the runtime's own name. Every
other source keeps its path under the harness root.

WHY THE HARNESS ROOT IS NOT A REPO. The installed files are runtime state, not source. Some of
them are symlinks into ``~/.estate/memory`` (the memory runtime's own tree), and the sync writes
through those symlinks so the link keeps pointing at the same bytes. The verifier compares the
bytes the link resolves to, never the link itself.

WHAT IS NOT AN EXTENSION. ``README.md`` and ``tsconfig.json`` at the harness root are pi's own
scaffolding, and ``node_modules`` is the loader's business; none of them is an extension, so
none of them is drift. Everything else under the root is either an extension the repo owns or a
file nobody claimed -- and an unclaimed file is exactly the drift this contract exists to
surface (a copy of an extension that no longer exists in the repo is a second copy of a layer,
and the estate deletes those in the same change).
"""

from __future__ import annotations

import hashlib
import os
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

# repo prefix -> installed relative prefix. The empty installed prefix means "keep the rest".
SOURCE_ROOTS: tuple[tuple[str, str], ...] = (
    ("extensions", ""),
    ("platform/estate/pi", ""),
    ("platform/estate/memory/extensions", ""),
)

# The one renamed source.
RENAMED: dict[str, str] = {
    "platform/estate/memory/pi-estate-memory.ts": "estate-memory.ts",
}

# Files at the harness root that are pi's scaffolding, not extensions.
ROOT_IGNORES: frozenset[str] = frozenset({"README.md", "tsconfig.json", ".DS_Store"})

# Directories never walked when inventorying the harness.
SKIP_DIRS: frozenset[str] = frozenset({"node_modules", ".git", ".cache"})


class HarnessError(RuntimeError):
    """The contract could not be evaluated (no repo, no ref, unreadable tree)."""


def installed_rel(repo_path: str) -> str | None:
    """The harness-relative path for a tracked repo path, or None when it is not an extension."""
    if repo_path in RENAMED:
        return RENAMED[repo_path]
    for prefix, _ in SOURCE_ROOTS:
        if repo_path.startswith(prefix + "/"):
            return repo_path[len(prefix) + 1 :]
    return None


def repo_sources(tree_paths: list[str]) -> dict[str, str]:
    """Map installed-relative path -> repo path for every tracked extension source."""
    out: dict[str, str] = {}
    for path in tree_paths:
        rel = installed_rel(path)
        if rel is None:
            continue
        out[rel] = path
    return out


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str | None:
    try:
        return sha256_bytes(path.read_bytes())
    except (OSError, ValueError):
        return None


def git(repo: str, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", repo, *args], capture_output=True, text=True, timeout=120
    )
    if proc.returncode != 0:
        raise HarnessError(
            "git %s failed in %s: %s"
            % (" ".join(args), repo, proc.stderr.strip()[:300])
        )
    return proc.stdout


def tree_paths(repo: str, ref: str) -> list[str]:
    out = git(repo, "ls-tree", "-r", "--name-only", ref)
    return [line for line in out.splitlines() if line]


def blob(repo: str, ref: str, path: str) -> bytes:
    proc = subprocess.run(
        ["git", "-C", repo, "show", "%s:%s" % (ref, path)],
        capture_output=True,
        timeout=120,
    )
    if proc.returncode != 0:
        raise HarnessError("cannot read %s:%s" % (ref, path))
    return proc.stdout


def installed_inventory(pi_home: Path) -> dict[str, Path]:
    """Every extension-shaped file under the harness root, keyed by harness-relative path."""
    inventory: dict[str, Path] = {}
    if not pi_home.is_dir():
        return inventory

    def walk(base: Path, prefix: str) -> None:
        try:
            entries = sorted(os.scandir(base), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            name = entry.name
            if name.startswith("."):
                continue
            path = Path(entry.path)
            if prefix == "" and name in ROOT_IGNORES:
                continue
            rel = "%s/%s" % (prefix, name) if prefix else name
            try:
                is_dir = entry.is_dir(follow_symlinks=True)
                is_file = entry.is_file(follow_symlinks=True)
            except OSError:
                continue
            if is_dir:
                if name in SKIP_DIRS:
                    continue
                walk(path, rel)
            elif is_file:
                inventory[rel] = path

    walk(pi_home, "")
    return inventory


@dataclass
class Drift:
    """The difference between the repo's extensions and the installed harness."""

    missing: list[tuple[str, str]] = field(
        default_factory=list
    )  # (repo path, installed rel)
    modified: list[tuple[str, str]] = field(default_factory=list)
    unmanaged: list[str] = field(default_factory=list)
    matched: int = 0

    @property
    def total(self) -> int:
        return len(self.missing) + len(self.modified) + len(self.unmanaged)

    @property
    def clean(self) -> bool:
        return self.total == 0

    def as_dict(self) -> dict:
        return {
            "missing": [{"repo": r, "installed": i} for r, i in self.missing],
            "modified": [{"repo": r, "installed": i} for r, i in self.modified],
            "unmanaged": list(self.unmanaged),
            "matched": self.matched,
            "total": self.total,
        }


def compare(repo: str, ref: str, pi_home: Path) -> Drift:
    """Compare the tracked extensions at ``ref`` with the installed harness, byte for byte."""
    sources = repo_sources(tree_paths(repo, ref))
    inventory = installed_inventory(pi_home)
    drift = Drift()

    for rel, repo_path in sorted(sources.items()):
        target = inventory.get(rel)
        if target is None:
            drift.missing.append((repo_path, rel))
            continue
        want = sha256_bytes(blob(repo, ref, repo_path))
        have = sha256_file(target)
        if have != want:
            drift.modified.append((repo_path, rel))
        else:
            drift.matched += 1

    for rel in sorted(inventory):
        if rel not in sources:
            drift.unmanaged.append(rel)
    return drift


@dataclass
class Action:
    kind: str  # install | prune
    path: str
    detail: str = ""


def sync(
    repo: str, ref: str, pi_home: Path, prune: bool = True, dry_run: bool = False
) -> list[Action]:
    """Install every tracked extension into the harness and (optionally) prune the unowned ones.

    Writes go through symlinks on purpose: the harness links some extensions into
    ``~/.estate/memory``, and the bytes must land there for the link to stay meaningful.
    """
    sources = repo_sources(tree_paths(repo, ref))
    inventory = installed_inventory(pi_home)
    actions: list[Action] = []

    for rel, repo_path in sorted(sources.items()):
        data = blob(repo, ref, repo_path)
        target = pi_home / rel
        current = inventory.get(rel)
        if current is not None and current.read_bytes() == data:
            continue
        actions.append(Action("install", rel, repo_path))
        if dry_run:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, 0o644)

    if prune:
        for rel in sorted(inventory):
            if rel in sources:
                continue
            actions.append(Action("prune", rel, "not tracked at %s" % ref))
            if dry_run:
                continue
            victim = inventory[rel]
            victim.unlink(missing_ok=True)
            # Remove the directory when the prune emptied it; a bare directory in the harness
            # is still a thing pi tries to load.
            parent = victim.parent
            while parent != pi_home and parent.is_dir():
                try:
                    parent.rmdir()
                except OSError:
                    break
                parent = parent.parent
    return actions
