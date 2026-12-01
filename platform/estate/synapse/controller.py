"""SYNAPSE controller: one authorised founder ingress -> N peers -> cross-critique ->
reconciled private delivery, with no manual relay.

Transport-agnostic and stdlib-only. Peers (API models, consumer sessions, CLI peers) and
destinations (Telegram, GitHub metadata) are injected; the router, NATS/JetStream and Temporal
stay the owners of real transport and long-running orchestration. This module owns the part
the commission lists as regression gates: atomic idempotent ingress, unique obligations,
fenced leases, integer budget reservation, transactional outbox, ambiguous-send reconciliation.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor, wait
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Protocol

CRASH_POINTS = (
    "after_ingress",
    "after_reply",
    "after_send_mark",
    "after_send",
    "after_confirm",
)
TRANSPORTS = frozenset({"api", "consumer", "local"})
TERMINAL = frozenset({"DONE", "EXPIRED", "DENIED", "BUDGET_DENIED", "DEAD"})

SCHEMA = """
CREATE TABLE IF NOT EXISTS ingress(
 key TEXT PRIMARY KEY NOT NULL CHECK(key<>''), digest TEXT NOT NULL, principal TEXT NOT NULL,
 prompt TEXT NOT NULL, scope TEXT NOT NULL, expires_at REAL NOT NULL,
 cap_micro INTEGER NOT NULL, reserved_micro INTEGER NOT NULL DEFAULT 0,
 spent_micro INTEGER NOT NULL DEFAULT 0, manual_relays INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS obligation(
 id TEXT PRIMARY KEY NOT NULL CHECK(id<>''), ingress TEXT NOT NULL REFERENCES ingress(key),
 kind TEXT NOT NULL, peer TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, lease_until REAL NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0, reserved_micro INTEGER NOT NULL DEFAULT 0,
 reason TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS reply(
 obligation TEXT PRIMARY KEY NOT NULL REFERENCES obligation(id), ingress TEXT NOT NULL,
 peer TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, transport TEXT NOT NULL,
 model TEXT NOT NULL, text TEXT NOT NULL, digest TEXT NOT NULL, cost_micro INTEGER NOT NULL,
 late_invalid TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS outbox(
 id TEXT PRIMARY KEY NOT NULL CHECK(id<>''), ingress TEXT NOT NULL, destination TEXT NOT NULL,
 body TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 since REAL NOT NULL DEFAULT 0, receipt TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '');
"""


class SynapseError(Exception):
    pass


class Denied(SynapseError):
    pass


class IdempotencyConflict(SynapseError):
    pass


class Crash(SynapseError):
    """Simulated process death: raised by the fault hook, then every later write refuses."""


@dataclass(frozen=True)
class Grant:
    principal: str
    peers: tuple[str, ...]
    expires_at: float
    cap_micro: int


@dataclass(frozen=True)
class Reply:
    text: str
    cost_micro: int
    model: str
    transport: str


@dataclass(frozen=True)
class Receipt:
    message_id: str
    acked: bool


class Peer(Protocol):
    estimate_micro: int

    def call(self, invocation_id: str, prompt: str, timeout_s: float) -> Reply: ...


class Destination(Protocol):
    public: bool

    def send(self, token: str, body: str) -> Receipt: ...

    def confirm(self, token: str) -> bool: ...


@dataclass(frozen=True)
class Work:
    id: str
    ingress: str
    epoch: int
    kind: str
    peer: str
    prompt: str


def _h(*parts: str) -> str:
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


class DissentReconciler:
    """Deterministic reconciler: every answer and critique is kept verbatim, absences named."""

    estimate_micro = 0

    def call(self, invocation_id: str, prompt: str, timeout_s: float) -> Reply:
        doc = json.loads(prompt)
        lines = [f"SYNAPSE reconciliation of: {doc['prompt']}"]
        for r in doc["replies"]:
            tag = "ANSWER" if r["kind"] == "ASK" else f"CRITIQUE of {r['subject']}"
            flag = f" [INVALIDATED: {r['late_invalid']}]" if r["late_invalid"] else ""
            lines.append(
                f"- {r['peer']} ({r['transport']}/{r['model']}) {tag}{flag}: {r['text']}"
            )
        for a in doc["absent"]:
            lines.append(
                f"- ABSENT {a['peer']} {a['kind']} {a['state']}: {a['reason']}"
            )
        return Reply("\n".join(lines), 0, "dissent-preserving-v1", "local")


class Controller:
    def __init__(
        self,
        db_path: str,
        peers: dict[str, Peer],
        destinations: dict[str, Destination],
        verify: Callable[[str, Grant, bytes], bool],
        *,
        reconciler: Peer | None = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
        lease_s: float = 30.0,
        peer_timeout_s: float = 25.0,
        max_attempts: int = 3,
        workers: int = 0,
        fault: Callable[[str], None] | None = None,
    ) -> None:
        if not callable(verify):
            raise Denied("an ingress verifier is required (fail closed)")
        self.path, self.peers, self.dests, self.verify = (
            db_path,
            peers,
            destinations,
            verify,
        )
        self.reconciler = reconciler or DissentReconciler()
        self.clock, self.sleep = clock, sleep
        self.lease_s, self.peer_timeout_s, self.max_attempts = (
            lease_s,
            peer_timeout_s,
            max_attempts,
        )
        self.workers = workers
        self._fault_fn = fault
        self._dead = False
        self._pool = ThreadPoolExecutor(workers) if workers > 0 else None
        self._futures: dict[tuple[str, int], Future] = {}
        self._lock = threading.Lock()
        boot = sqlite3.connect(self.path, timeout=30)
        try:
            boot.execute("PRAGMA journal_mode=WAL")
            boot.executescript(SCHEMA)
        finally:
            boot.close()

    # ---- storage -----------------------------------------------------------------
    @contextmanager
    def _tx(self):
        if self._dead:
            raise Crash("process is dead")
        c = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        c.row_factory = sqlite3.Row
        try:
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("PRAGMA foreign_keys=ON")
            c.execute("BEGIN IMMEDIATE")
            yield c
            c.execute("COMMIT")
        except BaseException:
            if c.in_transaction:
                c.execute("ROLLBACK")
            raise
        finally:
            c.close()

    def _fault(self, point: str) -> None:
        if point not in CRASH_POINTS:
            raise SynapseError(f"unknown crash point {point}")
        if self._fault_fn is None:
            return
        try:
            self._fault_fn(point)
        except BaseException:
            self._dead = True
            raise

    # ---- ingress: persisted before ACK ---------------------------------------------
    def ingress(
        self, key: str, prompt: str, grant: Grant, signature: bytes = b""
    ) -> str:
        peers = sorted(set(grant.peers))
        digest = _h(
            json.dumps(
                [prompt, grant.principal, peers, grant.expires_at, grant.cap_micro],
                separators=(",", ":"),
            )
        )
        if not key or not self.verify(digest, grant, signature):
            raise Denied("unauthenticated ingress")
        now = self.clock()
        with self._tx() as c:
            row = c.execute("SELECT digest FROM ingress WHERE key=?", (key,)).fetchone()
            if row:
                if row["digest"] != digest:
                    raise IdempotencyConflict(key)
                return key
            if grant.expires_at <= now:
                raise Denied("authority expired")
            if not peers or any(p not in self.peers for p in peers):
                raise Denied("peer outside the declared set")
            if grant.cap_micro <= 0:
                raise Denied("no budget")
            c.execute(
                "INSERT INTO ingress(key,digest,principal,prompt,scope,expires_at,cap_micro)"
                " VALUES (?,?,?,?,?,?,?)",
                (
                    key,
                    digest,
                    grant.principal,
                    prompt,
                    json.dumps(peers),
                    grant.expires_at,
                    grant.cap_micro,
                ),
            )
            for p in peers:
                self._add(c, key, "ASK", p, "")
        self._fault("after_ingress")
        return key

    @staticmethod
    def _add(
        c: sqlite3.Connection, ing: str, kind: str, peer: str, subject: str
    ) -> None:
        c.execute(
            "INSERT OR IGNORE INTO obligation(id,ingress,kind,peer,subject,state)"
            " VALUES (?,?,?,?,?,'PENDING')",
            (_h(ing, kind, peer, subject), ing, kind, peer, subject),
        )

    # ---- derivation: downstream obligations from durable state (also the recovery path) --
    def _derive(self, c: sqlite3.Connection, ing: str) -> None:
        row = c.execute("SELECT scope FROM ingress WHERE key=?", (ing,)).fetchone()
        scope = json.loads(row["scope"])
        for r in c.execute(
            "SELECT peer FROM obligation WHERE ingress=? AND kind='ASK' AND state='DONE'",
            (ing,),
        ).fetchall():
            for p in scope:
                if p != r["peer"]:
                    self._add(c, ing, "CRITIQUE", p, r["peer"])
        obs = c.execute(
            "SELECT kind,state FROM obligation WHERE ingress=?", (ing,)
        ).fetchall()
        if all(
            o["state"] in TERMINAL for o in obs if o["kind"] != "RECONCILE"
        ) and not any(o["kind"] == "RECONCILE" for o in obs):
            self._add(c, ing, "RECONCILE", "reconciler", "")
        rec = c.execute(
            "SELECT state,reason FROM obligation WHERE ingress=? AND kind='RECONCILE'",
            (ing,),
        ).fetchone()
        if rec and rec["state"] == "DONE":
            self._enqueue(c, ing)
        elif rec and rec["state"] in TERMINAL:
            self._enqueue_closure(c, ing, rec["state"], rec["reason"])

    def _enqueue(self, c: sqlite3.Connection, ing: str) -> None:
        rid = _h(ing, "RECONCILE", "reconciler", "")
        rep = c.execute(
            "SELECT text,digest FROM reply WHERE obligation=?", (rid,)
        ).fetchone()
        i = c.execute(
            "SELECT spent_micro,scope FROM ingress WHERE key=?", (ing,)
        ).fetchone()
        answered = c.execute(
            "SELECT COUNT(*) n FROM obligation WHERE ingress=? AND kind='ASK' AND state='DONE'",
            (ing,),
        ).fetchone()["n"]
        meta = json.dumps(
            {
                "correlation": ing,
                "peers_answered": answered,
                "peers_in_scope": len(json.loads(i["scope"])),
                "reconciled_digest": rep["digest"],
                "spent_micro": i["spent_micro"],
            },
            sort_keys=True,
        )
        for name, d in self.dests.items():
            body = meta if d.public else rep["text"]
            self._put(c, ing, name, _h(ing, name, rep["digest"]), body)

    def _enqueue_closure(
        self, c: sqlite3.Connection, ing: str, state: str, reason: str
    ) -> None:
        body = json.dumps(
            {
                "correlation": ing,
                "closed_without_reconciliation": state,
                "reason": reason,
            }
        )
        for name in self.dests:
            self._put(c, ing, name, _h(ing, name, "closure", state), body)

    def _put(
        self, c: sqlite3.Connection, ing: str, dest: str, oid: str, body: str
    ) -> None:
        if self.dests[dest].public:
            for r in c.execute(
                "SELECT text FROM reply WHERE ingress=?", (ing,)
            ).fetchall():
                if r["text"] and r["text"] in body:
                    raise Denied("private content refused for a public destination")
        c.execute(
            "INSERT OR IGNORE INTO outbox(id,ingress,destination,body,state) VALUES (?,?,?,?,'PENDING')",
            (oid, ing, dest, body),
        )

    # ---- lease: expiry, scope and budget enforced at dispatch ------------------------
    def _lease(self, limit: int) -> list[Work]:
        now, work, touched = self.clock(), [], set()
        with self._tx() as c:
            rows = c.execute(
                "SELECT * FROM obligation WHERE state='PENDING' OR (state='LEASED' AND lease_until<=?)"
                " ORDER BY rowid",
                (now,),
            ).fetchall()
            for o in rows:
                ing = c.execute(
                    "SELECT * FROM ingress WHERE key=?", (o["ingress"],)
                ).fetchone()
                touched.add(o["ingress"])
                self._release(c, o)
                target = (
                    self.reconciler
                    if o["kind"] == "RECONCILE"
                    else self.peers.get(o["peer"])
                )
                verdict = None
                if ing["expires_at"] <= now:
                    verdict = ("EXPIRED", "authority expired before dispatch")
                elif o["kind"] != "RECONCILE" and o["peer"] not in json.loads(
                    ing["scope"]
                ):
                    verdict = ("DENIED", "peer outside scope at dispatch")
                elif target is None:
                    verdict = ("DENIED", "peer is not registered")
                elif o["attempts"] >= self.max_attempts:
                    verdict = ("DEAD", f"attempts exhausted: {o['reason']}")
                elif len(work) >= limit:
                    c.execute(
                        "UPDATE obligation SET state='PENDING' WHERE id=?", (o["id"],)
                    )
                    continue
                else:
                    ing = c.execute(
                        "SELECT * FROM ingress WHERE key=?", (o["ingress"],)
                    ).fetchone()
                    est = int(target.estimate_micro)
                    if (
                        ing["reserved_micro"] + ing["spent_micro"] + est
                        > ing["cap_micro"]
                    ):
                        verdict = (
                            "BUDGET_DENIED",
                            "aggregate budget would be exceeded",
                        )
                if verdict:
                    c.execute(
                        "UPDATE obligation SET state=?, reason=? WHERE id=?",
                        (*verdict, o["id"]),
                    )
                    continue
                epoch = o["epoch"] + 1
                c.execute(
                    "UPDATE obligation SET state='LEASED', epoch=?, lease_until=?, attempts=attempts+1,"
                    " reserved_micro=? WHERE id=?",
                    (epoch, now + self.lease_s, est, o["id"]),
                )
                c.execute(
                    "UPDATE ingress SET reserved_micro=reserved_micro+? WHERE key=?",
                    (est, o["ingress"]),
                )
                work.append(
                    Work(
                        o["id"],
                        o["ingress"],
                        epoch,
                        o["kind"],
                        o["peer"],
                        self._prompt(c, o, ing),
                    )
                )
            for ing_key in touched:
                self._derive(c, ing_key)
        return work

    @staticmethod
    def _release(c: sqlite3.Connection, o: sqlite3.Row) -> None:
        if o["reserved_micro"]:
            c.execute(
                "UPDATE ingress SET reserved_micro=reserved_micro-? WHERE key=?",
                (o["reserved_micro"], o["ingress"]),
            )
            c.execute("UPDATE obligation SET reserved_micro=0 WHERE id=?", (o["id"],))

    @staticmethod
    def _prompt(c: sqlite3.Connection, o: sqlite3.Row, ing: sqlite3.Row) -> str:
        if o["kind"] == "ASK":
            return ing["prompt"]
        if o["kind"] == "CRITIQUE":
            r = c.execute(
                "SELECT text FROM reply WHERE ingress=? AND kind='ASK' AND peer=?",
                (o["ingress"], o["subject"]),
            ).fetchone()
            return f"Critique this answer to: {ing['prompt']}\n---\n{r['text']}"
        replies = [
            {
                k: r[k]
                for k in (
                    "peer",
                    "kind",
                    "subject",
                    "transport",
                    "model",
                    "text",
                    "late_invalid",
                )
            }
            for r in c.execute(
                "SELECT * FROM reply WHERE ingress=? ORDER BY kind,peer,subject",
                (o["ingress"],),
            )
        ]
        absent = [
            {
                "peer": a["peer"],
                "kind": a["kind"],
                "state": a["state"],
                "reason": a["reason"],
            }
            for a in c.execute(
                "SELECT * FROM obligation WHERE ingress=? AND kind<>'RECONCILE' AND state<>'DONE'"
                " ORDER BY kind,peer,subject",
                (o["ingress"],),
            )
        ]
        return json.dumps(
            {"prompt": ing["prompt"], "replies": replies, "absent": absent}
        )

    # ---- execution: fenced completion ----------------------------------------------
    def _run(self, w: Work) -> None:
        target = self.reconciler if w.kind == "RECONCILE" else self.peers[w.peer]
        try:
            reply = target.call(
                w.id, w.prompt, self.peer_timeout_s
            )  # stable id across leases
            ok = (
                isinstance(reply.cost_micro, int)
                and not isinstance(reply.cost_micro, bool)
                and reply.cost_micro >= 0
                and reply.transport in TRANSPORTS
                and bool(reply.text.strip())
            )
            if not ok:
                raise SynapseError("peer reply failed validation")
        except Crash:
            raise
        except Exception as exc:
            self._fail(w, repr(exc)[:160])
            return
        self._fault("after_reply")
        self._complete(w, reply)

    def _fail(self, w: Work, reason: str) -> None:
        with self._tx() as c:
            o = c.execute("SELECT * FROM obligation WHERE id=?", (w.id,)).fetchone()
            if o["epoch"] == w.epoch and o["state"] == "LEASED":
                self._release(c, o)
                c.execute(
                    "UPDATE obligation SET state='PENDING', lease_until=0, reason=? WHERE id=?",
                    (reason, w.id),
                )

    def _complete(self, w: Work, reply: Reply) -> bool:
        with self._tx() as c:
            cur = c.execute(
                "UPDATE obligation SET state='DONE', lease_until=0 WHERE id=? AND epoch=? AND state='LEASED'",
                (w.id, w.epoch),
            )
            if (
                cur.rowcount == 0
            ):  # fenced out: the work was paid for but is not recorded
                c.execute(
                    "UPDATE ingress SET spent_micro=spent_micro+? WHERE key=?",
                    (reply.cost_micro, w.ingress),
                )
                return False
            o = c.execute("SELECT * FROM obligation WHERE id=?", (w.id,)).fetchone()
            subject = o["subject"]
            c.execute(
                "INSERT INTO reply(obligation,ingress,peer,kind,subject,transport,model,text,digest,cost_micro)"
                " VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    w.id,
                    w.ingress,
                    w.peer,
                    w.kind,
                    subject,
                    reply.transport,
                    reply.model,
                    reply.text,
                    _h(reply.text),
                    reply.cost_micro,
                ),
            )
            c.execute(
                "UPDATE ingress SET reserved_micro=reserved_micro-?, spent_micro=spent_micro+? WHERE key=?",
                (o["reserved_micro"], reply.cost_micro, w.ingress),
            )
            c.execute("UPDATE obligation SET reserved_micro=0 WHERE id=?", (w.id,))
            self._derive(c, w.ingress)
        return True

    def invalidate(self, obligation_id: str, reason: str) -> None:
        """Late invalidation of a recorded reply; a correction is delivered, dissent is kept."""
        with self._tx() as c:
            c.execute(
                "UPDATE reply SET late_invalid=? WHERE obligation=?",
                (reason, obligation_id),
            )
            r = c.execute(
                "SELECT ingress,peer FROM reply WHERE obligation=?", (obligation_id,)
            ).fetchone()
            body = json.dumps(
                {
                    "correlation": r["ingress"],
                    "invalidated_peer": r["peer"],
                    "reason": reason,
                }
            )
            for name in self.dests:
                self._put(
                    c,
                    r["ingress"],
                    name,
                    _h(r["ingress"], name, "invalid", obligation_id),
                    body,
                )

    # ---- delivery: transactional outbox, ambiguous-send reconciliation -------------
    def _deliver(self) -> int:
        now, acts = self.clock(), 0
        with self._tx() as c:
            c.execute(
                "UPDATE outbox SET state='AMBIGUOUS', reason='sender lease lapsed' WHERE state='SENDING' AND since<=?",
                (now - self.lease_s,),
            )
            claimed = []
            for r in c.execute(
                "SELECT * FROM outbox WHERE state='PENDING' ORDER BY rowid"
            ).fetchall():
                if r["attempts"] >= self.max_attempts:
                    c.execute(
                        "UPDATE outbox SET state='NEEDS_ATTENTION' WHERE id=?",
                        (r["id"],),
                    )
                else:
                    c.execute(
                        "UPDATE outbox SET state='SENDING', attempts=attempts+1, since=? WHERE id=?",
                        (now, r["id"]),
                    )
                    claimed.append(r)
        self._fault("after_send_mark")
        for r in claimed:
            acts += 1
            dest = self.dests[r["destination"]]
            try:
                rec = dest.send(r["id"], r["body"])
            except Crash:
                raise
            except Exception as exc:
                self._outbox(r["id"], "AMBIGUOUS", reason=repr(exc)[:160])
                continue
            self._fault("after_send")
            if rec.acked:
                self._outbox(r["id"], "CONFIRMED", receipt=rec.message_id)
            else:
                self._outbox(
                    r["id"], "PENDING", reason="not acknowledged at application level"
                )
            self._fault("after_confirm")
        with self._tx() as c:
            ambiguous = c.execute(
                "SELECT * FROM outbox WHERE state='AMBIGUOUS'"
            ).fetchall()
        for r in ambiguous:
            try:
                seen = self.dests[r["destination"]].confirm(r["id"])
            except Exception as exc:  # still ambiguous: say why, never close it
                self._note(r["id"], "confirm lookup failed: " + repr(exc)[:120])
                continue
            acts += 1
            if seen:
                self._outbox(r["id"], "CONFIRMED", receipt="reconciled-by-lookup")
            else:
                self._outbox(r["id"], "PENDING", reason="send not found at destination")
        return acts

    def _outbox(
        self, oid: str, state: str, receipt: str = "", reason: str = ""
    ) -> None:
        with self._tx() as c:
            c.execute(
                "UPDATE outbox SET state=?, receipt=?, reason=? WHERE id=? AND state IN ('SENDING','AMBIGUOUS')",
                (state, receipt, reason, oid),
            )

    # ---- driver ----------------------------------------------------------------------
    def recover(self) -> None:
        with self._tx() as c:
            for r in c.execute("SELECT key FROM ingress").fetchall():
                self._derive(c, r["key"])

    def step(self) -> int:
        self.recover()
        with self._lock:
            for k in [k for k, f in self._futures.items() if f.done()]:
                self._futures.pop(k).result()
            free = (self.workers - len(self._futures)) if self._pool else 1 << 30
        work = self._lease(max(free, 0))
        for w in work:
            if self._pool:
                with self._lock:
                    self._futures[(w.id, w.epoch)] = self._pool.submit(self._run, w)
            else:
                self._run(w)
        return len(work) + self._deliver()

    def drain(self, timeout: float = 10.0) -> None:
        with self._lock:
            pending = list(self._futures.values())
        wait(pending, timeout=timeout)

    def idle(self) -> bool:
        with self._tx() as c:
            busy = c.execute(
                "SELECT (SELECT COUNT(*) FROM obligation WHERE state IN ('PENDING','LEASED'))"
                " + (SELECT COUNT(*) FROM outbox WHERE state IN ('PENDING','SENDING','AMBIGUOUS')) n"
            ).fetchone()["n"]
        return busy == 0

    def run_until_idle(self, max_steps: int = 400) -> None:
        for _ in range(max_steps):
            self.recover()  # idle is judged after derivable downstream work is restored
            if self.idle():
                return
            if self.step() == 0:
                self.drain(0.05)
                self.sleep(self.lease_s / 2)
        raise SynapseError("did not reach idle")

    def status(self, key: str) -> dict:
        with self._tx() as c:
            i = c.execute("SELECT * FROM ingress WHERE key=?", (key,)).fetchone()
            obs = c.execute(
                "SELECT kind,peer,subject,state,reason FROM obligation WHERE ingress=?",
                (key,),
            ).fetchall()
            out = c.execute(
                "SELECT destination,state,receipt FROM outbox WHERE ingress=?", (key,)
            ).fetchall()
        asks = [o for o in obs if o["kind"] == "ASK"]
        return {
            "coverage": [sum(o["state"] == "DONE" for o in asks), len(asks)],
            "manual_relays": i["manual_relays"],
            "spent_micro": i["spent_micro"],
            "reserved_micro": i["reserved_micro"],
            "obligations": [dict(o) for o in obs],
            "outbox": [dict(o) for o in out],
        }
