"""Foresight and Negative Foresight: the anticipatory assessment every effect is admitted on.

Founder requirement, idp#8414 (comment 7299652702) and #8835 (comment 7299655285), 2026-12-01:
mandatory, risk-proportionate assessment before material work; protected effects refused on a
missing, stale or unsupported assessment; read-only paths and recovery never refused; no new
gate -- this is a clause of the plan contract the plan door already enforces on every runtime.

THE PURE FORM. An agent at state s chooses an action a. Let T be the trajectories that can follow.

    Foresight          F  subset of T   plausible trajectories, each with its consequence (and the
                                        opportunity it opens, if any)
    Negative Foresight partitions what must not be assumed away, under an EVIDENCED constraint
                       set C (each c in C carries evidence e(c)) and an assumption set A:
        X(C)  excluded      t is infeasible because some c in C forbids it.   X is CONDITIONAL:
                            remove or change c and t is back in play (it "reopens").
        H     hazards       t is feasible but unacceptable: it needs a prevention p(t) and a
                            recovery r(t) (rollback), because feasible things happen.
        U     uncertain     t is neither shown infeasible nor dismissed: it names what evidence
                            would resolve it. Unknown, improbable and unavailable live HERE,
                            never in X -- an assumption is not evidence.
    Predictions P       falsifiable claims about what will be observed, each with the
                        observation that would disconfirm it.

    Invariants (each refused on violation, so each is a test):
      I1  every t in X cites >= 1 constraint in C, and every cited c has non-weak evidence
      I2  X and H are disjoint: infeasible and undesirable are never the same trajectory
      I3  every t in H has p(t) and r(t);  every t in U has a resolver
      I4  |P| >= 1, each with an observable and a disconfirmer
      I5  reopening: for a previous receipt R' and a new one R, every t in X(R') whose cited
          constraints are not all in C(R) unchanged must be re-adjudicated in R (in F, H, U or X
          with a valid citation) -- a changed constraint never silently keeps a path excluded
      I6  freshness: a receipt is bound to the plan it was made for (goal, sub-goals, instruction)
          and to the policy revision; either changing makes it stale
      I7  bounded: at most CAP_ITEMS per list and CAP_CHARS per text -- no unbounded deliberation

    Risk proportion: routine < material < protected. An effect needs a fresh receipt of at least
    `routine`; a protected effect (it leaves the machine or cannot be undone: a push, a PR, a
    deploy, a destructive delete, a write API call) needs `protected`. Reads need nothing.

THE APPLICATION. This module is pure (no I/O in the contract) so the Python plan hook, the
executor door, the MCP bridge and the pi extension (extensions/pi-plan-lock/foresight.ts, the
same rules in TypeScript) decide identically. extensions/pi-plan-lock/foresight-cases.json is the
contract between the two copies: both test suites replay it, so neither can drift alone.

    python3 foresight.py check '<receipt-json>'          validate one receipt (no plan binding)
    python3 foresight.py classify <tool> ['<args-json>']  read | effect | protected
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys

POLICY = "foresight-v1"
TOOL = "assess_foresight"
RISKS = ("routine", "material", "protected")
MIN_TEXT = 8
MIN_ID = 1
CAP_ITEMS = 12
CAP_CHARS = 400
# Words that say "we do not know". Evidence made of them is an assumption wearing a costume.
WEAK_EVIDENCE = frozenset(
    {
        "unknown",
        "unverified",
        "assumed",
        "assumption",
        "n/a",
        "na",
        "none",
        "tbd",
        "?",
        "guess",
        "probably",
        "likely",
        "i think",
        "maybe",
    }
)

_LISTS = (
    "constraints",
    "assumptions",
    "foresight",
    "excluded",
    "hazards",
    "uncertain",
    "predictions",
)


def _s(v) -> str:
    return v.strip() if isinstance(v, str) else ""


def _refuse(reason: str) -> dict:
    return {"ok": False, "reason": reason}


def _canon(obj) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def _digest(obj) -> str:
    return hashlib.sha256(_canon(obj).encode()).hexdigest()


def plan_binding(plan: dict | None) -> str:
    """The plan a receipt is FOR: goal, sub-goals and instruction (not progress -- finishing a
    sub-goal is the plan working, not the plan changing)."""
    p = plan or {}
    return _digest(
        {
            "goal": p.get("goal", ""),
            "subgoals": [
                [s.get("id", ""), s.get("text", "")] for s in p.get("subgoals", [])
            ],
            "instruction": p.get("instruction", ""),
            "policy": POLICY,
        }
    )


def _weak(evidence: str) -> bool:
    e = evidence.strip().lower().rstrip(".")
    return len(e) < MIN_TEXT or e in WEAK_EVIDENCE


def _items(a: dict, field: str) -> list | dict:
    raw = a.get(field, [])
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        return _refuse(f"`{field}` must be a list")
    if len(raw) > CAP_ITEMS:
        return _refuse(
            f"`{field}` holds {len(raw)} items; the bound is {CAP_ITEMS} (I7)"
        )
    out = []
    for i, x in enumerate(raw):
        if not isinstance(x, dict):
            return _refuse(f"`{field}[{i}]` must be an object")
        rec = {}
        for k, v in x.items():
            if isinstance(v, list):
                rec[k] = [_s(y) for y in v]
                if any(len(y) > CAP_CHARS for y in rec[k]):
                    return _refuse(
                        f"`{field}[{i}].{k}` exceeds {CAP_CHARS} characters (I7)"
                    )
            else:
                rec[k] = _s(v)
                if len(rec[k]) > CAP_CHARS:
                    return _refuse(
                        f"`{field}[{i}].{k}` exceeds {CAP_CHARS} characters (I7)"
                    )
        out.append(rec)
    return out


def _need(rec: dict, field: str, i: int, keys: tuple, minimum: int = MIN_TEXT):
    for k in keys:
        if len(_s(rec.get(k))) < minimum:
            return _refuse(
                f"`{field}[{i}].{k}` must be a statement of at least {minimum} characters"
            )
    return None


def validate(args, plan: dict | None = None, prev: dict | None = None) -> dict:
    """One assessment against the invariants. {"ok": True, "receipt": {...}} or a refusal.

    `plan` binds the receipt (I6); `prev` is the receipt it replaces (I5)."""
    a = args if isinstance(args, dict) else {}
    risk = _s(a.get("risk")).lower()
    if risk not in RISKS:
        return _refuse(
            f"`risk` must be one of {', '.join(RISKS)} (got {risk or 'nothing'})"
        )
    horizon = _s(a.get("horizon"))
    if len(horizon) > CAP_CHARS:
        return _refuse(f"`horizon` exceeds {CAP_CHARS} characters (I7)")
    lists = {}
    for field in _LISTS:
        got = _items(a, field)
        if isinstance(got, dict):
            return got
        lists[field] = got
    no_hazard = _s(a.get("no_hazard_because"))

    constraints = {}
    for i, c in enumerate(lists["constraints"]):
        bad = _need(c, "constraints", i, ("id",), MIN_ID) or _need(
            c, "constraints", i, ("statement",)
        )
        if bad:
            return bad
        if c["id"] in constraints:
            return _refuse(f'constraint id "{c["id"]}" is used twice')
        constraints[c["id"]] = c
    assumptions = {}
    for i, x in enumerate(lists["assumptions"]):
        bad = _need(x, "assumptions", i, ("id",), MIN_ID) or _need(
            x, "assumptions", i, ("statement",)
        )
        if bad:
            return bad
        if x["id"] in constraints or x["id"] in assumptions:
            return _refuse(
                f'id "{x["id"]}" is used twice across constraints and assumptions'
            )
        assumptions[x["id"]] = x
    for i, t in enumerate(lists["foresight"]):
        bad = _need(t, "foresight", i, ("trajectory", "consequence"))
        if bad:
            return bad
    excluded_t = set()
    for i, t in enumerate(lists["excluded"]):
        bad = _need(t, "excluded", i, ("trajectory",))
        if bad:
            return bad
        raw_because = t.get("because")
        because = [
            b for b in (raw_because if isinstance(raw_because, list) else []) if b
        ]
        if not because:
            return _refuse(
                f'excluded "{t["trajectory"]}" cites no constraint. Infeasible needs an '
                "evidenced constraint (I1); if it is only unlikely or unknown, it belongs in "
                "`uncertain`"
            )
        for b in because:
            if b in assumptions:
                return _refuse(
                    f'excluded "{t["trajectory"]}" rests on assumption "{b}". An assumption is '
                    "not evidence: unknown is not infeasible (I1). Move it to `uncertain` with "
                    "what would resolve it"
                )
            if b not in constraints:
                return _refuse(
                    f'excluded "{t["trajectory"]}" cites "{b}", which is not a constraint here'
                )
            if _weak(_s(constraints[b].get("evidence"))):
                return _refuse(
                    f'constraint "{b}" has no evidence (got "{_s(constraints[b].get("evidence"))}"), '
                    f'so it cannot exclude "{t["trajectory"]}" (I1)'
                )
        t["because"] = because
        excluded_t.add(t["trajectory"].lower())
    for i, h in enumerate(lists["hazards"]):
        bad = _need(h, "hazards", i, ("trajectory", "prevention", "recovery"))
        if bad:
            return _refuse(
                bad["reason"]
                + " -- a feasible-but-unacceptable outcome needs a prevention "
                "and a recovery (I3)"
            )
        if h["trajectory"].lower() in excluded_t:
            return _refuse(
                f'"{h["trajectory"]}" is listed as both infeasible and a hazard. Infeasible and '
                "undesirable are different findings (I2): it is one or the other"
            )
    for i, u in enumerate(lists["uncertain"]):
        bad = _need(u, "uncertain", i, ("trajectory", "resolve_by"))
        if bad:
            return bad
    if not lists["predictions"]:
        return _refuse(
            "record at least one falsifiable prediction: `predictions: [{claim, observable, "
            "disconfirmed_if}]` (I4)"
        )
    for i, p in enumerate(lists["predictions"]):
        bad = _need(p, "predictions", i, ("claim", "observable", "disconfirmed_if"))
        if bad:
            return bad

    # Risk proportion: what each level must hold beyond the floor above.
    if not lists["hazards"] and len(no_hazard) < MIN_TEXT:
        return _refuse(
            "name at least one hazard {trajectory, prevention, recovery}, or say why there is "
            'none: `no_hazard_because: "<reason>"` ("none" alone is silence, not a finding)'
        )
    if risk in ("material", "protected"):
        if not lists["foresight"]:
            return _refuse(
                f"a {risk} assessment explores at least one trajectory: `foresight: "
                "[{trajectory, consequence, opportunity?}]`"
            )
        if len(horizon) < 2:
            return _refuse(
                f"a {risk} assessment names its horizon (when the predictions fall due)"
            )
    if risk == "protected":
        if not lists["hazards"]:
            return _refuse(
                "a protected effect leaves the machine or cannot be undone: name at least one "
                "hazard with its prevention and recovery; `no_hazard_because` is not enough here"
            )
        if not any(not _weak(_s(c.get("evidence"))) for c in constraints.values()):
            return _refuse(
                "a protected assessment rests on at least one EVIDENCED constraint "
                "`constraints: [{id, statement, evidence}]` -- the fact it is sure of, and how"
            )

    # I5: a changed constraint reopens every path it excluded.
    if prev:
        old = {c["id"]: c for c in prev.get("constraints", [])}
        mentioned = {
            _s(x.get("trajectory")).lower()
            for field in ("foresight", "excluded", "hazards", "uncertain")
            for x in lists[field]
        }
        for t in prev.get("excluded", []):
            kept = all(
                b in constraints
                and constraints[b].get("statement") == old.get(b, {}).get("statement")
                for b in t.get("because", [])
            )
            if not kept and _s(t.get("trajectory")).lower() not in mentioned:
                gone = [
                    b for b in t.get("because", []) if b not in constraints
                ] or t.get("because", [])
                return _refuse(
                    f'"{t["trajectory"]}" was excluded because of {", ".join(gone)}, which '
                    "changed. A changed constraint REOPENS the path (I5): re-adjudicate it in "
                    "foresight, hazards, uncertain, or excluded with a constraint that still holds"
                )

    receipt = {
        "policy": POLICY,
        "risk": risk,
        "horizon": horizon,
        **lists,
        "no_hazard_because": no_hazard,
        "basis": _digest(
            {"constraints": lists["constraints"], "assumptions": lists["assumptions"]}
        ),
        "bound": plan_binding(plan),
    }
    receipt["digest"] = _digest(receipt)
    return {"ok": True, "receipt": receipt}


# --- what an action is -------------------------------------------------------------------------

# A command word at the start of a command or after a separator; env assignments may precede it.
_CMD = r"(?:^|[\n;&|(]|\$\()\s*(?:sudo\s+)?(?:\w+=\S*\s+)*"
_PROTECTED_CMD = re.compile(
    _CMD
    + r"(?:"
    + r"git\s+(?:-C\s+\S+\s+)?push\b"
    + r"|gh\s+(?:pr\s+(?:create|merge|close|edit|review|comment|ready)"
    + r"|issue\s+(?:create|close|edit|comment|delete|transfer)"
    + r"|release\s+(?:create|delete|upload|edit)|workflow\s+(?:run|enable|disable)"
    + r"|run\s+(?:rerun|cancel|delete)|repo\s+(?:create|delete|edit|archive|rename)"
    + r"|secret\s+(?:set|delete)|variable\s+(?:set|delete))\b"
    + r"|gh\s+api\b[^\n|;&]*(?:-X\s*|--method[\s=]+)(?:POST|PATCH|PUT|DELETE)\b"
    + r"|gh\s+api\b[^\n|;&]*\s(?:-f|-F|--field|--raw-field|--input)\s"
    + r"|\S*lane-push-api\b|\S*estate-execute\s+lane-submit\b"
    + r"|kubectl\s+(?:apply|create|delete|patch|replace|scale|rollout|edit|annotate|label|cordon|drain|taint|set)\b"
    + r"|helm\s+(?:install|upgrade|uninstall|rollback|delete)\b"
    + r"|(?:terraform|tofu)\s+(?:apply|destroy|import)\b"
    + r"|docker\s+push\b|npm\s+publish\b|cargo\s+publish\b|twine\s+upload\b"
    + r"|wrangler\s+(?:deploy|publish|secret|r2\s+object\s+(?:put|delete))\b"
    + r"|vault\s+(?:write|delete|kv\s+(?:put|delete|destroy|patch))\b"
    + r"|rm\s+(?:-\w*r\w*f\w*|-\w*f\w*r\w*|-r\s+-f|-f\s+-r|--recursive\s+--force)\b"
    + r"|curl\b[^\n|;&]*(?:-X\s*|--request\s+)(?:POST|PUT|PATCH|DELETE)\b"
    + r"|curl\b[^\n|;&]*\s(?:-d|--data(?:-\w+)?|-F|--form)\s"
    + r")",
    re.I,
)
_PROTECTED_TOOLS = (
    "create_pull_request",
    "merge_pull_request",
    "pull_request_create",
    "send_message",
    "post_message",
    "send_email",
    "deploy",
    "publish",
)
_SHELLS = (
    "bash",
    "shell",
    "run_shell_command",
    "execute_command",
    "terminal",
    "exec",
    "estate_execute",
)


def _plan_module():
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    import plan  # noqa: PLC0415 - the sibling contract, loaded where it lives

    return plan


def _bare(tool: str) -> str:
    return _plan_module().bare(tool)


def is_protected_command(command: str) -> bool:
    return isinstance(command, str) and bool(_PROTECTED_CMD.search(command))


# A READ, for this clause: one plain command (no chaining, no redirection, no substitution) whose
# command word only looks. Deliberately small and identical in both copies (foresight.ts): a read
# this rule misses costs one routine assessment, never a refusal of recovery; an effect it called a
# read would be an effect admitted without foresight.
_UNSAFE = re.compile(r"[|;&`<>\n]|\$\(")
_READ_WORDS = frozenset(
    {
        "ls",
        "cat",
        "head",
        "tail",
        "wc",
        "grep",
        "rg",
        "pwd",
        "stat",
        "file",
        "du",
        "df",
        "which",
        "whoami",
        "date",
        "uname",
        "tree",
        "jq",
        "sha256sum",
        "md5sum",
        "diff",
        "cmp",
        "echo",
        "find",
    }
)
_FIND_WRITES = ("-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fls")
_GIT_READS = frozenset(
    {
        "status",
        "log",
        "diff",
        "show",
        "rev-parse",
        "ls-files",
        "blame",
        "describe",
        "shortlog",
        "grep",
        "cat-file",
        "ls-tree",
        "merge-base",
    }
)
_GH_NOUNS = frozenset({"pr", "issue", "run", "repo", "release", "workflow", "label"})
_GH_VERBS = frozenset({"view", "list", "status", "diff", "checks"})
_GH_API_WRITES = ("-X", "--method", "-f", "-F", "--field", "--raw-field", "--input")


def is_read_command(command: str) -> bool:
    if not isinstance(command, str) or _UNSAFE.search(command):
        return False
    toks = [t for t in command.split() if t]
    while toks and re.match(r"^\w+=", toks[0]):
        toks = toks[1:]
    if not toks:
        return False
    w, rest = toks[0], toks[1:]
    if w == "find":
        return not any(t in _FIND_WRITES for t in rest)
    if w in _READ_WORDS:
        return True
    if w == "git":
        while len(rest) >= 2 and rest[0] == "-C":
            rest = rest[2:]
        return bool(rest) and rest[0] in _GIT_READS
    if w == "gh":
        if len(rest) >= 2 and rest[0] in _GH_NOUNS and rest[1] in _GH_VERBS:
            return True
        if rest[:2] == ["auth", "status"] or rest[:1] == ["search"]:
            return True
        if rest[:1] == ["api"]:
            return not any(t.split("=", 1)[0] in _GH_API_WRITES for t in rest[1:])
    return False


def classify(tool: str, args=None) -> str:
    """read | effect | protected, for one tool call. Never raises."""
    plan = _plan_module()
    name = _bare(tool)
    low = name.lower().replace("-", "_")
    if (
        name == TOOL
        or name in plan.NEVER_BLOCKED
        or name in plan.MEMORY_READS
        or low in plan.HOUSEKEEPING
        or tool.lower() in plan.NATIVE_READS
    ):
        return "read"
    if any(t in low for t in _PROTECTED_TOOLS):
        return "protected"
    if any(low == sh or low.endswith("_" + sh) for sh in _SHELLS):
        cmd = args.get("command") if isinstance(args, dict) else args
        if not isinstance(cmd, str):
            return "effect"
        if is_protected_command(cmd):
            return "protected"
        return "read" if is_read_command(cmd) else "effect"
    return "effect"


TEMPLATE = (
    'assess_foresight({risk: "routine", predictions: [{claim: "<what this work will make '
    'true>", observable: "<the command or check that shows it>", disconfirmed_if: "<what '
    'would show it false>"}], no_hazard_because: "<why nothing feasible here is unacceptable>"})'
)
PROTECTED_TEMPLATE = (
    'assess_foresight({risk: "protected", horizon: "<when it falls due>", constraints: [{id: '
    '"c1", statement: "<a fact you rely on>", evidence: "<how you know: a command, a run id, a '
    'file>"}], foresight: [{trajectory: "<what could follow>", consequence: "<what it '
    'causes>"}], hazards: [{trajectory: "<feasible but unacceptable>", prevention: "<what stops '
    'it>", recovery: "<how it is undone>"}], predictions: [{claim, observable, '
    "disconfirmed_if}]})"
)


def admit(plan: dict | None, receipt: dict | None, tool: str, args=None) -> dict:
    """The admission clause: {"ok": True, "class": ...} or a refusal naming the one call that
    satisfies it. Reads and recovery are never refused; an effect needs a fresh receipt; a
    protected effect needs a fresh protected receipt."""
    kind = classify(tool, args)
    if kind == "read":
        return {"ok": True, "class": kind}
    if not plan:
        # No plan is the plan contract's refusal, not this one: admit and let it speak.
        return {"ok": True, "class": kind, "note": "no plan: the plan contract decides"}
    need = "protected" if kind == "protected" else "routine"
    if not receipt:
        return {
            "ok": False,
            "class": kind,
            "reason": (
                f"No anticipatory assessment for this plan, so {tool} ({kind}) is refused "
                "(idp#8414: Foresight and Negative Foresight before material work). One call: "
                + (PROTECTED_TEMPLATE if need == "protected" else TEMPLATE)
            ),
        }
    if receipt.get("policy") != POLICY:
        return {
            "ok": False,
            "class": kind,
            "reason": f"The assessment was made under {receipt.get('policy')}; policy is now "
            f"{POLICY}. Re-assess: "
            + (PROTECTED_TEMPLATE if need == "protected" else TEMPLATE),
        }
    if receipt.get("bound") != plan_binding(plan):
        return {
            "ok": False,
            "class": kind,
            "reason": (
                "The plan changed (goal, sub-goals or instruction) since the assessment, so it is "
                f"stale (I6) and {tool} is refused. Re-assess the plan you now hold: "
                + (PROTECTED_TEMPLATE if need == "protected" else TEMPLATE)
            ),
        }
    if need == "protected" and receipt.get("risk") != "protected":
        return {
            "ok": False,
            "class": kind,
            "reason": (
                f"{tool} is a protected effect (it leaves the machine or cannot be undone) and the "
                f"assessment is only {receipt.get('risk')}. Assess it as protected: "
                + PROTECTED_TEMPLATE
            ),
        }
    return {"ok": True, "class": kind, "receipt": receipt.get("digest", "")}


def replay(events) -> tuple[dict | None, dict | None]:
    """(plan, receipt) after an ordered stream of [tool, args] calls: plan-tool calls through the
    plan contract, assessments through validate(). Refused calls change nothing -- the same
    rule as the plan replay, so every surface reaches the same state from the same calls."""
    plan_mod = _plan_module()
    plan, receipt = None, None
    for tool, args in events:
        name = _bare(tool)
        if name == TOOL:
            r = validate(args, plan, receipt)
            if r["ok"]:
                receipt = r["receipt"]
        elif name in plan_mod.PLAN_TOOLS:
            r = plan_mod.apply(plan, tool, args)
            if r["ok"] and r.get("plan") is not None:
                plan = r["plan"]
    return plan, receipt


def transcript_events(text: str) -> list:
    """Every plan-tool and assessment call in a Claude Code transcript (JSONL), in order."""
    plan_mod = _plan_module()
    out = []
    for line in (text or "").splitlines():
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        msg = rec.get("message") if isinstance(rec, dict) else None
        content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            name = _bare(str(block.get("name", "")))
            if name == TOOL or name in plan_mod.PLAN_TOOLS:
                out.append([name, block.get("input") or {}])
    return out


# --- the durable ledger and the door -------------------------------------------------------------
# Receipts live in the SAME per-session ledger the plan lives in (plan.ledger_path), as ordinary
# {"tool": "assess_foresight", "args": ...} events: pi's extension appends them there, this module's
# shell door appends them there, and the executor door replays plan and assessment together -- one
# ledger, so a receipt made in one runtime admits the effect in another (cross-harness inheritance).


def ledger_events(session_id: str) -> list:
    plan_mod = _plan_module()
    out = []
    try:
        with open(plan_mod.ledger_path(session_id), encoding="utf-8") as fh:
            for line in fh:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if isinstance(rec, dict) and (
                    rec.get("tool") == TOOL or rec.get("tool") in plan_mod.PLAN_TOOLS
                ):
                    out.append([rec["tool"], rec.get("args") or {}])
    except OSError:
        return []
    return out


def ledger_state(session_id: str) -> tuple[dict | None, dict | None]:
    return replay(ledger_events(session_id))


def record(session_id: str, args) -> dict:
    """Check one assessment against this session's own plan and last receipt, then write it."""
    plan, prev = ledger_state(session_id)
    if not plan:
        return _refuse(
            "no plan declared in this session's ledger: an assessment is OF a plan. Declare it "
            "first (bin/estate-plan --session " + session_id + " declare_plan '<json>')"
        )
    r = validate(args, plan, prev)
    if not r["ok"]:
        return r
    if not _plan_module().append_plan_event(session_id, TOOL, args):
        return _refuse("the ledger could not be written; nothing was recorded")
    return r


def _sid(session_id=None) -> str:
    sid = (session_id or os.environ.get("ESTATE_SESSION_ID") or "").strip()
    if sid:
        return sid
    try:
        return _plan_module().resolve_session_id()
    except Exception:  # noqa: BLE001 - an unresolvable caller is automation, recorded by the plan door
        return ""


def door_admit(command: str, session_id=None) -> dict:
    """The executor door's clause, after its plan gate admitted `command`.
    {"ok": True, ...} or {"ok": False, "reason": "foresight_missing", "detail": ...}."""
    sid = _sid(session_id)
    if not sid:
        return {"ok": True, "reason": "no_session_presented"}
    try:
        if _plan_module().plan_lock_disabled():
            return {"ok": True, "reason": "plan_lock_disabled"}
    except Exception:  # noqa: BLE001, S110 - the plan door already decided this
        pass
    plan, receipt = ledger_state(sid)
    v = admit(plan, receipt, "execute_command", {"command": command})
    if v["ok"]:
        return {
            "ok": True,
            "reason": "assessed" if receipt else "not_an_effect",
            "class": v["class"],
        }
    return {
        "ok": False,
        "reason": "foresight_missing",
        "class": v["class"],
        "detail": v["reason"]
        + " -- through the shell, one command: "
        + ESTATE_FORESIGHT
        + " --session "
        + sid
        + " '<the same json>'",
    }


ESTATE_FORESIGHT = os.path.join(
    os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    ),
    "bin",
    "estate-foresight",
)


# --- evaluation: predicted versus observed -------------------------------------------------------


def scorecard(receipts: list, outcomes: list) -> dict:
    """The independent evaluation's arithmetic. `outcomes` are observations
    {digest, prediction: i, held: bool} and {digest, happened: "<trajectory>"}.

    predictive_accuracy  held predictions / settled predictions
    false_exclusions     trajectories a receipt excluded that then happened (I1 was wrong)
    missed_hazards       trajectories that happened and the receipt named nowhere
    """
    by = {r.get("digest"): r for r in receipts}
    settled = held = 0
    false_excl, missed = [], []
    for o in outcomes:
        r = by.get(o.get("digest"))
        if not r:
            continue
        if "prediction" in o:
            settled += 1
            held += 1 if o.get("held") else 0
        if "happened" in o:
            t = _s(o["happened"]).lower()
            named = {
                _s(x.get("trajectory")).lower()
                for f in ("foresight", "hazards", "uncertain")
                for x in r.get(f, [])
            }
            if t in {_s(x.get("trajectory")).lower() for x in r.get("excluded", [])}:
                false_excl.append(o["happened"])
            elif t not in named:
                missed.append(o["happened"])
    return {
        "receipts": len(receipts),
        "settled_predictions": settled,
        "predictive_accuracy": (held / settled) if settled else None,
        "false_exclusions": false_excl,
        "missed_hazards": missed,
    }


def main(argv: list) -> int:
    if len(argv) >= 2 and argv[0] == "check":
        r = validate(json.loads(argv[1]))
        print(
            json.dumps(
                r if not r["ok"] else {"ok": True, "digest": r["receipt"]["digest"]}
            )
        )
        return 0 if r["ok"] else 1
    if len(argv) >= 2 and argv[0] == "classify":
        args = json.loads(argv[2]) if len(argv) > 2 else None
        print(classify(argv[1], args))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
