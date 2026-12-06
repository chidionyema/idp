"""The Estate Capability Registry: the invariants, the query contract, and the gate.

Every test here is a falsifier the spec names (docs/specs/2026-10-25-estate-capability-registry.md
section 4) or a property the door promises. A test that cannot fail is not a test, so each
one carries the case that must trip it: a seeded duplicate id, an out-of-window receipt, a
writer for a foreign plane, a stale read, a deleted capability.

The gate (bin/registry-gate) runs these same five cases; this file is the gate's own proof,
so the two can never disagree about what the invariants are.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
DOOR = REPO / "bin" / "capability-index"
GATE = REPO / "bin" / "registry-gate"
SNAPSHOT = REPO / "catalog" / "estate-capability-registry.json"


def load_door():
    spec = importlib.util.spec_from_loader(
        "capability_index",
        importlib.machinery.SourceFileLoader("capability_index", str(DOOR)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def door(tmp_path, monkeypatch):
    module = load_door()
    monkeypatch.setattr(module, "KEY_PATH", tmp_path / "registry.key")
    monkeypatch.setattr(module, "DB_PATH", tmp_path / "registry.db")
    return module


def a_record(door, cap_id="cap:tool/example", kind="tool", plane="idp", writer="repo"):
    return door.make_record(
        cap_id,
        kind,
        "an example capability",
        plane,
        "estate-runtime",
        writer,
        "test",
    )


# --------------------------------------------------------------------------------------
# I-1: one capability, one record, one writer


def test_i1_a_second_writer_for_one_id_is_refused(door, tmp_path):
    """The falsifier: two writers, one cap: id. The second is refused and leaves a finding."""
    store = door.Store(tmp_path / "registry.db")
    store.open()
    first = a_record(
        door, "cap:service/ns/dual", kind="service", plane="cluster", writer="cluster"
    )
    assert store.write(first, "cluster")[0] is True
    second = dict(first)
    second["plane"] = "mac"
    ok, detail = store.write(second, "mac")
    assert ok is False
    assert "already written by writer" in detail
    findings = [f for f in store.findings(20) if f["kind"] == "capability.duplicate"]
    assert findings, "the refused duplicate must leave a finding against the writer"


def test_i1_the_census_merges_one_capability_declared_twice(door):
    """The same workload in a base and an overlay is one capability, not two records."""
    ctx = door.Context(idp=REPO)
    records, issues = door.census(ctx, live=False)
    assert issues["duplicate_ids"] == []
    assert len(records) == len({r["id"] for r in records.values()})


# --------------------------------------------------------------------------------------
# I-2 and I-4: no operating without a receipt in the window; stale reads are marked


def test_i2_a_receipt_outside_its_window_reads_declared(door):
    """The falsifier: an out-of-window receipt. It must not read operating."""
    old = door.now_utc() - timedelta(days=90)
    record = a_record(
        door, "cap:intent/aged", kind="intent", plane="estate", writer="intents"
    )
    record["proof"] = {
        "receipt": door.make_receipt("test", "intent:aged", old),
        "proven_at": door.iso(old),
        "window_s": 86400,
    }
    record["health"]["state"] = "operating"
    read = door.read_record(record)
    assert read["health"]["state"] == "declared"
    assert read["stale"] is True


def test_i2_a_record_without_a_receipt_is_declared_and_blind(door):
    record = a_record(door)
    read = door.read_record(record)
    assert read["health"]["state"] == "declared"
    assert read["health"]["blind"] is True
    assert read["stale"] is False


def test_i4_a_fresh_receipt_reads_operating_and_is_not_stale(door):
    now = door.now_utc()
    record = a_record(door)
    record["proof"] = {
        "receipt": door.make_receipt("test", "tool:example", now),
        "proven_at": door.iso(now),
        "window_s": 3600,
    }
    read = door.read_record(record)
    assert read["health"]["state"] == "operating"
    assert read["stale"] is False


def test_i2_forged_recent_receipt_never_becomes_operating(door):
    now = door.now_utc()
    record = a_record(door)
    record["proof"] = {
        "receipt": "test|tool:example|{}|deadbeef".format(door.iso(now)),
        "proven_at": door.iso(now),
        "window_s": 3600,
    }
    read = door.read_record(record)
    assert read["receipt_valid"] is False
    assert read["health"]["state"] == "declared"
    assert read["health"]["blind"] is True
    assert read["health"]["proof_failure"] == "invalid-or-unbound-receipt"


def test_i2_valid_old_receipt_cannot_claim_a_new_verification_time(door):
    old = door.now_utc() - timedelta(days=90)
    now = door.now_utc()
    record = a_record(door)
    record["proof"] = {
        "receipt": door.make_receipt("test", "tool:example", old),
        "proven_at": door.iso(now),
        "window_s": 3600,
    }
    read = door.read_record(record)
    assert read["receipt_valid"] is True
    assert read["health"]["state"] == "declared"
    assert read["health"]["blind"] is True
    assert read["health"]["proof_failure"] == "invalid-or-unbound-receipt"


def test_i2_future_dated_signed_receipt_cannot_claim_operating(door):
    future = door.now_utc() + timedelta(days=7)
    record = a_record(door)
    record["proof"] = {
        "receipt": door.make_receipt("test", "tool:example", future),
        "proven_at": door.iso(future),
        "window_s": 3600,
    }
    read = door.read_record(record)
    assert read["receipt_valid"] is True
    assert read["health"]["state"] == "declared"
    assert read["health"]["blind"] is True
    assert read["health"]["proof_failure"] == "future-dated-receipt"


def test_prove_blind_is_a_failing_exit_not_a_success(door, monkeypatch, capsys):
    record = a_record(door)
    monkeypatch.setattr(door, "load_records", lambda _ctx: ([record], "test"))
    assert door.main(["prove", record["id"]]) == 2
    assert "BLIND" in capsys.readouterr().out


# --------------------------------------------------------------------------------------
# I-3: one writer per plane


def test_i3_a_writer_for_a_foreign_plane_is_refused_at_build(door):
    """The falsifier: writer `repo` (plane idp) emitting a cluster record."""
    with pytest.raises(ValueError):
        a_record(
            door, "cap:service/ns/x", kind="service", plane="cluster", writer="repo"
        )


def test_i3_a_writer_for_a_foreign_plane_is_refused_at_write(door, tmp_path):
    store = door.Store(tmp_path / "registry.db")
    store.open()
    rogue = a_record(door)
    rogue["plane"] = "cluster"
    ok, detail = store.write(rogue, "repo")
    assert ok is False
    assert "may not write plane" in detail
    assert [f for f in store.findings(20) if f["kind"] == "plane.violation"]


# --------------------------------------------------------------------------------------
# I-5: deletion converges


def test_i5_a_removed_capability_is_tombstoned_in_one_cycle(door, tmp_path):
    """The falsifier: a capability deleted from the estate. It is tombstoned, not lost."""
    store = door.Store(tmp_path / "registry.db")
    store.open()
    store.write(a_record(door, "cap:tool/doomed"), "repo")
    result = door.reconcile(store, ["cap:tool/kept"])
    assert "cap:tool/doomed" in result["tombstoned"]
    row = store.get("cap:tool/doomed")
    assert row is not None
    assert row["tombstoned"] is True
    assert row["tombstoned_at"]


def test_i5_a_capability_that_left_is_not_served_as_live(door, tmp_path):
    store = door.Store(tmp_path / "registry.db")
    store.open()
    store.write(a_record(door, "cap:tool/doomed"), "repo")
    door.reconcile(store, [])
    served = [r["id"] for r in store.all()]
    assert "cap:tool/doomed" not in served
    assert "cap:tool/doomed" in [r["id"] for r in store.all(include_tombstoned=True)]


# --------------------------------------------------------------------------------------
# receipts (spec section 9)


def test_a_forged_receipt_is_not_a_proof(door):
    forged = "test|intent:forged|2020-01-01T00:00:00Z|deadbeef"
    assert door.receipt_ok(forged) is False


def test_a_minted_receipt_verifies(door):
    receipt = door.make_receipt("estate.db", "intent:x", door.now_utc())
    assert door.receipt_ok(receipt) is True


# --------------------------------------------------------------------------------------
# the query contract (spec section 8)


def test_the_query_contract_answers_from_the_store(door, tmp_path):
    store = door.Store(tmp_path / "registry.db")
    store.open()
    store.write(a_record(door, "cap:tool/queryable"), "repo")
    records = store.all()
    ids = [r["id"] for r in records]
    assert "cap:tool/queryable" in ids


def test_the_committed_snapshot_is_deterministic(door):
    """The snapshot is the repo-derived half; it must be the same bytes every time."""
    ctx = door.Context(idp=REPO)
    first = door.snapshot_text(door.snapshot(ctx))
    second = door.snapshot_text(door.snapshot(door.Context(idp=REPO)))
    assert first == second
    assert json.loads(first)["records"]


def test_the_committed_snapshot_has_no_machine_state(door):
    """No timestamps and no absolute paths: the snapshot must be the same on every machine."""
    ctx = door.Context(idp=REPO)
    text = door.snapshot_text(door.snapshot(ctx))
    assert "/Users/" not in text
    assert str(HOME_PATH) not in text


HOME_PATH = Path.home()


def test_the_committed_snapshot_matches_a_fresh_generation(door):
    """The drift check: the committed file is what the door generates now."""
    ctx = door.Context(idp=REPO)
    drift = door.snapshot_drift(ctx, SNAPSHOT)
    assert drift["verdict"] == "OK", drift


# --------------------------------------------------------------------------------------
# the gate, run for real


def test_the_gate_passes_on_this_repository():
    result = subprocess.run(
        [sys.executable, str(GATE)],
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
        cwd=str(REPO),
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_the_gate_can_fail_a_drifted_snapshot(tmp_path):
    """A gate that cannot fail is not a gate: a snapshot that names a capability the
    repository does not have must be refused."""
    drifted = tmp_path / "drifted.json"
    payload = json.loads(SNAPSHOT.read_text())
    ghost = json.loads(json.dumps(payload["records"][0]))
    ghost["id"] = "cap:tool/ghost"
    payload["records"].append(ghost)
    drifted.write_text(json.dumps(payload, indent=2) + "\n")
    result = subprocess.run(
        [sys.executable, str(GATE), "--snapshot", str(drifted)],
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
        cwd=str(REPO),
    )
    assert result.returncode == 1
    assert "drift" in result.stdout


def test_the_mcp_surface_answers_the_query_contract():
    """The agent-readable surface (spec section 8) answers without a shell."""
    sys.path.insert(0, str(REPO))
    try:
        from mcp.plugins import estate_mcp
    finally:
        sys.path.pop(0)
    out = estate_mcp._capability_query({"kind": "intent", "query": ""})
    assert "capability record(s)" in out
    got = estate_mcp._capability_get({"id": "cap:intent/lane-submit"})
    assert "cap:intent/lane-submit" in got or "BLIND" in got
    proved = estate_mcp._capability_prove({"id": "cap:intent/lane-submit"})
    assert proved.split(":")[0] in {"OK", "FAILED", "BLIND"}


# --------------------------------------------------------------------------------------
# the evidence lifecycle (spec section 14): a component is built, and the map must follow


def test_the_gate_fails_a_lagging_snapshot_without_strict(tmp_path):
    """A component was built and the witness does not name it: the merge point is not true.

    This is the case that used to be a finding. It is now a failure in the DEFAULT mode,
    because a witness that lags the estate is drift, and drift that can land is not a
    guarantee: the founder's rule is that the map is true at the merge point by
    mathematics (the witness is a pure function of the tree) and not by an agent
    remembering to refresh it.
    """
    payload = json.loads(SNAPSHOT.read_text())
    assert len(payload["records"]) > 2
    dropped = payload["records"].pop()["id"]
    lagging = tmp_path / "lagging.json"
    lagging.write_text(json.dumps(payload, indent=2) + "\n")
    result = subprocess.run(
        [sys.executable, str(GATE), "--snapshot", str(lagging)],
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
        cwd=str(REPO),
    )
    assert result.returncode == 1, result.stdout + result.stderr
    assert "drift" in result.stdout
    assert dropped in result.stdout


def test_the_census_names_the_estates_own_implementation():
    """The map names the code that does the work, not only the scripts that are run.

    Measured 2026-10-26: the census named bin/ (434 executables) and the manifests,
    and it did NOT name platform/**.py -- the efficiency chain, the cache guardian, the
    request ceiling, the symbol slicer. A query for `symbol-slicer` answered 0 records
    on a main that has shipped platform/estate/libexec/symbol_slicer.py since #7212.
    A map that cannot answer "does the estate already have this?" is not a map.
    """
    payload = json.loads(SNAPSHOT.read_text())
    layers = [r for r in payload["records"] if r.get("kind") == "layer"]
    assert layers, "the estate's own modules must be in the map"
    by_path = {r.get("path"): r for r in layers}
    slicer = "platform/estate/libexec/symbol_slicer.py"
    assert slicer in by_path, (
        "a module that ships in the tree must be named: {}".format(
            sorted(p for p in by_path if p and "symbol_slicer" in p)
        )
    )
    # every layer record names a file that exists, and no file is named twice
    for path, record in by_path.items():
        assert path and (REPO / path).is_file(), path
        assert record["id"] == "cap:layer/{}".format(path[:-3].replace("/", "-")), (
            record
        )
    assert len({r["id"] for r in layers}) == len(layers), "one module, one record"


def test_the_map_knows_who_depends_on_whom():
    """Dependencies are in the map, and every edge points at a record that exists.

    The founder's question -- "everything knowable about services, scripts etc." -- names
    dependencies explicitly. The edges are derived from the tree (Python parsed with ast,
    Rust and Go read line-wise) and resolved against the estate's own modules, so a
    stdlib or third-party import never becomes a node that names nothing.
    """
    payload = json.loads(SNAPSHOT.read_text())
    ids = {r["id"] for r in payload["records"]}
    layers = [r for r in payload["records"] if r.get("kind") == "layer"]
    edges = [e for r in layers for e in r["contract"].get("depends_on", [])]
    assert edges, "the map must know the estate's dependency edges, not only its nodes"
    for edge in edges:
        assert edge["id"] in ids, "dangling edge: {}".format(edge)
        assert edge.get("edge") == "imports", edge
    # no package marker is a capability
    assert not [r for r in layers if r["path"].endswith("__init__.py")], layers[:3]
    # the edges are sorted, so the witness stays a pure function of the tree
    for record in layers:
        targets = [e["id"] for e in record["contract"].get("depends_on", [])]
        assert targets == sorted(targets), record["id"]


def test_the_witness_needs_no_claim_but_another_file_does():
    """The witness is generated, so it belongs to nobody's claim; a product file still does.

    The claim-gate exempts the witness path from claim coverage, because the pipeline
    regenerates it (section 14) and an agent must not have to claim a file it never
    touched. The exemption is narrow: any other path outside the claim is still refused.
    """
    sys.path.insert(0, str(REPO / "bin"))
    try:
        spec = importlib.util.spec_from_loader(
            "claim_gate",
            importlib.machinery.SourceFileLoader(
                "claim_gate", str(REPO / "bin" / "claim-gate")
            ),
        )
        claim_gate = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(claim_gate)
    finally:
        sys.path.pop(0)
    now = datetime.now(timezone.utc)
    comment = {
        "body": "CLAIM agent=pi paths=bin/some-file heartbeat={}".format(
            now.replace(microsecond=0).isoformat().replace("+00:00", "Z")
        )
    }

    contract = (  # the ship contract every claim carries (claim-gate, 2026-11-20)
        "SHIP-CONTRACT\naccept: GET https://x.example.test/health expect 200 within 30m\n"
        "optimus: claims.ship_contract_enforced baseline=UNKNOWN target=1\n"
        "failure-classes: gate-blocks-its-own-repair\ndebug-pack: DBG-001"
    )

    def fetch(repo, number):
        return {"state": "open", "body": contract}, [comment]

    text = "Claim: chidionyema/idp#7203\nAgent: pi"
    witness = claim_gate.verdict(
        text, ["catalog/estate-capability-registry.json"], "chidionyema/idp", fetch, now
    )
    assert witness == [], witness
    product = claim_gate.verdict(
        text, ["docs/some-note.md"], "chidionyema/idp", fetch, now
    )
    assert product, "a file outside every claim must still be refused"
    assert "outside every claim" in product[0]


def test_the_witness_is_regenerated_by_the_pipeline_not_by_an_agent():
    """The refresh is a step in the pipeline: the workflow regenerates and commits it."""
    workflow = REPO / ".github" / "workflows" / "registry-snapshot.yml"
    assert workflow.exists(), "the pipeline that keeps the witness true must exist"
    text = workflow.read_text()
    assert "bin/capability-index emit --write" in text, "the door must be the generator"
    assert "pull_request" in text, "it must run on the change it exists for"
    assert "git push" in text, "the regenerated witness must reach the branch"
    assert "catalog/estate-capability-registry.json" in text
    # the bot's commit goes through the estate's own commit-msg hook, so it carries the
    # X-Idp-Signed stamp that guarded-paths refuses a commit without.
    assert "core.hooksPath .githooks" in text, (
        "the bot's commit must be stamped by the estate's hook, or guarded-paths refuses it"
    )


def test_the_reconcile_cycle_is_a_scheduled_job():
    """The live half is reconciled on a timer, not by whoever remembers."""
    schedule = (REPO / "scheduler" / "schedule.yml").read_text()
    assert "com.estate.registry-reconcile:" in schedule
    row = schedule.split("com.estate.registry-reconcile:", 1)[1].split("\n  com.", 1)[0]
    assert "census" in row and "--write" in row
    assert "cron:" in row, "a reconcile with no schedule is a ritual, not a cycle"


def _gate(env_extra, args=()):
    env = dict(os.environ)
    env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(GATE), *args],
        capture_output=True,
        text=True,
        env=env,
        cwd=str(REPO),
    )


@pytest.fixture(scope="module")
def live_store(tmp_path_factory):
    """One real census, written once: the census is the slow part, not the assertions."""
    root = tmp_path_factory.mktemp("live")
    db = root / "registry.db"
    env = {
        "ESTATE_REGISTRY_DB": str(db),
        "ESTATE_REGISTRY_KEY": str(root / "registry.key"),
        "ESTATE_HOME": str(root / "home"),
    }
    write = subprocess.run(
        [sys.executable, str(DOOR), "census", "--write"],
        capture_output=True,
        text=True,
        env={**os.environ, **env},
        cwd=str(REPO),
    )
    assert write.returncode == 0, write.stderr
    return db, env


def test_the_gate_names_when_the_live_half_was_written_and_who_refreshes_it(live_store):
    """The live half's age is on the record, and so is the job that refreshes it.

    A store nobody reconciles is a store nobody can trust, and a gate that does not
    say when the live half was last written is a gate that assumes. The gate names
    both: the last write, and the scheduled reconcile that owns it.
    """
    db, env = live_store
    result = _gate(env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "live: the store was last reconciled" in result.stdout, result.stdout
    assert "com.estate.registry-reconcile" in result.stdout, result.stdout


def test_the_census_leaves_a_heartbeat_and_a_stopped_cycle_is_caught(live_store):
    """A quiet estate writes no changed records, so the reconcile leaves a heartbeat.

    Without one, "the live half is current" is a belief. With one, a cycle that has
    stopped is visible: with --no-refresh the gate judges the half exactly as it
    finds it, and under --strict it refuses a live half whose heartbeat has gone past
    the bound, because the records it reports are older than the report suggests.
    """
    db, env = live_store
    import shutil
    import sqlite3

    aged = db.parent / "aged.db"
    shutil.copyfile(str(db), str(aged))
    aged_env = dict(env)
    aged_env["ESTATE_REGISTRY_DB"] = str(aged)

    conn = sqlite3.connect(str(aged))
    beats = conn.execute(
        "select type from events where type = 'census.reconciled'"
    ).fetchall()
    conn.close()
    assert beats, "the reconcile must leave a heartbeat, or its age is unknowable"

    # age the heartbeat past the bound, as a scheduler that stopped ticking would
    old = (datetime.now(timezone.utc) - timedelta(hours=6)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    conn = sqlite3.connect(str(aged))
    conn.execute("update events set at = ? where type = 'census.reconciled'", (old,))
    conn.commit()
    conn.close()

    strict = subprocess.run(
        [sys.executable, str(GATE), "--strict", "--no-refresh"],
        capture_output=True,
        text=True,
        env={**os.environ, **aged_env},
        cwd=str(REPO),
    )
    assert strict.returncode == 1, strict.stdout + strict.stderr
    assert "reconcile cycle is not ticking" in strict.stdout, strict.stdout

    # and in the default mode it is a finding, not a failure: the estate's scheduler
    # may simply be running somewhere else.
    default = _gate(aged_env, args=["--no-refresh"])
    assert default.returncode == 0, default.stdout + default.stderr
    assert "reconcile cycle is not ticking" in default.stdout, default.stdout


def test_the_gate_reconciles_a_quiet_live_half_and_says_which_cycle_did_not_tick(
    live_store,
):
    """The default judgement refreshes the half it judges, and keeps the fact.

    2026-10-28, measured on this machine: the scheduled row (com.estate.registry-
    reconcile) had not ticked for 25.3h -- the Mac's Dagster is not loaded and the
    cluster's is not ready -- so the live half was stale while the founder's question
    was answered from it. The gate reconciles the half it is about to judge instead of
    judging a stale one, and the fact that the SCHEDULED cycle had gone quiet is still
    on the record: a door that refreshes is not a scheduler that ticks.
    """
    import shutil
    import sqlite3

    db, env = live_store
    aged = db.parent / "aged-by-refresh.db"
    shutil.copyfile(str(db), str(aged))
    aged_env = dict(env)
    aged_env["ESTATE_REGISTRY_DB"] = str(aged)

    old = (datetime.now(timezone.utc) - timedelta(hours=6)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    conn = sqlite3.connect(str(aged))
    conn.execute("update events set at = ? where type = 'census.reconciled'", (old,))
    conn.commit()
    conn.close()

    result = _gate(aged_env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "refreshed on read" in result.stdout, result.stdout
    assert "the scheduled reconcile had not ticked" in result.stdout, result.stdout

    # the store really was reconciled: the heartbeat moved off the aged stamp.
    conn = sqlite3.connect(str(aged))
    at = conn.execute(
        "select at from events where type = 'census.reconciled' order by seq desc limit 1"
    ).fetchone()[0]
    conn.close()
    assert at != old, "the gate must have reconciled the half it judged"


def test_a_read_refreshes_a_live_half_that_has_gone_quiet(door):
    """The door does not answer from a store that has stopped tracking the estate.

    A door that answers from a stale store is a false claim, and the founder asks the
    door, not the row. The refresh is the same instrument the row runs -- one
    reconcile, one implementation -- and it leaves the same heartbeat behind.
    """
    import sqlite3

    ctx = door.Context(idp=REPO)
    store = door.Store(door.DB_PATH)
    store.open()
    door.write_census(ctx, store)

    old = (datetime.now(timezone.utc) - timedelta(hours=6)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    conn = sqlite3.connect(str(door.DB_PATH))
    conn.execute("update events set at = ? where type = 'census.reconciled'", (old,))
    conn.commit()
    conn.close()
    _at, age = door.live_heartbeat(store)
    assert age is not None and age > door.LIVE_MAX_AGE_S

    records, source = door.load_records(ctx)
    assert source == "store" and records
    _at2, age2 = door.live_heartbeat(store)
    assert age2 is not None and age2 < 120, (
        "the read must have reconciled the live half"
    )


def test_a_read_never_creates_a_live_store_where_there_was_none(door):
    """BLIND stays BLIND: a read must not invent a live half."""
    assert not door.DB_PATH.exists()
    records, source = door.load_records(door.Context(idp=REPO))
    assert source == "snapshot"
    assert records
    assert not door.DB_PATH.exists(), "a read must not create the live half"


def test_a_read_does_not_reconcile_a_live_half_inside_its_bound(door):
    """The refresh is bounded, so a read stays cheap when the estate has not moved."""
    ctx = door.Context(idp=REPO)
    store = door.Store(door.DB_PATH)
    store.open()
    door.write_census(ctx, store)
    before = door.live_heartbeat(store)[0]

    door.load_records(ctx)
    after = door.live_heartbeat(store)[0]
    assert after == before, "a live half inside its bound must not be reconciled again"


def test_the_gate_says_blind_rather_than_pretending_when_there_is_no_live_store(
    tmp_path,
):
    """With no store, the live half is BLIND: said, not assumed."""
    env = {
        "ESTATE_REGISTRY_DB": str(tmp_path / "absent.db"),
        "ESTATE_REGISTRY_KEY": str(tmp_path / "absent.key"),
        "ESTATE_HOME": str(tmp_path / "home"),
    }
    result = _gate(env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "live: BLIND" in result.stdout, result.stdout
    assert "drift: OK" in result.stdout, "the committed half is still checked in full"


# --------------------------------------------------------------------------------------
# idp#8907: the registry covers every repository of the owner, not only idp


def _owner_listing():
    return {
        "owner": "chidionyema",
        "repos": [
            {
                "name": "with-manifest",
                "full_name": "chidionyema/with-manifest",
                "default_branch": "main",
                "pushed_at": "2026-11-29T10:00:00Z",
                "archived": False,
                "private": True,
                "files": ["README.md", "capability.yaml"],
                "workflows": ["ci.yml"],
                "codeowner": "@chidionyema",
            },
            {
                "name": "brand-new-unregistered",
                "full_name": "chidionyema/brand-new-unregistered",
                "default_branch": "trunk",
                "pushed_at": "2026-11-30T09:00:00Z",
                "archived": False,
                "private": False,
                "files": ["README.md"],
                "workflows": [],
                "codeowner": "",
            },
            {
                "name": "old-archived",
                "full_name": "chidionyema/old-archived",
                "default_branch": "main",
                "pushed_at": "2025-01-01T00:00:00Z",
                "archived": True,
                "private": True,
                "files": [],
                "workflows": [],
                "codeowner": "@chidionyema",
            },
        ],
    }


def test_8907_every_listed_repo_is_a_record_and_a_missing_manifest_is_blind(
    door, tmp_path
):
    """The falsifier: an unregistered repo must produce a BLIND record, never be dropped."""
    listing = tmp_path / "repos-listing.json"
    listing.write_text(json.dumps(_owner_listing()))
    ctx = door.Context(idp=REPO, home=tmp_path)
    records = door.build_repos(ctx, door.read_json(listing))
    by_id = {r["id"]: r for r in records}
    assert sorted(by_id) == [
        "cap:repo/brand-new-unregistered",
        "cap:repo/old-archived",
        "cap:repo/with-manifest",
    ], "every repository of the owner is a record: none dropped, none invented"
    new = by_id["cap:repo/brand-new-unregistered"]
    assert (
        new["kind"] == "repo" and new["plane"] == "repos" and new["writer"] == "repos"
    )
    assert "manifest" in new["blind"], "a repo with no manifest is BLIND, not absent"
    assert new["home"] == "trunk" and new["last_change"] == "2026-11-30T09:00:00Z"
    assert "manifest" not in by_id["cap:repo/with-manifest"]["blind"]
    assert by_id["cap:repo/old-archived"]["lifecycle"] == "archived"
    assert new["lifecycle"] == "active"
    for record in records:
        read = door.read_record(record)
        assert read["health"]["state"] == "declared", (
            "a listing proves a repo exists, not that it works: never operating"
        )


def test_8907_the_live_census_carries_the_repos_plane(door, tmp_path, monkeypatch):
    """Removing the writer from the census must fail this test."""
    listing = tmp_path / "repos-listing.json"
    listing.write_text(json.dumps(_owner_listing()))
    monkeypatch.setenv("ESTATE_REPOS_LISTING", str(listing))
    ctx = door.Context(idp=REPO, home=tmp_path)
    records, _issues = door.census(ctx, live=True)
    repos = [r for r in records.values() if r.get("plane") == "repos"]
    assert len(repos) == 3, "the live census must include one record per listed repo"
    assert "repos" in door.WRITER_PLANES


def test_8907_a_missing_listing_is_blind_and_said(door, tmp_path, monkeypatch):
    monkeypatch.setenv("ESTATE_REPOS_LISTING", str(tmp_path / "absent.json"))
    ctx = door.Context(idp=REPO, home=tmp_path)
    assert door.build_repos(ctx) == []
    assert any("repos plane is BLIND" in w for w in ctx.warnings), ctx.warnings


def test_8907_only_the_repos_writer_may_write_the_repos_plane(door):
    with pytest.raises(ValueError, match="I-3"):
        a_record(door, "cap:repo/x", kind="repo", plane="repos", writer="repo")


def test_8907_the_fetch_lists_a_repo_whose_contents_cannot_be_read(door):
    """A repo the token cannot read is still listed (empty files), so it shows as BLIND."""
    import types

    def fake_run(cmd, **_kwargs):
        args = [a for a in cmd[2:] if a != "--paginate"]
        path = args[0]
        if path.startswith("/users/"):
            rows = [
                {
                    "name": name,
                    "full_name": "o/" + name,
                    "default_branch": "main",
                    "pushed_at": "2026-11-01T00:00:00Z",
                    "archived": False,
                    "private": True,
                }
                for name in ("a", "b")
            ]
            return types.SimpleNamespace(
                returncode=0, stdout="\n".join(json.dumps(r) for r in rows) + "\n"
            )
        if path == "/repos/o/a/contents":
            return types.SimpleNamespace(
                returncode=0, stdout='"README.md"\n"capability.yaml"\n'
            )
        return types.SimpleNamespace(returncode=1, stdout="")

    listing = door.fetch_owner_listing("o", run=fake_run)
    names = {r["name"]: r for r in listing["repos"]}
    assert sorted(names) == ["a", "b"], "an unreadable repo must still be listed"
    assert "capability.yaml" in names["a"]["files"]
    assert names["b"]["files"] == []


def test_8907_the_optimus_reading_counts_repos_blind_on_manifest(tmp_path):
    """The registered metric is read by the registered command, from the listing."""
    listing = tmp_path / "repos-listing.json"
    listing.write_text(json.dumps(_owner_listing()))
    metrics = json.loads((REPO / "catalog" / "optimus-metrics.json").read_text())
    entry = {m["name"]: m for m in metrics["metrics"]}[
        "registry.repos_blind_on_manifest"
    ]
    command = [sys.executable] + entry["measure"][1:] + ["--listing", str(listing)]
    done = subprocess.run(
        command,
        cwd=REPO,
        capture_output=True,
        text=True,
        env={**os.environ, "ESTATE_HOME": str(tmp_path)},
        check=False,
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == "optimus.registry.repos_blind_on_manifest=2", (
        done.stdout
    )


def test_8907_the_optimus_reading_is_blind_without_a_listing(tmp_path):
    done = subprocess.run(
        [sys.executable, str(DOOR), "repos", "--optimus"],
        cwd=REPO,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "ESTATE_HOME": str(tmp_path),
            "ESTATE_REPOS_LISTING": str(tmp_path / "absent.json"),
        },
        check=False,
    )
    assert done.returncode == 1, "no listing is BLIND, never a zero"
    assert "optimus." not in done.stdout


def test_registry_refresh_has_one_guarded_execution_path():
    import subprocess
    import yaml

    path = REPO / ".github" / "workflows" / "registry-snapshot.yml"
    steps = yaml.safe_load(path.read_text())["jobs"]["regenerate"]["steps"]
    ids = [s["id"] for s in steps if "id" in s]
    assert len(ids) == len(set(ids))
    assert ids == ["current", "witness"]
    assert len([s for s in steps if str(s.get("uses", "")).startswith("actions/checkout@")]) == 1
    for step in steps[1:]:
        assert step["if"] == "steps.current.outputs.eligible == 'true'"
    for step in steps:
        if "run" in step:
            subprocess.run(["bash", "-n"], input=step["run"], text=True, check=True)
    writes = [s["run"] for s in steps if "git push " in s.get("run", "")]
    assert len(writes) == 1
    assert 'git push --force-with-lease="refs/heads/$BRANCH:$EXPECTED"' in writes[0]


def test_scorecard_is_periodic_not_per_commit():
    import yaml

    path = REPO / ".github" / "workflows" / "scorecard.yml"
    doc = yaml.safe_load(path.read_text())
    assert set(doc.get(True, doc.get("on"))) == {"schedule", "branch_protection_rule"}
    assert doc["jobs"]["analysis"]["timeout-minutes"] == 15
