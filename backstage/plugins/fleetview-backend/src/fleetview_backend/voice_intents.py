"""Voice to command proposal: exact reserved expressions name committed intents.

Historical executor helpers below remain subject to the separate effect door.
Previously an utterance that named a committed estate intent ran it through
estate-execute. Deterministic (no LLM). None = not an intent; the brain answers.

ARGUMENTS (2026-10-22, EPIC-IDP-090 S1). Until this file knew about arguments, `execute()` called
`[exe, intent]` and never anything else -- so an intent that declares `args` had those declarations
read by nobody and passed by nothing, and the spoken path could only ever reach the 64 intents whose
every argument has a default. Now the arguments are a schema: `intent_args()` reads them out of the
intent YAML, `input_schema()` renders them as an MCP-shaped JSON Schema for the Face and for any
speech brain that wants to fill them, and `execute()` turns supplied values into `--k=v` argv. The
allow-list did not move: only an argument the intent itself declares can be passed, values must be
scalars, the name must be a committed intent, and the READ_ONLY/confirmation rule is unchanged.
"""

from __future__ import annotations

import json
import hashlib
import importlib.util
import os
import re
import sqlite3
import subprocess
import threading
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import yaml

READ_ONLY = frozenset(
    {
        "ci-status",
        "ci.errors",
        "cost-today",
        "friction-report",
        "git-log",
        "lane",
        "router-status",
        "voice-turns",
        "ledger-verify",
    }
)
YES = frozenset({"yes", "confirm", "do it"})
NO = frozenset({"no", "cancel"})
PENDING_TTL_S = 60.0
EXEC_TIMEOUT_S = 120
_CUES = {
    "ok": ("pulse", "info"),
    "error": ("burn", "danger"),
    "pending_confirmation": ("shield_flash", "warn"),
    "cancelled": ("comet_spawn", "info"),
    # An utterance whose confirmation window closed: said out loud, never silence (2026-10-23).
    "expired": ("comet_spawn", "warn"),
    "proposal": ("shield_flash", "info"),
}
_PENDING: dict[str, tuple[str, float, dict[str, str] | None]] = {}
_PENDING_TASK: dict[str, str] = {}
_LOCK = threading.Lock()

# "Give an agent a job: <task>" -> agent_jobs.submit, after a spoken read-back and a yes. The task
# is what was said after the phrase, punctuation kept; a job costs a model run and opens a PR, so
# it is never sent on the first utterance.
AGENT_JOB = "agent-job"
_AGENT_JOB_PHRASE = re.compile(
    r"^\s*(?:(?:hey|ok(?:ay)?)[\s,.!]+)?(?:please[\s,]+)?"
    r"(?:give\s+(?:an?\s+)?agent\s+(?:a\s+)?job|agent\s+job|ask\s+an?\s+agent\s+to|have\s+an?\s+agent)"
    r"\b[\s:,.\-]*(?P<task>.*)$",
    re.I | re.S,
)


# "Concierge, <task>" / "ask the concierge to <task>" -> concierge_tasks.start, after a spoken
# read-back and a yes. It opens the founder's Chrome and spends router calls, so never on the first
# utterance. A purchase stops at the pay step and says so; nothing here can pay.
CONCIERGE = "concierge-task"
_CONCIERGE_PHRASE = re.compile(
    r"^\s*(?:(?:hey|ok(?:ay)?)[\s,.!]+)?(?:please[\s,]+)?"
    r"(?:(?:ask|tell|get)\s+(?:the\s+)?concierge\s+to|have\s+(?:the\s+)?concierge|concierge)"
    r"\b[\s:,.\-]*(?P<task>.*)$",
    re.I | re.S,
)


def concierge_task(text: str) -> str | None:
    """The task in a concierge utterance ("" when the word came alone), None when it is not one."""
    m = _CONCIERGE_PHRASE.match(text or "")
    if not m:
        return None
    return m.group("task").strip().rstrip(".").strip()


def _concierge(session_id: str, text: str, task: str, now: float) -> dict:
    from fleetview_backend import concierge_tasks

    if not task:
        _audit(session_id, text, CONCIERGE, "error", None, 0)
        return result(
            CONCIERGE, "error", "Say the task too: concierge, then what to do."
        )
    try:
        task = concierge_tasks.validate(task)
    except concierge_tasks.TaskRefused as exc:
        _audit(session_id, text, CONCIERGE, "error", None, 0)
        return result(CONCIERGE, "error", str(exc)[:160])
    with _LOCK:
        _PENDING[session_id] = (CONCIERGE, now)
        _PENDING_TASK[session_id] = task
    _audit(session_id, text, CONCIERGE, "pending_confirmation", None, 0)
    return result(
        CONCIERGE,
        "pending_confirmation",
        f"Ask the concierge to: {task}? Say yes to confirm.",
    )


def _send_concierge(session_id: str, text: str, task: str) -> dict:
    from fleetview_backend import concierge_tasks

    t0 = time.monotonic()
    try:
        started = concierge_tasks.start(task, by=f"voice:{session_id}")
    except concierge_tasks.TaskRefused as exc:
        _audit(
            session_id,
            text,
            CONCIERGE,
            "error",
            exc.status,
            int((time.monotonic() - t0) * 1000),
        )
        return result(CONCIERGE, "error", str(exc)[:160])
    _audit(session_id, text, CONCIERGE, "ok", 0, int((time.monotonic() - t0) * 1000))
    return result(
        CONCIERGE,
        "ok",
        f"The concierge is on it, task {started['task_id']}. Watch it on Fleet; it stops before paying.",
    )


def agent_job_task(text: str) -> str | None:
    """The task in an agent-job utterance ("" when the phrase came alone), None when it is not one."""
    m = _AGENT_JOB_PHRASE.match(text or "")
    if not m:
        return None
    return m.group("task").strip().rstrip(".").strip()


def _agent_job(session_id: str, text: str, task: str, now: float) -> dict:
    from fleetview_backend import agent_jobs

    if not task:
        _audit(session_id, text, AGENT_JOB, "error", None, 0)
        return result(
            AGENT_JOB, "error", "Say the job too: give an agent a job, then what to do."
        )
    try:
        task, _h = agent_jobs.validate(task, "pi")
    except agent_jobs.JobRefused as exc:
        _audit(
            session_id,
            "[agent job refused before read-back]",
            AGENT_JOB,
            "error",
            None,
            0,
        )
        return result(AGENT_JOB, "error", str(exc)[:160])
    with _LOCK:
        _PENDING[session_id] = (AGENT_JOB, now)
        _PENDING_TASK[session_id] = task
    _audit(session_id, text, AGENT_JOB, "pending_confirmation", None, 0)
    return result(
        AGENT_JOB,
        "pending_confirmation",
        f"Send an agent to: {task}? Say yes to confirm.",
    )


def _send_agent_job(session_id: str, text: str, task: str) -> dict:
    from fleetview_backend import agent_jobs

    t0 = time.monotonic()
    try:
        job, _status = agent_jobs.submit(task, "pi", by=f"voice:{session_id}")
    except agent_jobs.JobRefused as exc:
        _audit(
            session_id,
            text,
            AGENT_JOB,
            "error",
            exc.status,
            int((time.monotonic() - t0) * 1000),
        )
        return result(AGENT_JOB, "error", str(exc)[:160])
    dur = int((time.monotonic() - t0) * 1000)
    _audit(session_id, text, AGENT_JOB, "ok", 0, dur)
    if job.get("duplicate"):
        return result(
            AGENT_JOB, "ok", f"That job is already running as run {job['run_id']}."
        )
    if job.get("run_id"):
        return result(AGENT_JOB, "ok", f"Sent. Run {job['run_id']}. Watch it on Fleet.")
    return result(
        AGENT_JOB,
        "ok",
        "Sent. GitHub has not listed the run yet; it will show on Fleet.",
    )


def default_dir() -> Path:
    env = os.environ.get("FLEETVIEW_INTENTS_DIR")
    if env:
        return Path(env)
    return Path(__file__).resolve().parents[5] / "platform" / "estate" / "intents"


def normalise(text: str) -> str:
    if text is None:
        text = ""
    text = text.lower()
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def name_tokens(name: str) -> list[str]:
    return [t for t in re.split(r"[-._]", name.lower()) if t]


def load_catalog(directory: str | Path | None = None) -> list[str]:
    if directory is None:
        directory = default_dir()
    directory = Path(directory)
    if not directory.is_dir():
        return []
    names = []
    for path in sorted(directory.glob("*.yaml")):
        try:
            doc = yaml.safe_load(path.read_text())
        except (OSError, yaml.YAMLError):
            continue  # an unreadable or malformed intent is simply not in the voice catalog
        if not isinstance(doc, dict):
            continue
        name = doc.get("name") or path.stem
        if not isinstance(name, str) or not name:
            continue
        args = doc.get("args") or {}
        if not isinstance(args, dict):
            continue
        if not all(isinstance(v, dict) and "default" in v for v in args.values()):
            continue
        names.append(name)
    return sorted(names)


def load_all(directory: str | Path | None = None) -> list[str]:
    """Every committed intent, including the ones the spoken path cannot reach by name alone.

    `load_catalog()` is what an utterance may name: arg-free, so speech never has to fill a value.
    This is what a caller that *brings* the values may name. It is still only ever a name that
    exists in the committed directory -- nothing here reads words out of an utterance.
    """
    directory = Path(directory) if directory is not None else default_dir()
    if not directory.is_dir():
        return []
    names = []
    for path in sorted(directory.glob("*.yaml")):
        doc = intent_doc(path.stem, directory)
        name = doc.get("name") or path.stem
        if isinstance(name, str) and name:
            names.append(name)
    return sorted(set(names))


def intent_path(name: str, directory: str | Path | None = None) -> Path | None:
    """The committed YAML for one intent name, or None. One resolver, so `description`,
    `intent_args` and `known` can never disagree about what this catalogue contains."""
    directory = Path(directory) if directory is not None else default_dir()
    for stem in (name, name.replace(".", "-")):
        path = directory / f"{stem}.yaml"
        if path.is_file():
            return path
    return None


def intent_doc(name: str, directory: str | Path | None = None) -> dict:
    path = intent_path(name, directory)
    if path is None:
        return {}
    try:
        doc = yaml.safe_load(path.read_text())
    except (OSError, yaml.YAMLError):
        return {}
    return doc if isinstance(doc, dict) else {}


def known(name: str, directory: str | Path | None = None) -> bool:
    """Is this a committed intent? A name from speech or from a deck is only ever run when it is."""
    return intent_path(name, directory) is not None


def intent_stem(name: str, directory: str | Path | None = None) -> str | None:
    """The committed FILE STEM for an intent name: the name the executor must be asked for.

    `ci.status` lives in `ci.status.yaml`, so the door takes that file's stem -- not a guess
    about dots and dashes. One resolver, so the catalogue and the door can never disagree about
    which file an intent is.
    """
    path = intent_path(name, directory)
    return path.stem if path is not None else None


def intent_args(name: str, directory: str | Path | None = None) -> dict[str, dict]:
    """The arguments this intent declares, exactly as its YAML declares them.

    `{arg: {type, description, default, ...}}`. This is the only source of truth for what may be
    passed: `execute()` refuses anything not in here, so an argument cannot be smuggled in by an
    utterance, a deck click or a caller of the API.
    """
    args = intent_doc(name, directory).get("args") or {}
    if not isinstance(args, dict):
        return {}
    return {k: v for k, v in args.items() if isinstance(k, str) and isinstance(v, dict)}


def input_schema(name: str, directory: str | Path | None = None) -> dict:
    """The intent's arguments as an MCP-shaped JSON Schema (type object, properties, required).

    Same shape a model already knows how to fill, so "run ci-status for repo idp" can be turned
    into `{repo: idp}` by whatever is listening, and the Face's deck can render a field per
    property without a second description of the same intent living in TypeScript.
    """
    props: dict[str, dict] = {}
    required: list[str] = []
    for arg, spec in intent_args(name, directory).items():
        typ = spec.get("type") or "string"
        prop: dict = {"type": typ if isinstance(typ, str) else "string"}
        desc = spec.get("description")
        if desc:
            prop["description"] = " ".join(str(desc).split())[:200]
        if "default" in spec:
            prop["default"] = spec["default"]
        else:
            required.append(arg)
        props[arg] = prop
    return {"type": "object", "properties": props, "required": required}


def description(name: str, directory: str | Path | None = None) -> str:
    """The intent's own `description`, one line, for the voice operator to speak."""
    desc = intent_doc(name, directory).get("description")
    return " ".join(str(desc).split())[:200] if desc else ""


def catalogue(directory: str | Path | None = None) -> list[dict]:
    """What the estate can do by voice, for the Face's command deck: every arg-free intent with its
    own one-line description, whether it runs on the first utterance (read-only) or waits for a
    spoken yes, and the arguments it takes. The same load_catalog() the matcher uses, so the deck
    can never offer a command the voice would not run by name alone.

    `args` and `inputSchema` are what make the deck more than a list of buttons: an intent that
    takes `repo` or `pr` says so here, in the intent's own words, instead of every caller carrying
    a hardcoded idea of the shape. Intents whose arguments have no defaults are deliberately still
    absent from this list -- they are reachable when a caller supplies the arguments, not by an
    utterance that names them and nothing else.
    """
    return [
        {
            "name": name,
            "description": description(name, directory),
            "read_only": name in READ_ONLY,
            "args": intent_args(name, directory),
            "inputSchema": input_schema(name, directory),
            "invocation": f"MERIDIAN :: 1 :: {name}",
            "execution_authority": "separate-governed-admission",
        }
        for name in load_catalog(directory)
    ]


def match(text: str, catalog: list[str]) -> str | None:
    proposal = compile_proposal(text, catalog)
    return proposal["intent"] if proposal else None


# Aliases are explicit, versioned semantic source. Never derive them by replacing
# punctuation: ci.status and ci-status may be different committed capabilities.
COMMAND_ALIASES_V1 = {
    "ci status": "ci-status",
    "ci errors": "ci.errors",
    "git log": "git-log",
    "cost today": "cost-today",
    "router status": "router-status",
}
_COMMAND_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
_WIRE_COMMAND = re.compile(r"(?i:MERIDIAN) :: 1 :: ([A-Za-z0-9][A-Za-z0-9._-]{0,63})")
_SPOKEN_COMMAND = re.compile(
    r"(?i:meridian command version one) ([a-zA-Z0-9]+(?: [a-zA-Z0-9]+)*)"
)


class EffectAdmissionRefused(ValueError):
    """A semantic request has no independently admitted execution authority."""


def _native_admission(request: dict) -> dict:
    """Ask the installed independent verifier. Never install or emulate its policy.

    The native client and socket are fixed host boundaries. Service environment
    variables cannot redirect this request to a caller-controlled verifier.
    Absence on an execution home is BLIND, never a permissive fleet fallback.
    """
    client = Path("/Library/Estate/solomon/lib/solomon_client.py")
    try:
        info = client.stat()
        if info.st_uid != 0 or info.st_mode & 0o022:
            raise OSError("native admission client is not protected by the host")
        spec = importlib.util.spec_from_file_location("estate_native_admission", client)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module.call_daemon(
            "/var/run/solomon/verifier.sock", request, timeout=10.0
        )
    except (
        OSError,
        RuntimeError,
        ValueError,
        ImportError,
        AttributeError,
        TypeError,
    ) as exc:
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_BLIND: independent admission is unavailable"
        ) from exc


def require_effect_admission(
    operation: str,
    payload: dict,
    authority: dict | None,
    *,
    session_id: str = "",
) -> dict:
    """Compose this door with existing BEAST/MITP/Solomon authority, not a login.

    The exact semantic action is the lease target: granting a file-edit lease or
    recognising words cannot authorise workflow dispatch, browser actions or a
    different argument. Only an explicit request context is considered; ambient
    service-process leases and caller-chosen boolean approvals are ignored.
    This is admission, not durable settlement or an exactly-once certificate.
    """
    if not isinstance(authority, dict):
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_REQUIRED: supply request-bound governed authority"
        )
    if set(authority) != {
        "decision_id",
        "session_id",
        "instruction_id",
        "mission_id",
        "attempt_id",
        "lease_epoch",
    }:
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_CONTEXT: exact decision, session and instruction references required"
        )
    if (
        type(authority["lease_epoch"]) is not int
        or authority["lease_epoch"] < 1
        or any(
            not isinstance(value, str)
            or not re.fullmatch(r"[A-Za-z0-9._-]{3,128}", value)
            for key, value in authority.items()
            if key != "lease_epoch"
        )
    ):
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_CONTEXT: malformed authority references"
        )
    if session_id and session_id != authority["session_id"]:
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_SESSION: request and lease session differ"
        )
    database = os.environ.get("FLEETVIEW_CUSTODY_DB", "")
    if not database or not Path(database).is_file():
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_CUSTODY_BLIND: the admitted durable mission home is not configured"
        )
    try:
        from continuity import MissionStore, RecordRejected
        from governance import executor_permission
    except ImportError as exc:
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_CUSTODY_BLIND: existing custody and eligibility machinery is unavailable"
        ) from exc
    eligibility = executor_permission.read(authority["session_id"])
    if (
        not isinstance(eligibility, dict)
        or eligibility.get("session") != authority["session_id"]
        or eligibility.get("granted") is not True
        or eligibility.get("claim_verified") is not True
        or eligibility.get("locked") is not False
        or not isinstance(eligibility.get("laws"), int)
        or eligibility["laws"] <= 0
    ):
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_ELIGIBILITY: existing executor permission has not granted this session"
        )
    body = {
        "schema": "meridian/semantic-effect-v1",
        "operation": operation,
        "instruction_id": authority["instruction_id"],
        "payload": payload,
    }
    digest = _proposal_digest(body)
    target = "estate-command/" + digest
    response = _native_admission(
        {
            "op": "admit",
            "session_id": authority["session_id"],
            "decision_id": authority["decision_id"],
            "surface": "estate-command",
            "consume_step": True,
            "action": {
                "tool": "estate-command",
                "target": target,
                "command": "",
                "kind": "semantic_effect",
                "digest": digest,
                "mutating": True,
                "read_only": False,
                "recovery_op": False,
                "protected_effect": True,
            },
        }
    )
    if (
        not isinstance(response, dict)
        or response.get("ok") is not True
        or response.get("admitted") is not True
    ):
        reason = (
            response.get("error", "ERR_AUTHORITY_BLIND")
            if isinstance(response, dict)
            else "ERR_AUTHORITY_BLIND"
        )
        raise EffectAdmissionRefused(f"ERR_AUTHORITY_REFUSED: {reason}")
    lease = response.get("lease")
    if (
        not isinstance(lease, dict)
        or lease.get("decision_id") != authority["decision_id"]
        or lease.get("session_id") != authority["session_id"]
        or response.get("decision_id") != authority["decision_id"]
        or lease.get("fence") != response.get("fence")
        or lease.get("policy_sha256") != response.get("policy_sha256")
        or target not in (lease.get("allowed_files") or [])
        or type(lease.get("expires_at")) is not int
        or lease["expires_at"] <= time.time()
    ):
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_BLIND: admission is not bound to this exact action"
        )
    store = MissionStore(database)
    try:
        mission = store.assert_fence(
            authority["mission_id"], authority["attempt_id"], authority["lease_epoch"]
        )
        if (
            mission["instruction_id"] != authority["instruction_id"]
            or mission["state"] != "EXECUTING"
            or mission["goal"] != (lease.get("delivery_plan") or {}).get("goal")
        ):
            raise EffectAdmissionRefused(
                "ERR_AUTHORITY_CUSTODY_BINDING: lease and durable instruction do not conserve the same objective"
            )
        effect = store.record_effect_intent(
            authority["mission_id"],
            authority["attempt_id"],
            authority["lease_epoch"],
            operation,
            target,
            "command:" + authority["instruction_id"] + ":" + digest,
            body,
        )
        if effect["duplicate"]:
            raise EffectAdmissionRefused(
                "ERR_AUTHORITY_RECONCILIATION_REQUIRED: an existing effect must be independently reconciled before replay"
            )
    except (RecordRejected, sqlite3.Error) as exc:
        raise EffectAdmissionRefused(
            "ERR_AUTHORITY_CUSTODY_REFUSED: stale or unmeasurable durable ownership"
        ) from exc
    finally:
        store.close()
    # It remains INTENDED until the existing independent receipt path observes it.
    # A subprocess exit, GitHub acknowledgement or this permit cannot settle it.
    return {
        **authority,
        "effect_digest": digest,
        "effect_id": effect["effect_id"],
        "fence": response["fence"],
    }


def _effect_environment(admitted: dict) -> dict:
    environment = dict(os.environ)
    for name in ("BEAST_DECISION_ID", "SOLOMON_SESSION_ID", "ESTATE_SESSION_ID"):
        environment.pop(name, None)
    environment["BEAST_DECISION_ID"] = admitted["decision_id"]
    environment["SOLOMON_SESSION_ID"] = admitted["session_id"]
    environment["ESTATE_SESSION_ID"] = admitted["session_id"]
    environment["ESTATE_EFFECT_ID"] = admitted["effect_id"]
    return environment


def _proposal_digest(body: dict) -> str:
    return hashlib.sha256(
        json.dumps(
            body, sort_keys=True, separators=(",", ":"), allow_nan=False
        ).encode()
    ).hexdigest()


def compile_proposal(
    text: str,
    catalog: list[str],
    *,
    aliases: dict[str, str] | None = None,
) -> dict | None:
    """Recognise the whole reserved v1 expression. Return data, never authority.

    Conversation, quotation, conditionals and generic confirmation have no command
    meaning. Unknown versions and unsupported compositions fail closed. Catalog and
    alias ambiguity is a configuration error; choosing a longest match hides it.
    """
    names: dict[str, str] = {}
    for name in catalog:
        if not isinstance(name, str) or not _COMMAND_NAME.fullmatch(name):
            raise ValueError("invalid command catalog name")
        key = name.casefold()
        if key in names:
            raise ValueError(f"command catalog collision: {name}")
        names[key] = name
    resolved_aliases: dict[str, str] = {}
    for alias, target in (aliases or {}).items():
        if (
            not isinstance(alias, str)
            or not re.fullmatch(r"[a-zA-Z0-9]+(?: [a-zA-Z0-9]+)*", alias)
            or not isinstance(target, str)
            or target not in catalog
        ):
            raise ValueError("alias must name an exact committed command")
        key = alias.casefold()
        if key in resolved_aliases or (key in names and names[key] != target):
            raise ValueError(f"command alias collision: {alias}")
        resolved_aliases[key] = target
    if not isinstance(text, str) or len(text) > 512:
        return None
    # Only outer horizontal whitespace is insignificant. A newline cannot hide
    # another instruction in what the founder sees as a single invocation.
    expression = text.strip(" \t")
    wire = _WIRE_COMMAND.fullmatch(expression)
    spoken = _SPOKEN_COMMAND.fullmatch(expression)
    name = names.get(wire[1].casefold()) if wire else None
    if name is None and spoken:
        name = resolved_aliases.get(spoken[1].casefold())
    if name is None:
        return None
    body = {
        "schema": "meridian/command-proposal-v1",
        "intent": name,
        "args": {},
        "catalog_sha256": _proposal_digest(
            {"version": 1, "names": sorted(catalog), "aliases": resolved_aliases}
        ),
        "authority": None,
    }
    return {**body, "proposal_sha256": _proposal_digest(body)}


def result(intent: str, status: str, text: str) -> dict:
    cue, severity = _CUES[status]
    return {
        "kind": "intent_result",
        "intent": intent,
        "status": status,
        "text": text,
        "visual": {"cue": cue, "target": "fleet", "severity": severity},
        "ticket": None,
    }


def _spoken(name: str) -> str:
    out = name
    for ch in "-._":
        out = out.replace(ch, " ")
    return out


def _last_line(s: str) -> str:
    for line in reversed(s.splitlines()):
        line = line.strip()
        if line:
            return line[:160]
    return ""


def _spoken_result(s: str) -> str:
    # An intent that answers in JSON (ci-status) ends on "}", which is not an answer: say its
    # "summary" sentence instead (2026-10-13).
    try:
        body = json.loads(s)
    except ValueError:
        return _last_line(s)
    if isinstance(body, dict) and isinstance(body.get("summary"), str):
        return body["summary"][:160]
    return _last_line(s)


def executor() -> str | None:
    exe = os.path.expanduser(
        os.environ.get("ESTATE_EXECUTE") or "~/.estate/bin/estate-execute"
    )
    return exe if os.path.isfile(exe) and os.access(exe, os.X_OK) else None


# THE POD HANDS AN INTENT TO THE LAPTOP (2026-10-13). The pod has no estate-execute and, until this
# image shipped the catalog, no intents to match either, so "check ci status" on the live site was
# answered by the model as a question. FLEETVIEW_INTENTS_URL is the laptop's own /voice/intent over
# fleetview-mac-egress.yaml: the pod matches locally (no turn waits on the Mac to learn it named
# nothing) and forwards only a match, or the yes/no to a confirmation the laptop is holding.
_REMOTE_PENDING: dict[str, float] = {}


def laptop_url() -> str:
    return os.environ.get("FLEETVIEW_INTENTS_URL", "").strip()


def _forward(
    url: str, text: str, session_id: str, args: dict | None = None
) -> dict | None:
    payload: dict[str, object] = {"text": text, "session_id": session_id}
    # The arguments ride along (2026-10-23). Before this, the pod forwarded the intent's NAME and
    # dropped everything the caller said about it: a deck click on `pr-list` with
    # {"limit": 2, "state": "merged"} reached the laptop as the word "pr-list", was confirmed as
    # "Run pr-list? Say yes to confirm." -- no repo, no limit -- and ran with the intent's defaults.
    # Measured in production: the read-back never named an argument and state=merged still listed
    # open PRs. An argument the founder cannot hear is one they cannot be said to have approved.
    if args:
        payload["args"] = args
    req = urllib.request.Request(  # noqa: S310 -- fixed, operator-supplied URL only
        url,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=EXEC_TIMEOUT_S + 15) as resp:  # noqa: S310
        if resp.status == 204:
            return None
        body = json.loads(resp.read())
    if not (
        isinstance(body, dict)
        and body.get("status") in _CUES
        and isinstance(body.get("text"), str)
    ):
        raise ValueError(
            "the laptop answered with something that is not an intent result"
        )
    return body


def _on_laptop(
    url: str,
    text: str,
    session_id: str,
    name: str,
    now: float,
    args: dict | None = None,
) -> dict | None:
    t0 = time.monotonic()
    try:
        ran = _forward(url, text, session_id, args)
    except (OSError, ValueError):
        _audit(
            session_id, text, name, "error", None, int((time.monotonic() - t0) * 1000)
        )
        return result(
            name, "error", "The laptop is not answering, so that cannot run now."
        )
    if ran is not None and ran["status"] == "pending_confirmation":
        with _LOCK:
            _REMOTE_PENDING[session_id] = now
    return ran


def arg_value(value: object) -> str | None:
    """One argument, as the single argv word it will be, or None when it is not a scalar.

    `--k=v` is one argv element handed to subprocess without a shell, so a value cannot become a
    second command; the scalar rule is the second half of that: a dict or a list has no meaning to
    an intent and is refused rather than stringified into something surprising.
    """
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (str, int, float)):
        return str(value)
    return None


VOICE_SESSION_PREFIX = "voice:"


def estate_session_id(session_id: str) -> str:
    """The estate session a spoken turn belongs to, namespaced.

    A voice session is not a plan session. It has no ledger, and it must never look like one:
    the door refuses a session that has a ledger and has declared no plan, so a voice id that
    collided with an agent's plan-session name would refuse a founder's spoken command. The
    namespace keeps the two apart (idp#7579 R1). Empty in, empty out: a caller with no session
    stays identity-less automation, which the door allows and records.
    """
    sid = (session_id or "").strip()
    if not sid:
        return ""
    if sid.startswith(VOICE_SESSION_PREFIX):
        return sid
    return VOICE_SESSION_PREFIX + sid


def build_argv(
    exe: str,
    intent: str,
    args: dict | None,
    directory: str | Path | None = None,
    session: str = "",
) -> list[str]:
    """argv for one intent: `[exe, intent, --k=v ...]`, only for arguments the intent declares.

    The session, when the caller stated one, rides as `--session <id>`: the door treats an
    explicit session as authoritative, so the run is attributable even if the child's environment
    is scrubbed.

    Raises ValueError for an undeclared argument or a non-scalar value. The caller reports that as
    an intent error, so a bad argument is a spoken refusal, never a partially-run command.
    """
    declared = intent_args(intent, directory)
    argv = [exe, intent]
    if session:
        argv.extend(["--session", session])
    for key in sorted(args or {}):
        if key not in declared:
            raise ValueError(f"{_spoken(intent)} takes no {key}")
        value = arg_value(args[key])
        if value is None:
            raise ValueError(f"{key} has to be a single value")
        argv.append(f"--{key}={value}")
    return argv


def execute(
    intent: str,
    args: dict | None = None,
    directory: str | Path | None = None,
    session_id: str = "",
    *,
    authority: dict | None = None,
) -> tuple[str, str, int | None, int]:
    exe = executor()
    if exe is None:
        return ("error", "Intents run on the laptop only.", None, 0)
    session = session_id
    try:
        # argv list, no shell; intent is a name from the committed catalog, never words from
        # speech, and each argument is one argv word only if the intent declares it.
        argv = build_argv(exe, intent, args, directory, session)
    except ValueError as exc:
        return ("error", str(exc)[:160], 2, 0)
    try:
        admitted = require_effect_admission(
            "estate-intent",
            {
                "intent": intent,
                "args": args or {},
                "definition_sha256": _proposal_digest(intent_doc(intent, directory)),
            },
            authority,
            session_id=session,
        )
    except EffectAdmissionRefused as exc:
        return ("error", str(exc), 403, 0)
    env = _effect_environment(admitted)
    t0 = time.monotonic()
    try:
        proc = subprocess.run(  # noqa: S603
            argv,
            capture_output=True,
            text=True,
            timeout=EXEC_TIMEOUT_S,
            check=False,
            stdin=subprocess.DEVNULL,
            env=env,
        )
    except subprocess.TimeoutExpired:
        dur = int((time.monotonic() - t0) * 1000)
        return ("error", f"{_spoken(intent)} timed out.", None, dur)
    except OSError:
        dur = int((time.monotonic() - t0) * 1000)
        return ("error", f"{_spoken(intent)} could not start.", None, dur)
    dur = int((time.monotonic() - t0) * 1000)
    if proc.returncode == 0:
        return ("ok", _spoken_result(proc.stdout) or f"{_spoken(intent)} done.", 0, dur)
    last = _last_line(proc.stderr) or _last_line(proc.stdout)
    text = (
        f"{_spoken(intent)} failed. {last}" if last else f"{_spoken(intent)} failed."
    )[:160]
    return ("error", text, proc.returncode, dur)


def build_programmatic_argv(
    exe: str,
    intent: str,
    args: dict | None = None,
    directory: str | Path | None = None,
    session: str = "",
) -> list[str]:
    """argv for one intent run by a caller that is NOT speaking: `[exe, <stem>, k=v ...]`.

    The name the door is asked for is the intent's COMMITTED FILE STEM, not the name the caller
    happened to type: `ci.status` is committed as `ci.status.yaml`, and the door's direct mode
    looks a file up by that exact stem. One resolver (`intent_stem`) for the catalogue and the
    door, so they can never disagree about which file an intent is.

    Arguments ride as `k=v` -- the door's own argument form, where the key IS the declared
    argument name -- and not as `--k=v`, which the door would read as a literal key named `--k`.

    The session, when the caller stated one, rides as `--session <id>`: the door treats an
    explicit session as authoritative, so the run stays attributable even if the child's
    environment is scrubbed.

    Raises ValueError for an intent that is not committed, an undeclared argument or a
    non-scalar value: the request is refused before anything runs.
    """
    stem = intent_stem(intent, directory)
    if stem is None:
        raise ValueError(f"{_spoken(intent)} is not a committed intent")
    declared = intent_args(intent, directory)
    argv = [exe, stem]
    if session:
        argv.extend(["--session", session])
    for key in sorted(args or {}):
        if key not in declared:
            raise ValueError(f"{_spoken(intent)} takes no {key}")
        value = arg_value(args[key])
        if value is None:
            raise ValueError(f"{key} has to be a single value")
        argv.append(f"{key}={value}")
    return argv


def execute_programmatic(
    intent: str,
    args: dict | None = None,
    session_id: str = "",
    directory: str | Path | None = None,
    *,
    authority: dict | None = None,
) -> dict:
    """Run one committed intent for a PROGRAMMATIC caller, through the governed door.

    The same door the spoken path uses -- `estate-execute` on the laptop -- so the gate, the
    ledger and the audit stay laptop-owned (idp#7579 R2). The pod has no executor and no
    ledger of its own, and a second gate in the pod would be a second truth about the same
    work.

    The session the caller stated is passed through UNCHANGED, as `--session` and as
    `ESTATE_SESSION_ID`: a programmatic session is not a voice session and is never namespaced
    as one (`estate_session_id` is deliberately NOT used here). With no session stated, the
    inherited one is REMOVED from the child's environment, so a run is attributed to the
    session that asked for it rather than to whatever the shell happened to carry.

    The result is the door's own: `ok`, `stdout`, `stderr`, `exit_code`. A governed REFUSAL is
    `ok: false` with the door's exit code and stderr -- the refusal is a fact to report, not
    an exception to swallow.
    """
    exe = executor()
    if exe is None:
        return {
            "ok": False,
            "stdout": "",
            "stderr": "No estate executor on this host.",
            "exit_code": 127,
        }
    session = (session_id or "").strip()
    argv = build_programmatic_argv(exe, intent, args, directory, session)
    try:
        admitted = require_effect_admission(
            "estate-intent",
            {
                "intent": intent,
                "args": args or {},
                "definition_sha256": _proposal_digest(intent_doc(intent, directory)),
            },
            authority,
            session_id=session,
        )
    except EffectAdmissionRefused as exc:
        return {"ok": False, "stdout": "", "stderr": str(exc), "exit_code": 403}
    env = _effect_environment(admitted)
    try:
        proc = subprocess.run(  # noqa: S603
            argv,
            capture_output=True,
            text=True,
            timeout=EXEC_TIMEOUT_S,
            check=False,
            stdin=subprocess.DEVNULL,
            env=env,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "stdout": "",
            "stderr": f"{_spoken(intent)} timed out.",
            "exit_code": 124,
        }
    except OSError as exc:
        return {
            "ok": False,
            "stdout": "",
            "stderr": f"{_spoken(intent)} could not start: {exc}",
            "exit_code": 127,
        }
    return {
        "ok": proc.returncode == 0,
        "stdout": proc.stdout,
        "stderr": proc.stderr,
        "exit_code": proc.returncode,
    }


def _audit(session_id, utterance, intent, status, rc, duration_ms, args=None) -> None:
    """One line per turn. Argument NAMES are recorded, never their values: what was asked for is
    evidence, and a value can be a token."""
    path = Path(
        os.path.expanduser(
            os.environ.get("FLEETVIEW_INTENT_LOG") or "~/.estate/voice-intents.jsonl"
        )
    )
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(
            {
                "ts": datetime.now(timezone.utc).isoformat(),
                "session_id": session_id,
                "utterance": utterance,
                "intent": intent,
                "status": status,
                "rc": rc,
                "duration_ms": duration_ms,
                "arg_names": sorted(args or {}),
            }
        )
        with path.open("a") as f:
            f.write(line + "\n")
    except OSError:
        pass


def handle(text: str, session_id: str, args: dict | None = None) -> dict | None:
    """Compile one reserved expression to a proposal for the governed gateway.

    Recognition is not admission. No voice turn, deck click, forwarded confirmation
    or stale in-memory pending item can dispatch an effect from this function.
    The current exact invocation is advertised by catalogue().
    """
    with _LOCK:
        _PENDING.pop(session_id, None)
        _PENDING_TASK.pop(session_id, None)
        _REMOTE_PENDING.pop(session_id, None)
    if normalise(text) in YES:
        return result(
            "intent",
            "error",
            "Confirmation alone grants no execution authority. Use the governed command proposal.",
        )
    if normalise(text) in NO:
        return result("intent", "cancelled", "Cancelled the command proposal.")
    catalog = load_all() if args else load_catalog()
    aliases = {
        key: value for key, value in COMMAND_ALIASES_V1.items() if value in catalog
    }
    try:
        proposal = compile_proposal(text, catalog, aliases=aliases)
    except ValueError as exc:
        return result("intent", "error", str(exc))
    if proposal is None:
        return None
    name = proposal["intent"]
    if args is not None and not isinstance(args, dict):
        return result(name, "error", "Command arguments must be an object.")
    supplied = args or {}
    declared = intent_args(name)
    for key, value in supplied.items():
        if key not in declared or arg_value(value) is None:
            return result(
                name, "error", "An argument is undeclared or is not a scalar."
            )
    missing = [
        key
        for key, spec in declared.items()
        if "default" not in spec and key not in supplied
    ]
    if missing:
        return result(
            name,
            "error",
            "Required command arguments are missing: " + ", ".join(sorted(missing)),
        )
    proposal["args"] = dict(supplied)
    # Bind the actual loaded definition as well as the vocabulary. An unchanged
    # name must not conceal changed operational meaning between agents.
    proposal["intent_definition_sha256"] = _proposal_digest(intent_doc(name))
    try:
        proposal["proposal_sha256"] = _proposal_digest(
            {k: v for k, v in proposal.items() if k != "proposal_sha256"}
        )
    except (ValueError, TypeError):
        return result(name, "error", "Arguments must be finite JSON scalar values.")
    _audit(session_id, text, name, "proposal", None, 0, supplied)
    return {
        **result(
            name,
            "proposal",
            f"Proposed {name}. Execution requires separate governed admission.",
        ),
        "proposal": proposal,
    }
