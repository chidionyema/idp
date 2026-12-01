"""SYNAPSE controller gates (idp#8133 comment 7311406818). Hermetic: sqlite file + fakes.

Each test names the gate it falsifies. Nothing here proves a LIVE provider or a two-host run;
that evidence needs deployed peers and is recorded separately.
"""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import threading
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "synapse_controller_under_test", REPO / "platform/estate/synapse/controller.py"
)
syn = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = syn
_spec.loader.exec_module(syn)

Grant, Reply, Receipt = syn.Grant, syn.Reply, syn.Receipt


class Clock:
    def __init__(self):
        self.t = 1_000.0

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.t += s


class FakePeer:
    def __init__(
        self, text, cost=100, estimate=100, transport="api", gate=None, fail_first=0
    ):
        self.text, self.cost, self.estimate_micro, self.transport = (
            text,
            cost,
            estimate,
            transport,
        )
        self.gate, self.fail_first = gate, fail_first
        self.ids, self.started = [], threading.Event()

    def call(self, invocation_id, prompt, timeout_s):
        self.ids.append(invocation_id)
        self.started.set()
        if self.gate is not None:
            self.gate.wait(20)
        if self.fail_first > 0:
            self.fail_first -= 1
            raise RuntimeError("provider 503")
        return Reply(f"{self.text}", self.cost, "m-" + self.text, self.transport)


class FakeDest:
    def __init__(self, public=False, ack=True, lose_ack=0, drop=0):
        self.public, self.ack, self.lose_ack, self.drop = public, ack, lose_ack, drop
        self.seen, self.sends = {}, {}

    def send(self, token, body):
        self.sends[token] = self.sends.get(token, 0) + 1
        if (
            self.drop > 0
        ):  # request never reached the destination, caller sees a timeout
            self.drop -= 1
            raise TimeoutError("no route")
        self.seen[token] = body
        if self.lose_ack > 0:  # delivered, but the reply was lost
            self.lose_ack -= 1
            raise TimeoutError("ack lost")
        return Receipt("msg-" + token[:6], self.ack)

    def confirm(self, token):
        return token in self.seen


def verify_ok(digest, grant, sig):
    return sig == b"sealed:" + digest.encode()


def grant(clock, peers=("a", "b", "c"), ttl=3_600, cap=10_000):
    return Grant("founder", tuple(peers), clock.t + ttl, cap)


def ingest(ctl, key, prompt, g):
    peers = sorted(set(g.peers))
    digest = syn._h(
        json.dumps(
            [prompt, g.principal, peers, g.expires_at, g.cap_micro],
            separators=(",", ":"),
        )
    )
    return ctl.ingress(key, prompt, g, b"sealed:" + digest.encode())


@pytest.fixture()
def world(tmp_path):
    clock = Clock()
    peers = {
        "a": FakePeer("alpha"),
        "b": FakePeer("beta", transport="consumer"),
        "c": FakePeer("gamma"),
    }
    dests = {"private": FakeDest(), "public": FakeDest(public=True)}

    def make(db=None, **kw):
        return syn.Controller(
            str(db or tmp_path / "s.db"),
            peers,
            dests,
            verify_ok,
            clock=clock,
            sleep=clock.sleep,
            **kw,
        )

    return clock, peers, dests, make, tmp_path / "s.db"


def rows(db, sql, *a):
    c = sqlite3.connect(db)
    c.row_factory = sqlite3.Row
    try:
        return c.execute(sql, a).fetchall()
    finally:
        c.close()


# --- Gate 1: atomic ingress, unique non-null obligation identity, duplicate ingress -----------
def test_duplicate_ingress_is_one_set_of_obligations(world):
    clock, peers, dests, make, db = world
    ctl = make()
    g = grant(clock)
    ingest(ctl, "K1", "what is x", g)
    ingest(ctl, "K1", "what is x", g)  # replay
    assert len(rows(db, "SELECT * FROM obligation")) == 3
    ctl.run_until_idle()
    ingest(ctl, "K1", "what is x", g)  # replay after completion
    ctl.run_until_idle()
    # one answer plus two critiques per peer, every invocation id distinct: no duplicate call
    assert all(len(p.ids) == 3 and len(set(p.ids)) == 3 for p in peers.values())
    assert len(rows(db, "SELECT * FROM reply WHERE kind='ASK'")) == 3
    assert {d: len(x.seen) for d, x in dests.items()} == {"private": 1, "public": 1}


def test_same_key_different_payload_is_a_conflict_and_unsigned_is_denied(world):
    clock, _, _, make, db = world
    ctl = make()
    ingest(ctl, "K1", "one", grant(clock))
    with pytest.raises(syn.IdempotencyConflict):
        ingest(ctl, "K1", "two", grant(clock))
    with pytest.raises(syn.Denied):
        ctl.ingress("K2", "x", grant(clock), b"forged")
    assert (
        rows(db, "SELECT key FROM ingress")
        and len(rows(db, "SELECT key FROM ingress")) == 1
    )


def test_obligation_identity_is_unique_and_non_null(world):
    _, _, _, make, db = world
    make()
    c = sqlite3.connect(db)
    c.execute("INSERT INTO ingress VALUES ('k','d','p','x','[]',9e9,1,0,0,0)")
    for bad in ("", None):
        with pytest.raises(sqlite3.IntegrityError):
            c.execute(
                "INSERT INTO obligation(id,ingress,kind,peer,state) VALUES (?, 'k','ASK','a','PENDING')",
                (bad,),
            )
    c.close()


# --- Gate 2: no peer can block another; Gate 3: stable identity; Gate 4: fencing ---------------
def test_a_slow_peer_does_not_block_the_others(world):
    clock, peers, dests, make, db = world
    gate = threading.Event()
    peers["a"].gate = gate
    ctl = make(workers=3)
    ingest(ctl, "K1", "q", grant(clock))
    ctl.step()
    for _ in range(40):
        ctl.step()
        ctl.drain(0.2)
        if (
            len(rows(db, "SELECT * FROM reply WHERE kind='ASK' AND peer IN ('b','c')"))
            == 2
        ):
            break
    assert (
        len(rows(db, "SELECT * FROM reply WHERE kind='ASK' AND peer IN ('b','c')")) == 2
    )
    assert (
        rows(db, "SELECT state FROM obligation WHERE kind='ASK' AND peer='a'")[0][
            "state"
        ]
        == "LEASED"
    )
    gate.set()
    ctl.drain(5)
    ctl.run_until_idle()
    assert ctl.status("K1")["coverage"] == [3, 3]


def test_lease_change_keeps_invocation_identity_and_fences_the_stale_worker(world):
    clock, peers, _, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock, peers=("a",)))
    w1 = ctl._lease(5)[0]
    clock.t += 31  # lease lapses while the first worker is still running
    w2 = ctl._lease(5)[0]
    assert (w1.id, w2.id) == (w1.id, w1.id) and w2.epoch == w1.epoch + 1
    assert ctl._complete(w2, Reply("fresh", 50, "m", "api")) is True
    assert ctl._complete(w1, Reply("stale", 70, "m", "api")) is False  # fenced out
    texts = [r["text"] for r in rows(db, "SELECT text FROM reply WHERE kind='ASK'")]
    assert texts == ["fresh"]
    st = ctl.status("K1")
    assert (
        st["spent_micro"] == 120 and st["reserved_micro"] == 0
    )  # stale work is still paid for


def test_a_stale_worker_finishing_first_cannot_close_the_new_lease(world):
    clock, _, _, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock, peers=("a",)))
    w1 = ctl._lease(5)[0]
    clock.t += 31
    w2 = ctl._lease(5)[0]
    assert (
        ctl._complete(w1, Reply("stale", 70, "m", "api")) is False
    )  # old epoch, new lease live
    assert (
        rows(db, "SELECT state, epoch FROM obligation WHERE kind='ASK'")[0]["state"]
        == "LEASED"
    )
    assert not rows(db, "SELECT * FROM reply")
    assert ctl._complete(w2, Reply("fresh", 50, "m", "api")) is True


def test_peer_receives_the_same_invocation_id_on_retry(world):
    clock, peers, _, make, _ = world
    peers["a"].fail_first = 1
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock, peers=("a",)))
    ctl.run_until_idle()
    assert len(peers["a"].ids) == 2 and len(set(peers["a"].ids)) == 1


# --- Gate 5: authoritative aggregate budget, no race --------------------------------------------
def test_budget_reservation_never_exceeds_cap_under_concurrent_leasing(world):
    clock, peers, _, make, db = world
    for p in peers.values():
        p.estimate_micro = 400
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock, cap=1_000))
    out = []
    ts = [threading.Thread(target=lambda: out.extend(ctl._lease(5))) for _ in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(out) == 2
    st = ctl.status("K1")
    assert st["reserved_micro"] == 800
    states = sorted(o["state"] for o in st["obligations"])
    assert states == [
        "BUDGET_DENIED",
        "LEASED",
        "LEASED",
    ]  # visible, never a silent drop


def test_actual_cost_replaces_the_reservation(world):
    clock, peers, _, make, _ = world
    peers["a"].cost, peers["a"].estimate_micro = 30, 400
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock, peers=("a",)))
    ctl.run_until_idle()
    assert (
        ctl.status("K1")["reserved_micro"] == 0
        and ctl.status("K1")["spent_micro"] == 30
    )


# --- Gate 6: expiry and scope enforced at dispatch, no silent closure -------------------------------
def test_expired_authority_dispatches_nothing_and_still_closes_visibly(world):
    clock, peers, dests, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock, ttl=10))
    clock.t += 11
    ctl.run_until_idle()
    assert all(not p.ids for p in peers.values())
    assert {
        o["state"] for o in ctl.status("K1")["obligations"] if o["kind"] == "ASK"
    } == {"EXPIRED"}
    body = json.loads(next(iter(dests["private"].seen.values())))
    assert body["closed_without_reconciliation"] == "EXPIRED"


def test_scope_removed_after_ingress_is_denied_at_dispatch(world):
    clock, peers, _, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    c = sqlite3.connect(db)
    c.execute('UPDATE ingress SET scope=\'["a","b"]\'')
    c.commit()
    c.close()
    ctl.run_until_idle()
    assert not peers["c"].ids
    assert [
        o
        for o in ctl.status("K1")["obligations"]
        if o["peer"] == "c" and o["kind"] == "ASK"
    ][0]["state"] == "DENIED"


# --- Gate 7: crash at every commit boundary ------------------------------------------------------------
@pytest.mark.parametrize("occurrence", [1, 2])
@pytest.mark.parametrize("point", syn.CRASH_POINTS)
def test_crash_at_every_commit_boundary_recovers_to_one_effect(
    world, point, occurrence
):
    clock, peers, dests, make, db = world
    seen = {"n": 0}

    def fault(p):
        if p == point:
            seen["n"] += 1
            if seen["n"] == occurrence:
                raise syn.Crash(p)

    ctl = make(fault=fault)
    g = grant(clock)
    try:
        ingest(ctl, "K1", "q", g)
        ctl.run_until_idle()
    except syn.Crash:
        pass
    if occurrence == 1:
        assert seen["n"] >= 1, "the crash point was never reached"
    clock.t += 60  # the dead process's leases lapse
    fresh = make()
    ingest(
        fresh, "K1", "q", g
    )  # the founder surface retries the same signed grant; a no-op
    fresh.run_until_idle()
    st = fresh.status("K1")
    assert st["coverage"] == [3, 3]
    assert len(rows(db, "SELECT * FROM reply WHERE kind='ASK'")) == 3
    assert len(rows(db, "SELECT * FROM reply WHERE kind='RECONCILE'")) == 1
    assert {o["state"] for o in st["outbox"]} == {"CONFIRMED"}
    assert all(n == 1 for d in dests.values() for n in d.sends.values()), (
        "a destination was sent twice"
    )


# --- Gate 8: verified destination receipts and ambiguous-send reconciliation --------------------------
def test_ack_lost_after_delivery_is_reconciled_by_lookup_without_a_second_send(world):
    clock, _, dests, make, _ = world
    dests["private"].lose_ack = 1
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    assert all(n == 1 for n in dests["private"].sends.values())
    assert {o["state"] for o in ctl.status("K1")["outbox"]} == {"CONFIRMED"}


def test_send_that_never_arrived_is_resent_with_the_same_token(world):
    clock, _, dests, make, _ = world
    dests["private"].drop = 1
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    token = next(iter(dests["private"].seen))
    assert dests["private"].sends[token] == 2
    assert {o["state"] for o in ctl.status("K1")["outbox"]} == {"CONFIRMED"}


def test_an_http_200_without_application_ack_is_never_confirmed(world):
    clock, _, dests, make, _ = world
    dests["private"].ack = False
    ctl = make(max_attempts=2)
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    states = {o["destination"]: o["state"] for o in ctl.status("K1")["outbox"]}
    assert states == {"private": "NEEDS_ATTENTION", "public": "CONFIRMED"}


# --- Gate 9: missing downstream obligations are recovered from durable state --------------------------
def test_missing_downstream_rows_are_re_derived(world):
    clock, _, dests, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    for _ in range(
        50
    ):  # step until the reconciled delivery is queued, then lose downstream state
        ctl.step()
        if ctl.status("K1")["outbox"]:
            break
    assert ctl.status("K1")["outbox"]
    c = sqlite3.connect(db)
    c.execute("DELETE FROM outbox")
    c.execute("DELETE FROM obligation WHERE kind='RECONCILE'")
    c.execute("DELETE FROM reply WHERE kind='RECONCILE'")
    c.commit()
    c.close()
    dests["private"].seen.clear(), dests["public"].seen.clear()
    ctl.run_until_idle()
    assert {o["state"] for o in ctl.status("K1")["outbox"]} == {"CONFIRMED"}


# --- Custody, dissent, transport identity, metrics ------------------------------------------------------
def test_public_destination_never_receives_private_text(world):
    clock, _, dests, make, _ = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    public = next(iter(dests["public"].seen.values()))
    assert "alpha" not in public and "beta" not in public
    assert json.loads(public)["peers_answered"] == 3
    private = next(iter(dests["private"].seen.values()))
    assert "alpha" in private and "beta" in private and "gamma" in private


def test_public_guard_refuses_private_content_directly(world):
    clock, _, _, make, _ = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    with ctl._tx() as c, pytest.raises(syn.Denied):
        ctl._put(c, "K1", "public", "x", "leak: alpha")


def test_dissent_transport_and_cross_critique_are_preserved(world):
    clock, peers, dests, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    assert len(rows(db, "SELECT * FROM reply WHERE kind='CRITIQUE'")) == 6
    text = next(iter(dests["private"].seen.values()))
    for needle in (
        "(api/m-alpha)",
        "(consumer/m-beta)",
        "CRITIQUE of a",
        "CRITIQUE of b",
    ):
        assert needle in text
    assert ctl.status("K1")["manual_relays"] == 0


def test_late_invalidation_delivers_a_correction_and_flags_the_reply(world):
    clock, _, dests, make, db = world
    ctl = make()
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    ctl.invalidate(syn._h("K1", "ASK", "b", ""), "provider retracted")
    ctl.run_until_idle()
    assert len(dests["private"].seen) == 2
    assert rows(db, "SELECT late_invalid FROM reply WHERE peer='b' AND kind='ASK'")[0][
        "late_invalid"
    ]


def test_an_exhausted_peer_is_dead_visible_and_does_not_stop_reconciliation(world):
    clock, peers, dests, make, _ = world
    peers["c"].fail_first = 99
    ctl = make(max_attempts=2)
    ingest(ctl, "K1", "q", grant(clock))
    ctl.run_until_idle()
    st = ctl.status("K1")
    assert st["coverage"] == [2, 3]
    assert [
        o["state"] for o in st["obligations"] if o["peer"] == "c" and o["kind"] == "ASK"
    ] == ["DEAD"]
    assert "ABSENT c ASK DEAD" in next(iter(dests["private"].seen.values()))


def test_malformed_peer_replies_are_rejected(world):
    clock, peers, _, make, _ = world
    peers["a"].cost = -5
    ctl = make(max_attempts=1)
    ingest(ctl, "K1", "q", grant(clock, peers=("a",)))
    ctl.run_until_idle()
    assert ctl.status("K1")["obligations"][0]["state"] == "DEAD"
