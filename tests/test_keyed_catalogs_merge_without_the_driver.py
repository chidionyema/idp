"""Two lanes that register different keys merge cleanly on GitHub, which never runs our driver.

idp#9164, measured 2026-12-03: merging #9148, #9154, #9150 and #9151 made each of the other open
PRs "dirty", because GitHub merges catalog/issue-classes.json, catalog/optimus-metrics.json and
docs/debugging-packs.json by line and every lane appended its entry to the same last lines.
bin/catalog-merge (#8615) only runs where we invoke git ourselves. So the catalogs are kept in an
order where a new entry lands at a hash-spread position, and a plain line merge of two disjoint
registrations is clean.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "t",
    "GIT_AUTHOR_EMAIL": "t@t",
    "GIT_COMMITTER_NAME": "t",
    "GIT_COMMITTER_EMAIL": "t@t",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_NOSYSTEM": "1",
}


def _driver():
    loader = importlib.machinery.SourceFileLoader(
        "catalog_merge", str(ROOT / "bin" / "catalog-merge")
    )
    spec = importlib.util.spec_from_loader("catalog_merge", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


CM = _driver()


def _git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603
        ["git", "-C", str(repo), *args],  # noqa: S607
        capture_output=True,
        text=True,
        env=GIT_ENV,
        timeout=60,
        check=False,
    )


def _gap(entries: list, key: str, ident: str) -> int:
    """How many existing entries sort before `ident`: the gap a new entry lands in."""
    return sum(CM.position(str(e[key])) < CM.position(ident) for e in entries)


def _two_keys_in_different_gaps(entries: list, key: str, stem: str) -> tuple[str, str]:
    first = f"{stem}-lane-a"
    for n in range(100):
        second = f"{stem}-lane-b{n}"
        if _gap(entries, key, first) != _gap(entries, key, second):
            return first, second
    raise AssertionError("no two probe keys fell in different gaps")


def _register(
    repo: Path, rel: str, coll: str, key: str, ident: str, appended: bool
) -> None:
    doc = json.loads((repo / rel).read_text())
    entry = dict(doc[coll][0])
    entry[key] = ident
    doc[coll].append(entry)
    if not appended:
        doc[coll] = CM.ordered(doc[coll], key)
    (repo / rel).write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")


def _merge_two_lanes(
    tmp_path: Path, appended: bool
) -> tuple[subprocess.CompletedProcess, Path]:
    repo = tmp_path / "repo"
    for rel in CM.SCHEMAS:
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, repo / rel)
    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "base")
    probes = {}
    for rel, (coll, key) in CM.SCHEMAS.items():
        entries = json.loads((ROOT / rel).read_text())[coll]
        probes[rel] = _two_keys_in_different_gaps(entries, key, Path(rel).stem)
    for lane, pick in (("a", 0), ("b", 1)):
        _git(repo, "checkout", "-q", "-b", lane, "main")
        for rel, (coll, key) in CM.SCHEMAS.items():
            _register(repo, rel, coll, key, probes[rel][pick], appended)
        _git(repo, "commit", "-qam", lane)
    _git(repo, "checkout", "-q", "a")
    # No .gitattributes and no merge driver: exactly the line merge GitHub runs.
    return _git(repo, "merge", "--no-edit", "b"), repo


def test_the_catalogs_are_in_their_canonical_order_with_unique_keys():
    for rel, (coll, key) in CM.SCHEMAS.items():
        text = (ROOT / rel).read_text(encoding="utf-8")
        doc = json.loads(text)
        idents = [str(e[key]) for e in doc[coll]]
        assert len(idents) == len(set(idents)), f"{rel} repeats a key"
        assert doc[coll] == CM.ordered(doc[coll], key), (
            f"{rel} is out of order: insert new entries where bin/catalog-merge `ordered` puts them"
        )
        assert json.dumps(doc, indent=2, ensure_ascii=False) + "\n" == text


def test_every_keyed_catalog_is_wired_to_the_driver():
    attrs = (ROOT / ".gitattributes").read_text().splitlines()
    wired = {line.split()[0] for line in attrs if line.endswith("merge=estate-catalog")}
    assert wired == set(CM.SCHEMAS), wired
    push_api = (ROOT / "bin" / "lane-push-api").read_text()
    for rel in CM.SCHEMAS:
        assert f'"{rel}"' in push_api, f"bin/lane-push-api does not name {rel}"


def test_two_disjoint_registrations_merge_by_line(tmp_path):
    merged, repo = _merge_two_lanes(tmp_path, appended=False)
    assert merged.returncode == 0, merged.stdout + merged.stderr
    for rel, (coll, key) in CM.SCHEMAS.items():
        doc = json.loads((repo / rel).read_text())
        assert doc[coll] == CM.ordered(doc[coll], key), (
            f"{rel}: the merge left it out of order"
        )


def test_appending_is_what_made_every_merge_a_conflict(tmp_path):
    merged, _ = _merge_two_lanes(tmp_path, appended=True)
    assert merged.returncode != 0, (
        "appended registrations merged by line; the premise changed"
    )
