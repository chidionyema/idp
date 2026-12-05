"""Falsifiers: a keyed catalog id a branch adds may not already mean something else (2026-12-05).

Measured 05:55Z over the 7 open PRs touching docs/debugging-packs.json: DBG-090 added by #9326
and #9360 as different packs; DBG-059 (#9204) and DBG-087 (#9321) already on main as other packs.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "claim-gate"
P = "docs/debugging-packs.json"


def _gate():
    loader = importlib.machinery.SourceFileLoader("claim_gate_keyed", str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def pack(i: str, title: str) -> dict:
    return {"id": i, "title": title}


def ents(*packs: dict) -> dict:
    return {p["id"]: p for p in packs}


BASE = ents(pack("DBG-088", "kokoro"))
MINE = ents(pack("DBG-088", "kokoro"), pack("DBG-090", "wrangler 10007"))


def test_an_id_main_already_uses_for_another_pack_is_refused_with_the_next_free_one():
    g = _gate()
    main = ents(
        pack("DBG-088", "kokoro"),
        pack("DBG-090", "drive bundle"),
        pack("DBG-091", "labels"),
    )
    out = g.keyed_collisions(P, "id", BASE, MINE, main, [], None)
    assert len(out) == 1 and "DBG-090 is already on main as 'drive bundle'" in out[0]
    assert "renumber yours to DBG-092" in out[0]


def test_the_lower_open_pr_keeps_the_id_and_a_branch_without_a_pr_yields():
    g = _gate()
    rival = [(9326, ents(pack("DBG-090", "drive bundle")))]
    assert g.keyed_collisions(P, "id", BASE, MINE, BASE, rival, 9360), (
        "the higher PR yields"
    )
    assert not g.keyed_collisions(P, "id", BASE, MINE, BASE, rival, 9300), (
        "the lower PR keeps it"
    )
    out = g.keyed_collisions(P, "id", BASE, MINE, BASE, rival, None)
    assert out and "open PR #9326" in out[0] and "DBG-091" in out[0]


def test_the_same_registration_elsewhere_is_not_a_collision():
    g = _gate()
    same = [
        (9329, ents(pack("DBG-090", "wrangler 10007")))
    ]  # a superseded copy of this lane
    assert not g.keyed_collisions(P, "id", BASE, MINE, MINE, same, None)
    edited = ents(
        pack("DBG-088", "kokoro"),
        {"id": "DBG-090", "title": "wrangler 10007", "status": "fixed"},
    )
    assert not g.keyed_collisions(P, "id", BASE, edited, BASE, same, None), (
        "an edit keeps its title"
    )


def test_editing_an_existing_entry_is_never_an_addition():
    g = _gate()
    edited = ents(pack("DBG-088", "kokoro, now with a better title"))
    main = ents(pack("DBG-088", "kokoro"))
    assert not g.keyed_collisions(P, "id", BASE, edited, main, [], None)


def test_named_keys_get_no_number_but_still_collide():
    g = _gate()
    head = {"x-class": {"class": "x-class", "gap": "mine"}}
    out = g.keyed_collisions(
        "catalog/issue-classes.json",
        "class",
        {},
        head,
        {"x-class": {"class": "x-class", "gap": "theirs"}},
        [],
        None,
    )
    assert out and "a key no other entry uses" in out[0]


def test_the_schema_table_is_read_from_the_merge_driver_without_running_it():
    g = _gate()
    schemas = g.keyed_schemas("HEAD")
    assert schemas.get(P) == ("packs", "id")
    assert schemas.get("catalog/issue-classes.json") == ("classes", "class")


def test_the_gate_refuses_a_real_branch_whose_new_id_landed_on_main_meanwhile(
    tmp_path, monkeypatch
):
    g = _gate()

    def run(*a):
        subprocess.run(["git", *a], cwd=tmp_path, check=True, capture_output=True)

    run("init", "-q", "-b", "main")
    run("config", "user.email", "t@example.test")
    run("config", "user.name", "t")
    (tmp_path / "bin").mkdir()
    (tmp_path / "docs").mkdir()
    (tmp_path / "bin" / "catalog-merge").write_text(
        'SCHEMAS = {"docs/debugging-packs.json": ("packs", "id")}\n'
    )
    cat = tmp_path / "docs" / "debugging-packs.json"
    cat.write_text(json.dumps({"packs": [pack("DBG-001", "one")]}))
    run("add", "-A")
    run("commit", "-qm", "base")
    run("checkout", "-qb", "lane")
    cat.write_text(
        json.dumps({"packs": [pack("DBG-001", "one"), pack("DBG-002", "mine")]})
    )
    run("commit", "-qam", "lane adds DBG-002")
    run("checkout", "-q", "main")
    cat.write_text(
        json.dumps({"packs": [pack("DBG-001", "one"), pack("DBG-002", "theirs")]})
    )
    run("commit", "-qam", "main took DBG-002")
    monkeypatch.chdir(tmp_path)
    out = g.keyed_id_problems("o/r", "lane", [P], None, [])
    assert (
        len(out) == 1
        and "DBG-002 is already on main as 'theirs'" in out[0]
        and "DBG-003" in out[0]
    )
    assert g.keyed_id_problems("o/r", "lane", ["README.md"], None, []) == []
