"""The cloud runtime names no Mac-only path or mechanism (idp#8061: the MacBook is a thin client).

A workload that reads `/Users/...`, `~/.estate`, or drives `launchctl` only works while the
founder's laptop is on, which is the failure #8061 exists to end. This guard holds the cloud side
of that line statically, on every lane: CI runs every cheap test unconditionally
(bin/idp-tests-for), so a manifest change that reintroduces a Mac dependency goes red at once.

Scope is what actually runs off the Mac:
  * clusters/**                     -- the Flux-applied cluster tree
  * platform/router-edge/**         -- the Zone B Cloudflare router (node_modules excluded)
  * every platform/**/*.y*ml whose document is a workload (Deployment, StatefulSet, DaemonSet,
    CronJob, Job)

Measured on main 534b4c213 (2026-11-28): 0 non-comment hits across that scope, so this ships
strict rather than as a ratchet. Comment lines are not code and are skipped: the two raw hits
were comments explaining *why* a workload left the Mac.

Out of scope on purpose:
  * 127.0.0.1 -- in-pod loopback between containers is legitimate in Kubernetes.
  * .github/workflows -- `$HOME/.estate` there is the ephemeral Linux runner's own home.

Distilled from the Downloads kit meridian-greenlane-6stage-code-20261124-v1
(greenlane/mac_extinction_and_canary.py), narrowed so it cannot refuse correct code.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

MAC_ONLY = (
    "/Users/",
    "~/.estate",
    "$HOME/.estate",
    "${HOME}/.estate",
    "launchctl",
    "LaunchAgents",
    "LaunchDaemons",
    "trycloudflare.com",
)

WORKLOAD = re.compile(
    r"^kind:\s*(Deployment|StatefulSet|DaemonSet|CronJob|Job)\s*$", re.MULTILINE
)
COMMENT = ("#", "//", "/*", "*")


def _text_files(root: Path):
    for path in sorted(root.rglob("*")):
        if path.is_file() and "node_modules" not in path.parts:
            yield path


def cloud_runtime_files(repo: Path) -> list[Path]:
    files: list[Path] = []
    for tree in ("clusters", "platform/router-edge"):
        base = repo / tree
        if base.is_dir():
            files.extend(_text_files(base))
    platform = repo / "platform"
    if platform.is_dir():
        for path in sorted(platform.rglob("*.y*ml")):
            if "router-edge" in path.parts or "node_modules" in path.parts:
                continue
            try:
                if WORKLOAD.search(path.read_text(encoding="utf-8", errors="replace")):
                    files.append(path)
            except OSError:
                continue
    return files


def mac_dependencies(text: str) -> list[tuple[int, str]]:
    """(line number, literal) for every non-comment line naming a Mac-only path or mechanism."""
    hits = []
    for number, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith(COMMENT):
            continue
        for literal in MAC_ONLY:
            if literal in line:
                hits.append((number, literal))
    return hits


def test_scope_is_not_empty() -> None:
    """A guard over zero files passes forever; that is a gate that cannot fail (R1)."""
    files = cloud_runtime_files(REPO)
    assert len(files) >= 50, f"cloud runtime scope shrank to {len(files)} files"


def test_cloud_runtime_names_no_mac_only_path_or_mechanism() -> None:
    violations = []
    for path in cloud_runtime_files(REPO):
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        for number, literal in mac_dependencies(text):
            violations.append(f"{path.relative_to(REPO)}:{number} names {literal!r}")
    assert not violations, (
        "the cloud runtime depends on the Mac (idp#8061):\n  " + "\n  ".join(violations)
    )


def test_falsifier_a_mac_path_in_a_workload_is_refused() -> None:
    bad = (
        "kind: Deployment\n"
        "spec:\n"
        "  template:\n"
        "    spec:\n"
        "      containers:\n"
        "        - command: [launchctl, kickstart, gui/501/ai.estate.x]\n"
        "          volumeMounts: [{mountPath: /Users/founder/.estate}]\n"
    )
    assert mac_dependencies(bad) == [(6, "launchctl"), (7, "/Users/")]


def test_falsifier_comments_and_loopback_are_accepted() -> None:
    good = (
        "# moved off the Mac: ~/.estate/healthchecks no longer read here\n"
        "  // launchctl was the old trigger\n"
        "        - args: [--listen, 127.0.0.1:8080]\n"
    )
    assert mac_dependencies(good) == []
