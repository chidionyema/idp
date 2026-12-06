#!/usr/bin/env python3
"""critical-watch.py -- the estate-wide critical-function spine.

THE MANDATE. 2026-10-28. The founder: "we can't have critical functions failing, this is an
estate wide mandate so build the spine and use this to prove it" and "anything watching critical
function that dies needs alert and auto invocation of agent, with structured data to resolve".

WHAT WAS WRONG BEFORE. The estate had ~25 launchd jobs and nothing that watched any of them. The
disk watcher was the proof case: it was ALIVE (346 runs, exit 0, a fresh log every five minutes)
and it freed nothing, and the reclaim lock it held for 240 of every 300 seconds closed the door
every other agent needed. A watcher that cannot tell "alive" from "alive and useless" is not a
watcher, and nothing in the estate could raise an incident, alert a human, or wake an agent to
fix a dead critical function.

WHAT THIS IS. One generic detector over one declarative registry:

  * LIVENESS -- is the thing running? A heartbeat file, a socket, a port, an HTTP endpoint, a
    launchd label, a command, a file.
  * GOAL -- is it doing its job? Free space on a volume, a numeric field in a heartbeat. A
    function that is alive and missing its goal is FAILING, and that is the case the old disk
    watcher was.

THE VERDICTS are the certification plan's three (IDP_Production_Certification_Implementation_Plan_v1
.md, gate C11): PASS, FAIL, BLIND. BLIND is a first-class verdict, not a quiet PASS: a probe
that cannot be measured proves nothing, and reporting it as PASS is how a gate stops being a gate.

THE LOOP. A failure raises a structured incident (one JSON file per incident, a ledger, and a
latest.json), alerts (a macOS notification and ~/.estate/alerts/inbox.jsonl, the house pattern),
and wakes an agent to resolve it with the structured data attached -- through the estate's own
session door when it is up (sb start), and through the local claude lane when it is not, always
recording which one was used. Alerts and invocations are deduplicated and backed off (300s, then
600, 1200, 1800, capped), so a function that stays dead does not spawn an agent storm.

EXIT CODES. 0 every function PASSes; 1 at least one FAILs; 2 at least one is BLIND and none
FAILs. A spine that cannot fail is not a spine.
"""

from __future__ import annotations

import argparse
import importlib.util
import hashlib
import math
import json
import os
import socket
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


def _load_clock_guard():
    """Load the sibling clock-guard module by path (the runtime mirror keeps them side by side)."""
    path = Path(__file__).resolve().parent / "clock-guard.py"
    spec = importlib.util.spec_from_file_location("clock_guard", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load clock-guard.py next to {__file__}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


clock_guard = _load_clock_guard()

STATE = Path(os.environ.get("ESTATE_STATE_DIR", str(Path.home() / ".estate")))
INCIDENTS = STATE / "incidents"
INBOX = STATE / "alerts" / "inbox.jsonl"
HEARTBEAT = STATE / "heartbeats" / "critical-watch.json"
LEDGER = INCIDENTS / "ledger.jsonl"
LATEST = INCIDENTS / "latest.json"
BACKOFF_STATE = INCIDENTS / "state.json"
INVOKE = Path(
    os.environ.get(
        "CRITICAL_WATCH_INVOKE",
        str(Path(__file__).resolve().parent / "agent-invoke.sh"),
    )
)
# 300, 600, 1200, 1800 -- a function that stays dead must not spawn an agent every minute.
BACKOFF_LADDER = (300, 600, 1200, 1800)

PASS, FAIL, BLIND = "PASS", "FAIL", "BLIND"


def now_iso() -> str:
    """An ISO stamp the estate can trust.

    The host clock is not trusted by default: on 2026-10-29 it read 2024-01-01 for about
    nineteen minutes, and this file's incident ids and detected_at stamps carried that date into
    the estate's incident ledger. clock-guard compares the wall clock against the last trusted
    reading and the estate's own incident ledger, and when the wall clock is untrustworthy this
    returns the projection instead."""
    return clock_guard.stamp()


def wall_now() -> datetime:
    """The estate's trusted wall clock, as a datetime (see clock-guard)."""
    return datetime.fromtimestamp(clock_guard.trusted_epoch(), tz=timezone.utc)


def expand(path: str) -> Path:
    """Expand a registry path, honouring the estate's state root.

    A registry path is written as ~/.estate/<something>, because that is where the estate's
    state lives. The state root is configurable (ESTATE_STATE_DIR), so a path under ~/.estate is
    resolved INSIDE the configured root -- otherwise a detector running against a temporary
    estate would measure the real one, and the test would be testing the founder's laptop.
    """
    p = Path(os.path.expanduser(os.path.expandvars(path)))
    home = str(Path.home())
    prefix = home + "/.estate"
    if str(p) == prefix or str(p).startswith(prefix + "/"):
        return Path(str(STATE) + str(p)[len(prefix) :])
    return p


def registry_path(explicit: str | None) -> Path | None:
    """Where the registry is, in order of preference.

    The installed copy lives in ~/.estate/libexec, where the repo's layout (parents[3]) is not
    there, so the runtime tree's catalog/ is the honest answer for an installed detector; the
    repo's own catalog/ is the answer when it runs from a checkout. An explicit --registry wins.
    """
    candidates = []
    if explicit:
        # An explicit registry that is not there is BLIND, not a reason to quietly measure a
        # different one: the caller named the registry, and measuring another one would report
        # the estate's functions when the caller asked about something else.
        path = expand(explicit)
        return path if path.is_file() else None
    env = os.environ.get("CRITICAL_WATCH_REGISTRY", "").strip()
    if env:
        path = expand(env)
        if path.is_file():
            return path
        return None
    here = Path(__file__).resolve()
    candidates.append(here.parents[3] / "catalog" / "critical-functions.json")
    candidates.append(STATE / "runtime/idp/catalog/critical-functions.json")
    candidates.append(STATE / "critical-functions.json")
    for c in candidates:
        if c.is_file():
            return c
    return None


# --------------------------------------------------------------------------- probes


def probe_liveness(spec: dict) -> tuple[str, str, dict]:
    """(verdict, why, evidence). BLIND when the probe cannot be measured."""
    kind = spec.get("type", "")
    ev: dict = {"type": kind}
    try:
        if kind == "heartbeat_file":
            path = expand(spec["path"])
            ev["path"] = str(path)
            max_age = int(spec.get("max_age_s", 180))
            ev["max_age_s"] = max_age
            if not path.is_file():
                return FAIL, f"the heartbeat file {path} does not exist", ev
            try:
                data = json.loads(path.read_text())
            except (OSError, json.JSONDecodeError) as exc:
                return BLIND, f"the heartbeat file {path} could not be read: {exc}", ev
            at = data.get("at")
            ev["at"] = at
            ev["state"] = data.get("state")
            if not at:
                return BLIND, f"the heartbeat file {path} has no 'at'", ev
            try:
                when = datetime.fromisoformat(str(at).replace("Z", "+00:00"))
            except ValueError:
                return BLIND, f"the heartbeat 'at' ({at}) is not a timestamp", ev
            age = (wall_now() - when).total_seconds()
            ev["age_s"] = int(age)
            if age > max_age:
                return FAIL, f"the heartbeat is {int(age)}s old (max {max_age}s)", ev
            if age < -60:
                return BLIND, f"the heartbeat is stamped {int(-age)}s in the future", ev
            return PASS, f"the heartbeat is {int(age)}s old", ev
        if kind == "unix_socket":
            path = expand(spec["path"])
            ev["path"] = str(path)
            if not path.exists():
                return FAIL, f"the socket {path} does not exist", ev
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(3)
            try:
                s.connect(str(path))
            except OSError as exc:
                return FAIL, f"the socket {path} refused the connection: {exc}", ev
            finally:
                s.close()
            return PASS, "the socket accepted a connection", ev
        if kind == "tcp":
            host, port = spec["host"], int(spec["port"])
            ev["host"], ev["port"] = host, port
            s = socket.socket()
            s.settimeout(3)
            try:
                s.connect((host, port))
            except OSError as exc:
                return FAIL, f"{host}:{port} refused the connection: {exc}", ev
            finally:
                s.close()
            return PASS, f"{host}:{port} accepted a connection", ev
        if kind == "http":
            url = spec["url"]
            ev["url"] = url
            # Only http and https are ever opened: the registry is estate-owned, and a file:
            # or custom scheme there would read the disk instead of probing a service.
            if not str(url).startswith(("http://", "https://")):
                return FAIL, f"{url} is not an http or https URL: not probed", ev
            req = urllib.request.Request(url, method="GET")  # noqa: S310 -- scheme checked above
            try:
                with urllib.request.urlopen(  # noqa: S310 -- scheme checked above
                    req, timeout=int(spec.get("timeout_s", 5))
                ) as r:
                    status = r.status
            except urllib.error.HTTPError as exc:
                status = exc.code
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                return FAIL, f"{url} did not answer: {exc}", ev
            ev["status"] = status
            want = int(spec.get("expect_status", 200))
            if status != want:
                return FAIL, f"{url} answered {status}, expected {want}", ev
            return PASS, f"{url} answered {status}", ev
        if kind == "launchd":
            label = spec["label"]
            ev["label"] = label
            uid = os.getuid()
            p = subprocess.run(  # noqa: S603 -- constant binary, argv built here
                ["/bin/launchctl", "print", f"gui/{uid}/{label}"],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if p.returncode != 0:
                return FAIL, f"the launchd job {label} is not loaded", ev
            if "state = running" not in p.stdout:
                return FAIL, f"the launchd job {label} is loaded but not running", ev
            return PASS, f"the launchd job {label} is running", ev
        if kind == "command":
            argv = list(spec["argv"])
            ev["argv"] = argv
            try:
                p = subprocess.run(  # noqa: S603 -- the registry is estate-owned; argv is a list, no shell
                    argv,
                    capture_output=True,
                    text=True,
                    timeout=int(spec.get("timeout_s", 20)),
                )
            except (OSError, subprocess.SubprocessError) as exc:
                return FAIL, f"{argv[0]} could not be run: {exc}", ev
            ev["rc"] = p.returncode
            if p.returncode != int(spec.get("expect_rc", 0)):
                return FAIL, f"{argv[0]} exited {p.returncode}", ev
            return PASS, f"{argv[0]} exited {p.returncode}", ev
        if kind == "file":
            path = expand(spec["path"])
            ev["path"] = str(path)
            if not path.exists():
                return FAIL, f"{path} does not exist", ev
            return PASS, f"{path} exists", ev
    except (KeyError, ValueError, TypeError) as exc:
        return BLIND, f"the probe is malformed: {exc}", ev
    return BLIND, f"unknown probe type '{kind}'", ev


def probe_goal(spec: dict | None) -> tuple[str | None, str, dict]:
    """(verdict or None when there is no goal, why, evidence)."""
    if not spec:
        return None, "no goal declared", {}
    kind = spec.get("type", "")
    ev: dict = {"type": kind}
    try:
        if kind == "free_space_mb":
            path = spec.get("path", "/System/Volumes/Data")
            ev["path"] = path
            st = os.statvfs(path)
            free = int(st.f_bavail * st.f_frsize / (1024 * 1024))
            ev["free_mb"] = free
            want = int(spec["min_mb"])
            ev["min_mb"] = want
            if free < want:
                return FAIL, f"only {free}MB free on {path}, the floor is {want}MB", ev
            return PASS, f"{free}MB free on {path} (floor {want}MB)", ev
        if kind == "heartbeat_field_min":
            path = expand(spec["path"])
            field = spec["field"]
            want = float(spec["min"])
            ev["path"], ev["field"], ev["min"] = str(path), field, want
            if not path.is_file():
                return FAIL, f"the heartbeat file {path} does not exist", ev
            try:
                data = json.loads(path.read_text())
            except (OSError, json.JSONDecodeError) as exc:
                return BLIND, f"the heartbeat file {path} could not be read: {exc}", ev
            if field not in data:
                return BLIND, f"the heartbeat has no '{field}'", ev
            value = data[field]
            ev["value"] = value
            if not isinstance(value, (int, float)):
                return BLIND, f"the heartbeat's '{field}' is not a number", ev
            if float(value) < want:
                return FAIL, f"'{field}' is {value}, the floor is {want}", ev
            return PASS, f"'{field}' is {value} (floor {want})", ev
        if kind == "launchd_running":
            label = spec["label"]
            ev["label"] = label
            uid = os.getuid()
            p = subprocess.run(  # noqa: S603 -- constant binary, argv built here
                ["/bin/launchctl", "print", f"gui/{uid}/{label}"],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if p.returncode != 0:
                return FAIL, f"the launchd job {label} is not loaded", ev
            if "state = running" not in p.stdout:
                return FAIL, f"the launchd job {label} is loaded but not running", ev
            return PASS, f"the launchd job {label} is running", ev
        if kind == "parallel_agent_capacity":
            # THE PARALLEL-CAPACITY MODEL, AS A MEASUREMENT.
            #
            # The founder, 2026-10-29: "scale means the number of agents we can run in
            # parallel", and "look why are we even checking out worktrees on this mac book,
            # i think we cant scale like this". The answer is arithmetic, and it is the
            # estate's to measure rather than assume:
            #
            #   capacity = (free_mb - reserve_mb) / per_agent_mb
            #
            # `reserve_mb` is the executor's own floor (1500MB): below it, every agent's door
            # is closed, so that space is not available to an agent at all. `per_agent_mb` is
            # the measured cost of ONE more agent's checkout -- the thing that has to be
            # measured, because it is the number the whole scale model rests on.
            #
            # A capacity model that is not a measurement is a story. So this goal measures
            # the free space, divides it by the per-agent cost the registry declares, and
            # FAILS when the estate can no longer host the number of parallel agents it
            # says it needs. The per-agent cost in the registry is the MEASURED one, and
            # `bin/idp-estate-capacity` prints the measurement that produced it.
            path = spec.get("path", "/System/Volumes/Data")
            ev["path"] = path
            st = os.statvfs(path)
            free = int(st.f_bavail * st.f_frsize / (1024 * 1024))
            reserve = int(spec.get("reserve_mb", 1500))
            per_agent = int(spec["per_agent_mb"])
            want = int(spec["min_agents"])
            ev["free_mb"], ev["reserve_mb"] = free, reserve
            ev["per_agent_mb"], ev["min_agents"] = per_agent, want
            if per_agent <= 0:
                return BLIND, "the per-agent cost is not a positive number", ev
            capacity = max(0, (free - reserve) // per_agent)
            ev["capacity_agents"] = capacity
            if capacity < want:
                return (
                    FAIL,
                    f"{free}MB free on {path} leaves room for {capacity} parallel agent(s) "
                    f"at {per_agent}MB each ({reserve}MB is the executor's floor), "
                    f"and the estate needs {want}",
                    ev,
                )
            return (
                PASS,
                f"{free}MB free on {path} leaves room for {capacity} parallel agent(s) "
                f"at {per_agent}MB each (the estate needs {want})",
                ev,
            )
        if kind == "worktree_count":
            # The sprawl, counted. Each registered worktree is one more agent's checkout
            # sitting on the laptop, and the count is the cheapest honest measure of the
            # estate's local parallelism.
            roots = spec.get("roots") or []
            if isinstance(roots, str):
                roots = [roots]
            count = 0
            seen = []
            for root in roots:
                rp = expand(root)
                if not rp.is_dir():
                    continue
                for child in rp.iterdir():
                    if child.is_dir():
                        count += 1
                        seen.append(str(child))
            ev["roots"] = [str(expand(r)) for r in roots]
            ev["count"] = count
            want_max = int(spec["max"])
            ev["max"] = want_max
            if count > want_max:
                return (
                    FAIL,
                    f"{count} agent checkout(s) are registered under the estate's worktree "
                    f"roots, and the budget is {want_max}",
                    ev,
                )
            return PASS, f"{count} agent checkout(s) against a budget of {want_max}", ev
        if kind == "git_head_is":
            # The runtime tree's freshness. MEASURED 2026-10-28: the tree rolled back to an
            # old commit and the spine went BLIND because the registry it reads was not in
            # that commit. The rollback was visible nowhere; this goal is where it becomes
            # visible.
            repo = expand(spec["repo"])
            ref = spec.get("ref", "origin/main")
            ev["repo"], ev["ref"] = str(repo), ref
            if not repo.is_dir():
                return BLIND, f"the repository {repo} does not exist", ev

            def _rev(refname: str) -> str:
                p = subprocess.run(  # noqa: S603 -- constant binary, argv built here
                    ["git", "-C", str(repo), "rev-parse", refname],  # noqa: S607 -- git from PATH
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                return p.stdout.strip() if p.returncode == 0 else ""

            head = _rev("HEAD")
            other = _rev(ref)
            if not head or not other:
                return (
                    BLIND,
                    f"the repository {repo} could not resolve HEAD and {ref}",
                    ev,
                )
            ev["head"], ev["ref_sha"] = head, other
            if head != other:
                return (
                    FAIL,
                    f"the runtime tree is at {head[:12]} but {ref} is at {other[:12]}: "
                    "the estate is running code that is not on main",
                    ev,
                )
            return PASS, f"the runtime tree is at {head[:12]}, the same as {ref}", ev
    except (KeyError, ValueError, TypeError, OSError) as exc:
        return BLIND, f"the goal probe is malformed: {exc}", ev
    return BLIND, f"unknown goal type '{kind}'", ev


# --------------------------------------------------------------------------- the loop


def check_function(fn: dict, kind: str = "function") -> dict:
    """One entry's verdict, with the evidence that produced it.

    `kind` is "function" or "assumption". The two are measured the same way and cost the
    same to reason about; the difference is what the founder asked for on 2026-10-29: "we
    need to know this when our underlying assumtions break". A function is something the
    estate RUNS; an assumption is something the estate BELIEVES (that the disk can hold N
    parallel agents, that the runtime tree is on main, that the session plane answers). A
    broken assumption is invisible by construction -- nothing crashes when the estate's
    capacity quietly halves -- so it gets the same incident, the same alert and the same
    agent invocation as a dead function.
    """
    live_v, live_why, live_ev = probe_liveness(fn.get("liveness", {}))
    goal_v, goal_why, goal_ev = probe_goal(fn.get("goal"))
    if live_v == FAIL:
        verdict = FAIL
    elif live_v == BLIND:
        verdict = BLIND
    elif goal_v == FAIL:
        verdict = FAIL
    elif goal_v == BLIND:
        verdict = BLIND
    else:
        verdict = PASS
    why = live_why if live_v != PASS else goal_why
    return {
        "id": fn.get("id"),
        "kind": kind,
        "title": fn.get("title", fn.get("id")),
        "severity": fn.get("severity", "critical"),
        "verdict": verdict,
        "why": why,
        # `invoke: false` means: tell the founder, do not wake an agent. It is for an
        # assumption the estate cannot fix by itself (a cluster that is down, a service the
        # founder owns), where an agent woken every backoff step is a cost and a nuisance.
        "invoke": bool(fn.get("invoke", True)),
        "liveness": {"verdict": live_v, "why": live_why, "evidence": live_ev},
        "goal": {"verdict": goal_v, "why": goal_why, "evidence": goal_ev},
        "remediation": fn.get("remediation", {}),
    }


def alert(source: str, level: str, msg: str) -> None:
    """The house alert: the inbox every surface reads, and a notification the founder sees."""
    try:
        INBOX.parent.mkdir(parents=True, exist_ok=True)
        with INBOX.open("a") as fh:
            fh.write(
                json.dumps(
                    {"ts": time.time(), "source": source, "level": level, "msg": msg}
                )
                + "\n"
            )
    except OSError:
        pass
    try:
        safe = msg.replace("\\", "").replace('"', "'")[:180]
        subprocess.run(  # noqa: S603 -- constant binary, the message is quoted and truncated above
            [
                "/usr/bin/osascript",
                "-e",
                f'display notification "{safe}" with title "Estate spine" sound name "Basso"',
            ],
            capture_output=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def load_backoff() -> dict:
    try:
        return json.loads(BACKOFF_STATE.read_text())
    except (OSError, json.JSONDecodeError):
        return {}


def save_backoff(state: dict) -> None:
    try:
        INCIDENTS.mkdir(parents=True, exist_ok=True)
        tmp = BACKOFF_STATE.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=1))
        os.replace(tmp, BACKOFF_STATE)
    except OSError:
        pass


def invoke_agent(fn: dict, incident: dict) -> dict:
    """Wake an agent to resolve this, with the structured data attached.

    The session door (sb start) is the estate's own plane and is tried first; it is down at the
    moment (Temporal unreachable), so the local claude lane is the fallback. Which one was used is
    recorded in the incident, because a claim of "an agent was invoked" that does not say how is
    not a claim.
    """
    remediation = fn.get("remediation", {})
    task = remediation.get("task") or f"Resolve the failure of {fn.get('id')}."
    payload = {
        "incident": incident,
        "task": task,
        "runner": remediation.get("runner", "claude"),
        "repo": remediation.get("repo"),
        "budget": remediation.get("budget", 20),
    }
    try:
        proc = subprocess.run(  # noqa: S603 -- constant binary and script path, the payload is passed as one argument
            [
                "/bin/bash",
                str(INVOKE),
                "--json",
                str(json.dumps(payload)),
            ],
            capture_output=True,
            text=True,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {
            "invoked": False,
            "error": f"the invocation door could not be run: {exc}",
        }
    out = (proc.stdout or "").strip()
    try:
        result = json.loads(out.splitlines()[-1]) if out else {}
    except (json.JSONDecodeError, IndexError):
        result = {}
    result.setdefault("invoked", False)
    result["rc"] = proc.returncode
    if not result.get("invoked") and proc.stderr:
        result["stderr"] = proc.stderr.strip()[-300:]
    return result


def raise_incident(fn: dict, result: dict, state: dict, dry_run: bool) -> dict | None:
    """The incident, the alert and the invocation -- deduplicated and backed off."""
    fid = result["id"]
    row = state.get(fid, {})
    now = time.time()
    last = float(row.get("last_alert", 0))
    backoff = int(row.get("backoff_s", BACKOFF_LADDER[0]))
    count = int(row.get("count", 0))
    if now - last < backoff:
        # Still inside the backoff: the incident is recorded, but nobody is woken again. A dead
        # function must not spawn an agent storm.
        result["suppressed_until"] = int(last + backoff)
        return None

    incident = {
        "id": f"{fid}-{clock_guard.stamp().replace('-', '').replace(':', '')}",
        "function": fid,
        "title": result["title"],
        "severity": result["severity"],
        "verdict": result["verdict"],
        "detected_at": now_iso(),
        "why": result["why"],
        "evidence": {"liveness": result["liveness"], "goal": result["goal"]},
        "occurrences": count + 1,
    }
    if dry_run:
        return incident

    INCIDENTS.mkdir(parents=True, exist_ok=True)
    try:
        (INCIDENTS / f"{incident['id']}.json").write_text(
            json.dumps(incident, indent=1)
        )
    except OSError:
        pass
    try:
        with LEDGER.open("a") as fh:
            fh.write(json.dumps(incident) + "\n")
    except OSError:
        pass

    level = "error" if result["verdict"] == FAIL else "warning"
    if result["verdict"] == FAIL and result.get("invoke", True):
        # A dead critical function gets an agent with the structured data to resolve it. A BLIND
        # probe is a measurement that could not be made: it is alerted, but no agent is woken for
        # it -- the function may be perfectly well.
        incident["invocation"] = invoke_agent(fn, incident)
    elif result["verdict"] == FAIL:
        incident["invocation"] = {
            "invoked": False,
            "reason": "the registry says this one is alerted, not fixed by an agent",
        }
    else:
        incident["invocation"] = {
            "invoked": False,
            "reason": "BLIND: no agent is woken for a probe that could not be measured",
        }

    alert(
        "critical-watch",
        level,
        f"{fid}: {result['verdict']} -- {result['why']} (incident {incident['id']})",
    )
    try:
        LATEST.write_text(json.dumps(incident, indent=1))
    except OSError:
        pass

    state[fid] = {
        "last_alert": now,
        "count": count + 1,
        "backoff_s": min(backoff * 2, BACKOFF_LADDER[-1]),
        "last_incident": incident["id"],
    }
    return incident


def _alert_missing_registry(msg: str) -> None:
    """The registry itself is missing or unreadable: say so loudly, and say it where a human sees it.

    This is the one failure the spine cannot report through its normal path, because the normal
    path needs the registry. So it writes the alert by hand, to the same inbox, and raises a
    macOS notification, and it does NOT wake an agent: with no registry there is no structured
    remediation to attach, and a claude run with no data is a cost and a nuisance.
    """
    try:
        INBOX.parent.mkdir(parents=True, exist_ok=True)
        row = {
            "at": now_iso(),
            "source": "critical-watch",
            "level": "error",
            "message": f"the spine's own registry is missing: {msg}",
        }
        with INBOX.open("a") as fh:
            fh.write(json.dumps(row) + "\n")
    except OSError:
        pass
    try:
        safe = msg.replace("\\", "").replace('"', "'")[:180]
        subprocess.run(  # noqa: S603 -- constant binary, the message is quoted and truncated above
            [
                "/usr/bin/osascript",
                "-e",
                f'display notification "{safe}" with title "Estate spine" sound name "Basso"',
            ],
            capture_output=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def write_heartbeat(summary: dict) -> None:
    payload = {"at": now_iso(), "pid": os.getpid(), **summary}
    try:
        HEARTBEAT.parent.mkdir(parents=True, exist_ok=True)
        tmp = HEARTBEAT.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, indent=1))
        os.replace(tmp, HEARTBEAT)
    except OSError:
        pass


def learn_margin(history, now, margin):
    """Learn numeric headroom, without changing the underlying verdict."""
    def finite(x):
        return type(x) in (int, float) and math.isfinite(x)

    unknown = {"state": "unknown", "authority": "advisory_only"}
    if not finite(now) or not finite(margin):
        return [], unknown
    rows = []
    for row in history[-31:] if isinstance(history, list) else []:
        if (not isinstance(row, list) or len(row) != 2 or not all(finite(x) for x in row)
                or row[0] >= now or (rows and row[0] <= rows[-1][0])):
            rows = []
            break
        rows.append(row)
    rows.append([now, margin])
    if len(rows) < 12 or now - rows[0][0] < 60:
        return rows, unknown
    gaps = [b[0] - a[0] for a, b in zip(rows, rows[1:])]
    cadence = statistics.median(gaps)
    if cadence <= 0 or max(gaps) > 3 * cadence or cadence > 3600:
        return [rows[-1]], unknown

    def slope(xs):
        return statistics.median((b[1] - a[1]) / (b[0] - a[0]) for a, b in zip(xs, xs[1:]))

    errors, baseline = [], []
    for i in range(len(rows) - 4, len(rows)):
        a, b = rows[i - 1], rows[i]
        errors.append(abs(a[1] + slope(rows[:i]) * (b[0] - a[0]) - b[1]))
        baseline.append(abs(a[1] - b[1]))
    speed = slope(rows[:-4])
    mae = statistics.mean(errors)
    if not math.isfinite(speed) or not math.isfinite(mae) or mae >= statistics.mean(baseline):
        return rows, unknown
    crossing = margin / -speed if speed < 0 and margin > 0 else None
    horizon = min(3600, 4 * cadence)
    return rows, {"state": "validated_trend", "authority": "advisory_only",
                  "observations": len(rows), "margin_per_second": speed,
                  "holdout_mae": mae, "baseline_mae": statistics.mean(baseline),
                  "horizon_s": horizon,
                  "predicted_crossing_s": crossing if crossing is not None and crossing <= horizon else None}


def forecast_resources(entries, results, now, previous):
    """Reuse the existing heartbeat; never promote a probe or wake an agent from a forecast."""
    old = previous if isinstance(previous, dict) else {}
    retained = {}
    forecasts = {}
    for (kind, fn), row in zip(entries, results):
        key = kind + ":" + str(row["id"])
        # Bind source and threshold configuration. Changed budgets or sources reset learning.
        for axis in ("liveness", "goal"):
            probe = row[axis]
            evidence = probe["evidence"]
            typ = evidence.get("type")
            pair = {
                "free_space_mb": ("free_mb", "min_mb"),
                "parallel_agent_capacity": ("capacity_agents", "min_agents"),
                "heartbeat_field_min": ("value", "min"),
                "heartbeat_file": ("max_age_s", "age_s"),
                "worktree_count": ("max", "count"),
            }.get(typ)
            if pair is None:
                continue
            identity = key + ":" + axis
            cohort = hashlib.sha256(json.dumps(fn.get(axis), sort_keys=True).encode()).hexdigest()
            record = old.get(identity, {})
            if not isinstance(record, dict):
                record = {}
            history = record.get("rows", []) if record.get("cohort") == cohort else []
            values = [evidence.get(field) for field in pair]
            if (probe["verdict"] not in (PASS, FAIL) or
                    not all(type(x) in (int, float) and math.isfinite(x) for x in values)):
                values = [None, None]
            margin = values[0] - values[1] if values[0] is not None else None
            rows, prediction = learn_margin(history, now, margin)
            retained[identity] = {"cohort": cohort, "rows": rows}
            forecasts[identity] = {"type": typ, **prediction}
    return retained, forecasts


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="critical-watch", description=__doc__.split("\n")[0]
    )
    ap.add_argument("--registry", help="path to catalog/critical-functions.json")
    ap.add_argument("--json", action="store_true", help="print the summary as JSON")
    ap.add_argument(
        "--dry-run", action="store_true", help="measure and report; raise nothing"
    )
    ap.add_argument("--only", help="check one function id")
    a = ap.parse_args(argv)

    reg_path = registry_path(a.registry)
    if reg_path is None:
        # A MISSING REGISTRY IS AN ALERT, NOT A SILENT BLIND. Measured 2026-10-28: the runtime
        # tree rolled back to a commit without catalog/critical-functions.json, the detector
        # found no registry, and it printed BLIND into a log nobody read -- so the estate's
        # entire watch surface went dark without a word to anyone. The founder, 2026-10-29:
        # "we need to know this when our underlying assumptions break". A spine that cannot
        # find its own registry has lost the ability to watch anything, and that is the most
        # urgent thing it can report.
        msg = "no critical-functions registry found (looked in the repo, the runtime tree and $CRITICAL_WATCH_REGISTRY)"
        if a.json:
            print(json.dumps({"verdict": FAIL, "error": msg}))
        else:
            print(f"FAIL {msg}")
        write_heartbeat({"state": "blind", "error": msg})
        if not a.dry_run:
            _alert_missing_registry(msg)
        # FAIL is rc 1 (measured 2026-10-29: this returned 2, which the intent maps to "at least
        # one function is BLIND" -- so the detector printed FAIL and the door said BLIND, two
        # verdicts for one fact). The heartbeat still says "blind": the spine cannot see.
        return 1
    try:
        registry = json.loads(reg_path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        msg = f"the registry {reg_path} could not be read: {exc}"
        print(f"FAIL {msg}")
        write_heartbeat({"state": "blind", "error": str(exc)})
        if not a.dry_run:
            _alert_missing_registry(msg)
        return 2

    functions = list(registry.get("functions", []))
    # ASSUMPTIONS ARE FIRST-CLASS CITIZENS. The founder, 2026-10-29: "we need to know this
    # when our underlying assumptions break". An assumption is something the estate BELIEVES
    # rather than RUNS -- that the laptop can still host N parallel agents, that the runtime
    # tree is on main, that the session plane answers. When one breaks, nothing crashes and
    # nothing logs: the estate simply gets quieter and slower. So they are measured by the
    # same probe machinery and they take the same incident -> alert -> agent path.
    assumptions = list(registry.get("assumptions", []))
    entries = [("function", f) for f in functions] + [
        ("assumption", a) for a in assumptions
    ]
    if a.only:
        entries = [(k, e) for k, e in entries if e.get("id") == a.only]
        if not entries:
            print(f"BLIND no function or assumption named {a.only} in {reg_path}")
            return 2

    results = [check_function(e, kind) for kind, e in entries]
    state = load_backoff()
    incidents = []
    for (kind, fn), res in zip(entries, results):  # noqa: B905 -- same length by construction; this file also runs on the gate's 3.9 python
        if res["verdict"] == PASS:
            # A function that comes back stops counting against itself: its backoff resets, so a
            # later failure alerts immediately instead of waiting out the ladder it climbed.
            if res["id"] in state:
                state.pop(res["id"], None)
            continue
        incident = raise_incident(fn, res, state, a.dry_run)
        if incident:
            incident["kind"] = kind
            incidents.append(incident)
    if not a.dry_run:
        save_backoff(state)

    # Existing persisted heartbeat is the bounded training store. Partial scans
    # and dry runs do not overwrite the learned history of the complete census.
    try:
        prior_learning = json.loads(HEARTBEAT.read_text()).get("learning_history", {})
    except (OSError, ValueError, AttributeError):
        prior_learning = {}
    learned_history, forecasts = forecast_resources(
        entries, results, wall_now().timestamp(), prior_learning
    )
    if a.dry_run or a.only:
        learned_history = prior_learning
    verdicts = [r["verdict"] for r in results]
    summary = {
        "learning": forecasts,
        "at": now_iso(),
        "registry": str(reg_path),
        "functions": [r for r in results if r["kind"] == "function"],
        "assumptions": [r for r in results if r["kind"] == "assumption"],
        "incidents": [i["id"] for i in incidents],
        "counts": {v: verdicts.count(v) for v in (PASS, FAIL, BLIND)},
    }
    write_heartbeat(
        {
            "state": "ok" if FAIL not in verdicts else "failing",
            "counts": summary["counts"],
            "registry": str(reg_path),
            "learning_history": learned_history,
            "learning": forecasts,
        }
    )
    if a.json:
        print(json.dumps(summary, indent=1))
    else:
        for r in results:
            print(f"{r['verdict']:<5} {r['kind']:<10} {r['id']:<24} {r['why']}")
        for i in incidents:
            inv = i.get("invocation", {})
            via = inv.get("invoked_via", "not invoked")
            print(f"incident {i['id']} alerted; agent invoked via {via}")
    if FAIL in verdicts:
        return 1
    if BLIND in verdicts:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
