"""estate-converge prunes to at most five releases, current always one of them (2026-11-30).

created_at has one-second resolution, so releases cut in the same second tie; the old rule,
"newest five, plus current", kept SIX whenever current was not among the five -- measured on a
fast runner as test_prune_keeps_at_most_five_releases_and_current "assert 6 == 5". This drives
the same rule deterministically: current is the OLDEST release (a rollback is exactly this).
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
from pathlib import Path

CONVERGER = (
    Path(__file__).resolve().parents[2]
    / "platform"
    / "estate"
    / "bin"
    / "estate-converge"
)


def _module():
    loader = importlib.machinery.SourceFileLoader(
        "estate_converge_prune", str(CONVERGER)
    )
    spec = importlib.util.spec_from_loader("estate_converge_prune", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _releases(tmp_path: Path, n: int) -> tuple[Path, list[Path]]:
    rel = tmp_path / "releases"
    rel.mkdir()
    made = []
    for i in range(n):
        d = rel / f"r{i}"
        d.mkdir()
        (d / ".release.json").write_text(
            json.dumps({"created_at": f"2026-11-30T16:00:0{i}Z"})
        )
        made.append(d)
    return rel, made


def _prune(tmp_path: Path, current_index: int) -> tuple[list[str], Path]:
    mod = _module()
    rel, made = _releases(tmp_path, 8)
    link = rel / "current"
    link.symlink_to(made[current_index])
    mod.releases_dir = lambda: rel
    mod.current_link = lambda: link
    mod.prune_releases()
    left = sorted(d.name for d in rel.iterdir() if d.is_dir() and not d.is_symlink())
    return left, made[current_index]


def test_an_old_current_is_kept_and_the_total_stays_five(tmp_path):
    left, current = _prune(tmp_path, 0)
    assert len(left) == 5
    assert current.name in left
    assert left == ["r0", "r4", "r5", "r6", "r7"]


def test_a_newest_current_keeps_the_newest_five(tmp_path):
    left, current = _prune(tmp_path, 7)
    assert left == ["r3", "r4", "r5", "r6", "r7"] and current.name in left
