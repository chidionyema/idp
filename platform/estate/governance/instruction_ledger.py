"""The instruction ledger: the estate's constitutional memory, append-only (founder, 2026-12-01).

THE LAW OF INSTRUCTION CONSERVATION. Every accepted instruction stays accountable until its
obligation is verifiably fulfilled, explicitly superseded or authoritatively withdrawn. An agent
crashing, a repository disappearing, a ticket closed wrongly or a provider ceasing to exist does
not extinguish it: its state is a projection of this log, and the log only grows.

PURE FORM.

    e_n      = (n, kind, id, at, actor, body, prev = h_{n-1})
    h_n      = SHA-256(h_{n-1} || canonical(e_n))          h_0 = "0" * 64
    state(i) = fold(transition, [e in log | e.id = i])      a projection, never stored
    outstanding = { i | issued(i) and no terminal event for i }

Kinds and what each must carry:

    issued       text (verbatim), issuer, surface, authority     once per id: the text is immutable
    intent       intent                                          the purpose the text expresses
    obligation   obligation, deadline_s (<= 300 per step)        what the estate must accomplish
    relation     rel in {depends, contradicts, supersedes}, other
    evidence     cmd, exit, output_sha256, verifier             a receipt, not an assertion
    fulfilled    evidence (seq of an evidence event)             verifier != the fulfilling actor
    superseded   by (an issued id)
    withdrawn    authority = "founder"

Three refusals hold the law at append time: an event for an id never issued; a second `issued`
for an id (history is not rewritten, a correction is a new instruction that supersedes); any
event after a terminal one. `verify()` recomputes the chain, so an edited or deleted line breaks
it from that line on. Tickets and tasks are disposable projections of this log, never the log.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from typing import Any, Dict, Iterable, List, Optional

GENESIS = "0" * 64
TERMINAL = ("fulfilled", "superseded", "withdrawn")
KINDS = ("issued", "intent", "obligation", "relation", "evidence") + TERMINAL
RELATIONS = ("depends", "contradicts", "supersedes")
STEP_SLA_S = 300


class Refused(ValueError):
    """An append the law does not admit. The message names the rule."""


def default_path() -> str:
    home = os.environ.get("ESTATE_GOVERNANCE_HOME") or os.path.join(
        os.path.expanduser("~"), ".estate", "state"
    )
    return os.path.join(home, "instructions.jsonl")


def canonical(event: Dict[str, Any]) -> bytes:
    body = {k: v for k, v in event.items() if k != "hash"}
    return json.dumps(
        body, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode()


def chain(prev: str, event: Dict[str, Any]) -> str:
    return hashlib.sha256(prev.encode() + canonical(event)).hexdigest()


def read(path: str) -> List[Dict[str, Any]]:
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return [json.loads(line) for line in f if line.strip()]


def verify(events: List[Dict[str, Any]]) -> Optional[int]:
    """None when the chain holds; else the seq of the first event that breaks it."""
    prev = GENESIS
    for n, e in enumerate(events):
        if (
            e.get("seq") != n
            or e.get("prev") != prev
            or e.get("hash") != chain(prev, e)
        ):
            return n
        prev = e["hash"]
    return None


def project(events: Iterable[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Every instruction's current state, folded from the log."""
    out: Dict[str, Dict[str, Any]] = {}
    for e in events:
        i = e["id"]
        if e["kind"] == "issued":
            out[i] = {
                "id": i,
                "text": e["body"]["text"],
                "issuer": e["body"]["issuer"],
                "surface": e["body"]["surface"],
                "issued_at": e["at"],
                "state": "outstanding",
                "intent": None,
                "obligation": None,
                "relations": [],
                "evidence": [],
                "history": [],
            }
        rec = out[i]
        rec["history"].append((e["seq"], e["kind"], e["at"]))
        if e["kind"] == "intent":
            rec["intent"] = e["body"]["intent"]
        elif e["kind"] == "obligation":
            rec["obligation"] = e["body"]
        elif e["kind"] == "relation":
            rec["relations"].append(e["body"])
        elif e["kind"] == "evidence":
            rec["evidence"].append(e["seq"])
        elif e["kind"] in TERMINAL:
            rec["state"] = e["kind"]
    return out


def outstanding(events: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [r for r in project(events).values() if r["state"] == "outstanding"]


def _admit(
    events: List[Dict[str, Any]], kind: str, iid: str, actor: str, body: Dict
) -> None:
    if kind not in KINDS:
        raise Refused(f"unknown kind {kind!r}")
    state = project(events)
    if kind == "issued":
        if iid in state:
            raise Refused(
                f"{iid} is already issued: history is not rewritten; issue a new id"
            )
        for k in ("text", "issuer", "surface", "authority"):
            if not body.get(k):
                raise Refused(f"issued needs {k}")
        return
    if iid not in state:
        raise Refused(f"{iid} was never issued")
    if state[iid]["state"] != "outstanding":
        raise Refused(f"{iid} is {state[iid]['state']}: no transition after a terminal")
    if kind == "obligation":
        d = body.get("deadline_s")
        if (
            not body.get("obligation")
            or not isinstance(d, int)
            or not 0 < d <= STEP_SLA_S
        ):
            raise Refused(f"obligation needs text and deadline_s in 1..{STEP_SLA_S}")
    elif kind == "relation":
        if body.get("rel") not in RELATIONS or body.get("other") not in state:
            raise Refused(f"relation needs rel in {RELATIONS} and an issued other")
    elif kind == "evidence":
        for k in ("cmd", "exit", "output_sha256", "verifier"):
            if body.get(k) in (None, ""):
                raise Refused(f"evidence needs {k}")
    elif kind == "fulfilled":
        by_seq = {e["seq"]: e for e in events}
        ev = by_seq.get(body.get("evidence"))
        if not ev or ev["kind"] != "evidence" or ev["id"] != iid:
            raise Refused("fulfilled must cite an evidence event of this instruction")
        if ev["body"]["exit"] != 0:
            raise Refused("fulfilled cites evidence whose command failed")
        if ev["body"]["verifier"] == actor:
            raise Refused(
                "fulfilment is verified independently: verifier must not be the actor"
            )
    elif kind == "superseded":
        if body.get("by") not in state or body.get("by") == iid:
            raise Refused("superseded needs an issued instruction other than itself")
    elif kind == "withdrawn":
        if body.get("authority") != "founder":
            raise Refused("only the founder withdraws an instruction")


def append(
    path: str,
    kind: str,
    iid: str,
    actor: str,
    body: Dict[str, Any],
    at: Optional[str] = None,
) -> Dict[str, Any]:
    """Admit and append one event. Refuses a broken chain before writing anything."""
    events = read(path)
    broken = verify(events)
    if broken is not None:
        raise Refused(
            f"the ledger chain is broken at seq {broken}: nothing is appended to it"
        )
    _admit(events, kind, iid, actor, body)
    prev = events[-1]["hash"] if events else GENESIS
    event = {
        "seq": len(events),
        "kind": kind,
        "id": iid,
        "at": at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "actor": actor,
        "body": body,
        "prev": prev,
    }
    event["hash"] = chain(prev, event)
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "a") as f:
        f.write(json.dumps(event, sort_keys=True, ensure_ascii=False) + "\n")
    return event


def tip(path: str) -> str:
    events = read(path)
    return events[-1]["hash"] if events else GENESIS


# -- reconciliation: the mechanism that makes the ledger binding (founder, 2026-12-01) --------
#
# The ledger is immutable, reality is mutable, reconciliation is perpetual. reconcile() is a pure
# function of (log, ingress, now): every discrepancy between instruction, intent and reality is a
# finding with the corrective action that clears it. It runs every minute (scheduler/schedule.yml
# ai.estate.instruction-reconcile) and publishes refs/instructions/state; Chronos grades that
# ref's age as an obligation (legions/estate-clocks.json `instruction-reconcile`), so a stalled,
# failed or corrupted reconciler is itself a finding raised by a supervisor that does not run on
# the reconciler's host. Reconciliation is reconciled.

DIMENSIONS = (
    "instruction",
    "intent",
    "obligation",
    "execution",
    "reality",
    "temporal",
    "constitutional",
    "economic",
)
REVERIFY_S = 3600


def _ts(s: str) -> float:
    """Epoch seconds of a UTC stamp. calendar.timegm, never mktime: mktime reads local time."""
    import calendar

    return float(calendar.timegm(time.strptime(s, "%Y-%m-%dT%H:%M:%SZ")))


def reconcile(
    events: List[Dict[str, Any]],
    now: float,
    ingress: Iterable[Dict[str, Any]] = (),
    reverify_s: int = REVERIFY_S,
) -> List[Dict[str, Any]]:
    """Every discrepancy, one per (dimension, instruction), each with its corrective action."""
    out: List[Dict[str, Any]] = []

    def find(dim: str, iid: Optional[str], finding: str, action: str) -> None:
        out.append({"dimension": dim, "id": iid, "finding": finding, "action": action})

    broken = verify(events)
    if broken is not None:
        find(
            "constitutional",
            None,
            f"chain broken at seq {broken}",
            "appends are refused; restore the log from the published tip and re-append",
        )
        return out
    state = project(events)
    for rec in ingress:
        if rec.get("id") and rec["id"] not in state:
            find(
                "instruction",
                rec["id"],
                f"captured at {rec.get('ts')} on {rec.get('source', '?')} but never issued",
                "append issued with the verbatim text from the ingress record",
            )
    by_seq = {e["seq"]: e for e in events}
    for iid, rec in sorted(state.items()):
        if rec["state"] in ("superseded", "withdrawn"):
            continue
        age = now - _ts(rec["issued_at"])
        if rec["state"] == "fulfilled":
            last = max((by_seq[s] for s in rec["evidence"]), key=lambda e: e["seq"])
            if now - _ts(last["at"]) > reverify_s:
                find(
                    "temporal",
                    iid,
                    f"fulfilment evidence is {int(now - _ts(last['at']))} s old",
                    "re-run the evidence command; a failure issues a new instruction citing this one",
                )
            continue
        if rec["intent"] is None and age > STEP_SLA_S:
            find(
                "intent", iid, f"no intent derived after {int(age)} s", "append intent"
            )
        if rec["obligation"] is None and age > STEP_SLA_S:
            find(
                "obligation",
                iid,
                f"no obligation after {int(age)} s",
                "append obligation",
            )
            continue
        if rec["obligation"] is None:
            continue
        ob_at = max(
            _ts(e["at"]) for e in events if e["id"] == iid and e["kind"] == "obligation"
        )
        deadline = ob_at + rec["obligation"]["deadline_s"]
        evid = [by_seq[s] for s in rec["evidence"]]
        if evid and evid[-1]["body"]["exit"] != 0:
            find(
                "reality",
                iid,
                f"latest evidence exited {evid[-1]['body']['exit']}",
                "fix and re-run; append the new evidence",
            )
        elif not [e for e in evid if _ts(e["at"]) >= ob_at] and now > deadline:
            find(
                "execution",
                iid,
                f"obligation deadline passed {int(now - deadline)} s ago with no evidence",
                "dispatch the obligation to an executor and append its evidence",
            )
        elif evid and evid[-1]["body"]["exit"] == 0:
            find(
                "reality",
                iid,
                "passing evidence is not yet a fulfilment",
                "an independent verifier appends fulfilled citing it",
            )
    if state:
        find(
            "economic",
            None,
            "yield per instruction is not measured by the ledger",
            "UNMEASURED: unknown is not zero; Optimus owns the yield join",
        )
    return out


def snapshot(
    path: str, now: float, ingress: Iterable[Dict[str, Any]] = ()
) -> Dict[str, Any]:
    events = read(path)
    found = reconcile(events, now, ingress)
    state = project(events) if verify(events) is None else {}
    return {
        "reconciledAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        "tip": events[-1]["hash"] if events else GENESIS,
        "events": len(events),
        "chain": "intact" if verify(events) is None else f"broken at {verify(events)}",
        "outstanding": sorted(
            i for i, r in state.items() if r["state"] == "outstanding"
        ),
        "by_state": {
            s: sum(1 for r in state.values() if r["state"] == s)
            for s in ("outstanding",) + TERMINAL
        },
        "discrepancies": found,
    }


def main(argv: List[str]) -> int:
    import argparse

    ap = argparse.ArgumentParser(prog="instruction_ledger")
    ap.add_argument("verb", choices=("reconcile", "outstanding", "verify"))
    ap.add_argument("--path", default=default_path())
    ap.add_argument(
        "--publish", action="store_true", help="publish refs/instructions/state"
    )
    args = ap.parse_args(argv)
    if args.verb == "verify":
        broken = verify(read(args.path))
        print("intact" if broken is None else f"broken at seq {broken}")
        return 0 if broken is None else 1
    if args.verb == "outstanding":
        print(json.dumps([r["id"] for r in outstanding(read(args.path))]))
        return 0
    from . import ledger as gov_ledger

    snap = snapshot(
        args.path, time.time(), gov_ledger.read_jsonl(gov_ledger.prompts_path())
    )
    text = json.dumps(snap, indent=2, sort_keys=True) + "\n"
    print(text, end="")
    if args.publish:
        import importlib.machinery
        import importlib.util

        here = os.path.dirname(os.path.abspath(__file__))
        pub = os.path.join(here, "..", "..", "..", "bin", "idp-estate-clocks-publish")
        loader = importlib.machinery.SourceFileLoader("estate_clocks_publish", pub)
        spec = importlib.util.spec_from_loader("estate_clocks_publish", loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        mod.publish(
            text,
            ref="refs/instructions/state",
            file="state.json",
            msg="instruction reconciliation",
        )
    return 0 if snap["chain"] == "intact" else 1
