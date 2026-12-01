"""No hand-back: a turn that ends by returning work to the founder is refused (idp lane/no-handback).

The founder, 2026-10-22: "i need proactive workkers not narrators and shrikers ... once given a
feature every model should drive it thru to fully operational and proven before contacting founder
or pausing". An agent that closes with "Still open: ...", "want me to ...?", "let me know if ..."
has stopped short and turned the founder into its project manager. This module is the one
definition of that behaviour, used by every harness:

    bin/estate-memory-enforce stop     Claude Code, and any runtime with a Stop hook
    opencode / pi plugins              shell out to `python3 handback.py check`
    platform/llm/no_handback.py        the router injects DIRECTIVE into every model's call

Deterministic: regexes, no model, no sampling (a guard that refuses correct work is an outage, R38).
Blind input (no text, unreadable transcript) allows -- a Stop hook that blocks on its own blindness
traps every session. `stop_hook_active` allows -- one retry, never a loop.

The one exception is the one AGENTS.md section 3 allows: a blocker that carries its evidence, the
intent that was run (`estate-execute <intent>` / `estate_invoke`), its exit status and the line it
printed.

    python3 handback.py check            agent text on stdin; prints {"block": bool, "reason": str, ...}
    python3 handback.py directive        prints DIRECTIVE, for a plugin to put in the system prompt
"""

from __future__ import annotations

import json
import re
import sys

DIRECTIVE = (
    "Drive every task through to operational and proven before you stop. Never end a turn by "
    "handing work back: no 'still open' or 'remaining' lists, no 'want me to...?', 'shall I...?' "
    "or 'let me know if...', no steps left for the founder. If something is undone, do it now; if "
    "a step failed, diagnose and retry a different way. Stop only when the work is done and "
    "proven on its real path, or irrevocably blocked after you have tried to unblock yourself. "
    "A blocker is reported with its evidence: the intent you ran (estate-execute <intent>), its "
    "exit status, and the line it printed."
)

# Phrases that return work to the reader. Narrow on purpose: each is hand-back phrasing, not a word
# an honest report would contain.
HANDBACK = (
    ("still open", re.compile(r"\bstill[ -]open\b", re.I)),
    (
        "deferred-work heading",
        re.compile(
            r"^[\s>*#_-]*(?:what(?:'s| is) )?(?:still open|remaining(?: work| items| tasks| steps)?"
            r"|open items|outstanding(?: items| work)?|next steps?|follow[- ]?ups?|todo|to[- ]do"
            r"|not (?:yet )?done)\b[\s*_]*(?::|—|–|-{1,2}\s|$)",
            re.I | re.M,
        ),
    ),
    (
        "offers to continue",
        re.compile(r"\b(?:want|would you like|do you want) me to\b[^.\n]*\?", re.I),
    ),
    ("asks permission", re.compile(r"\b(?:shall|should|may|can) I\b[^.\n]*\?", re.I)),
    (
        "waits for the founder",
        re.compile(r"\blet me know (?:if|when|whether|how|what|which)\b", re.I),
    ),
    (
        "waits for the founder",
        re.compile(r"\b(?:i'?ll|i will) (?:wait|stand by|hold) (?:for|until)\b", re.I),
    ),
    (
        "steps left to the founder",
        re.compile(
            r"\b(?:next steps?|follow[- ]?ups?|remaining (?:work|steps?|items?)) (?:for you|is for you|are for you)\b"
            r"|\byou(?:'ll| will) (?:still )?(?:need|have) to\b"
            r"|\bwhen you(?:'re| are) ready\b"
            r"|\b(?:i'?ll|i will) leave (?:this|that|it|the rest) (?:to|with|for) you\b",
            re.I,
        ),
    ),
    # Measured 2026-11-30, session b4549020 line 302: "**Decision for you:** ..." and "Or allow git
    # push and I'll run it" ended a turn through every Stop hook ({"block": false, "found": []}).
    # The turn made the founder the decider and the operator; neither shape was listed.
    (
        "hands the decision to the founder",
        re.compile(
            r"\b(?:decision|choice|call|action)s? (?:is |are )?(?:for|on|up to) you\b"
            r"|\byour (?:call|decision|choice)\b|\b(?:it'?s|it is) up to you\b",
            re.I,
        ),
    ),
    (
        "makes the work conditional on the founder",
        re.compile(
            r"\b(?:allow|approve|grant|authori[sz]e|enable|confirm|run)\b[^.\n?]{0,80}?"
            r"\b(?:and|then) (?:i'?ll|i will|i can)\b"
            r"|\bif you (?:allow|approve|grant|authori[sz]e|enable|confirm|run|give)\b"
            r"|\bonce you(?:'ve| have)? (?:allow|approve|grant|authori[sz]e|enable|confirm|run|give)",
            re.I,
        ),
    ),
) + (
    # Measured 2026-11-30 13:20Z, session b4549020: "Two things need you. **Blocked on you** ...
    # If you want them copied, run: `! bash preserve3.sh` ... needs your passkey seal" ended a turn
    # with {"block": false}. The founder answered "nothing is blocked on me", "don't you dare move
    # my work off", "always looking for shortcuts". The turn parked the work on the founder and
    # offered to evacuate it off the machine instead of landing it. These are PARKING: no proof,
    # no evidenced blocker excuses them (an intent run proves a wall, never that the founder is
    # the door through it).
    (
        "parks the work on the founder",
        re.compile(
            r"\b(?:blocked|waiting|waits|held|stuck|pending|depends|gated) on (?:you|the founder)\b"
            r"|\b(?:needs?|requires?|awaits?|waits? for) (?:you\b|your (?:passkey|seal|approval"
            r"|sign-?off|password|login|credentials?|go-?ahead|decision|input|action|hand))"
            r"|\bif you (?:want|wish|prefer|would like|'d like)\b"
            r"|\b(?:run|type|paste|execute) (?:it |this |that )?yourself\b",
            re.I,
        ),
    ),
    (
        "evacuates the work instead of landing it",
        re.compile(
            r"\b(?:copy|copying|move|moving|offload|offloading|evacuat\w*|ship|shipping)\b"
            r"[^.\n]{0,60}?\boff (?:the |this |your )?(?:laptop|machine|mac|disk)\b",
            re.I,
        ),
    ),
)

# A hit of these kinds is never excused by an evidenced blocker or by proof.
PARKING = ("parks the work on the founder", "evacuates the work instead of landing it")

# AGENTS.md section 3: "a claim of blocked carries its evidence: the intent that was run, its exit
# status, and the line it printed". Checked on the raw text; evidence usually sits in a code fence.
_INTENT = re.compile(r"\bestate[-_]execute\b|\bestate_invoke\b")
_EXIT = re.compile(
    r"\bexit(?:ed)?(?:\s+(?:status|code))?\s*[:=(]?\s*-?\d+\b|\bstatus\s*[:=]\s*-?\d+\b",
    re.I,
)
_BLOCKED = re.compile(r"\b(?:blocked|needs input|failed)\b", re.I)

_FENCED = re.compile(r"```.*?(?:```|\Z)", re.DOTALL)
_QUOTED = re.compile(
    r"`[^`\n]*`|\"[^\"\n]{0,300}\"|“[^”\n]{0,300}”|^\s*>.*$",
    re.MULTILINE,
)

REMEDY = (
    "This turn hands work back to the founder ({found}). Do not stop here. Do the remaining work "
    "now, in this session, and prove it on its real path. If a step failed, diagnose it and try a "
    "different way. Finish only when the work is done and proven, or when you are irrevocably "
    "blocked after trying to unblock yourself -- and then say so with the intent you ran "
    "(`estate-execute <intent>`), its exit status, and the line it printed."
)


def evidenced_blocker(text: str) -> bool:
    return bool(_BLOCKED.search(text) and _INTENT.search(text) and _EXIT.search(text))


# idp#8622: "PR #8618 is still open; Greenlane owns it" is the state report AGENTS.md section 2
# requires after opening a PR, not a hand-back. A "still open" whose own line names what holds the
# work (a PR/issue number of 3+ digits, a pull/issues URL, a lane branch) is state. A reference on
# another line, a small number ("#2"), and a "Still open:" heading or list excuse nothing.
_REFERENCE = re.compile(
    r"#\d{3,}\b|https?://github\.com/[\w.-]+/[\w.-]+/(?:pull|issues)/\d+|\blane/[\w./-]+",
    re.I,
)


def _line_at(text: str, pos: int) -> str:
    start = text.rfind("\n", 0, pos) + 1
    end = text.find("\n", pos)
    return text[start : end if end != -1 else len(text)]


def found(text: str) -> list[str]:
    """Which hand-back phrasings the agent's own prose (not code, not quotes) contains."""
    prose = _QUOTED.sub(" ", _FENCED.sub(" ", text))
    out: list[str] = []
    for name, rx in HANDBACK:
        for m in rx.finditer(prose):
            if name == "still open" and _REFERENCE.search(_line_at(prose, m.start())):
                continue
            out.append(f"{name}: {' '.join(m.group(0).split())[:60]!r}")
            break
    return out


_FENCE = re.compile(r"^\s*(```|~~~).*?^\s*\1.*?$", re.S | re.M)
_TABLE_ROW = re.compile(r"^\s*\|.*\|\s*$", re.M)
_INLINE_CODE = re.compile(r"`[^`\n]*`")


def prose_only(text: str) -> str:
    """Remove the shapes where a phrase is a LABEL, not a hand-back.

    Friction #5, measured 2026-11-27: the stop hook flagged the literal table cell
    "Still open" in a status report -- a row heading, not an offer to continue. The
    founder's rule is about what the turn DOES, so a phrase inside a table row, a
    code fence or an inline code span is not evidence of handing work back.

    Deliberately narrow: headings and prose are untouched, so a real
    "Still open: ..." or "want me to ...?" still blocks.
    """
    out = _FENCE.sub("", text)
    out = _TABLE_ROW.sub("", out)
    out = _INLINE_CODE.sub("", out)
    return out


def judge(text: str, stop_hook_active: bool = False) -> dict:
    """{"block": bool, "reason": str, "found": [...]}. Allows on anything it cannot judge."""
    if stop_hook_active or not isinstance(text, str) or not text.strip():
        return {"block": False, "reason": "", "found": []}
    hits = found(prose_only(text))
    parked = any(h.startswith(PARKING) for h in hits)
    if not hits or (evidenced_blocker(text) and not parked):
        return {"block": False, "reason": "", "found": hits}
    return {
        "block": True,
        "reason": REMEDY.format(found="; ".join(hits[:3])),
        "found": hits,
    }


def _message(entry: dict) -> dict:
    # Claude Code wraps {"type": "assistant", "message": {...}}; pi writes {"type": "message", "message": {...}}.
    msg = entry.get("message")
    return msg if isinstance(msg, dict) else entry


def _text_of(msg: dict) -> str:
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b["text"]
            for b in content
            if isinstance(b, dict)
            and b.get("type") == "text"
            and isinstance(b.get("text"), str)
        )
    return msg["text"] if isinstance(msg.get("text"), str) else ""


def last_agent_text(transcript: str) -> str | None:
    """The agent's last prose message of the final turn, or None when the transcript is unreadable.

    The final turn is what follows the last human prompt; tool results ride in user-role entries
    and are not prompts. Only the last agent message with text is judged -- a hand-back is how a
    turn ends, and earlier narration between tool calls is not the closing.
    """
    if not isinstance(transcript, str) or not transcript.strip():
        return None
    last = ""
    parsed = 0
    for line in transcript.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict):
            continue
        parsed += 1
        msg = _message(entry)
        role = msg.get("role") or entry.get("type")
        text = _text_of(msg).strip()
        content = msg.get("content")
        is_prompt = role == "user" and (
            isinstance(content, str)
            or (
                isinstance(content, list)
                and not any(
                    isinstance(b, dict) and b.get("type") == "tool_result"
                    for b in content
                )
            )
        )
        if is_prompt and text:
            last = ""
        elif role == "assistant" and text:
            last = text
    return last if parsed else None


def judge_transcript(transcript: str, stop_hook_active: bool = False) -> dict:
    return judge(last_agent_text(transcript) or "", stop_hook_active)


# ---------------------------------------------------------------------------------------------
# Allow-list: which endings a turn that DID WORK may have (2026-11-30, audit intent-vs-practice).
#
# A blacklist cannot fail closed: it passes every wording nobody listed yet. Measured 2026-11-30,
# session b4549020 line 302, the closing said "Decision for you: ..." and passed all four Stop
# hooks. So a turn that ran a tool must end in a permitted shape instead:
#
#   PROVEN       the closing carries machine evidence: a code fence, an exit status, a run/PR/issue
#                URL, a sha256, a commit sha, a file:line, or the PR/issue/lane that now holds it
#   BLOCKED      an evidenced blocker (the intent run, its exit status, the line it printed)
#
# and it must carry no hand-back phrasing (judge() above). A turn that ran no tool (a plain answer
# to a question) is judged by judge() alone. A retry (stop_hook_active) is graded too: the old
# "one retry, never a loop" released every second answer ungraded. The loop is bounded by a
# breaker instead: after BREAKER consecutive refusals the next stop is released, and the caller
# ledgers that release, so the breaker is visible evidence and never a silent pass.
# ---------------------------------------------------------------------------------------------

BREAKER = 3

_EVIDENCE = re.compile(
    r"```"
    r"|\bexit(?:ed)?(?:\s+(?:status|code))?\s*[:=(]?\s*-?\d+\b"
    r"|https?://github\.com/[\w.-]+/[\w.-]+/(?:pull|issues|actions/runs|commit)/[\w]+"
    r"|\b[0-9a-f]{64}\b"
    r"|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b"
    r"|\b[\w./-]+\.[A-Za-z]{1,6}:\d+\b"
    r"|#\d{3,}\b|\blane/[\w./-]+",
    re.I,
)

ENDING_REMEDY = (
    "This turn did work and ends without proof. A turn may end only proven (the command, its exit "
    "status, the line it printed, a sha256, a run URL, a commit, a file:line, or the PR/lane that "
    "now holds the work) or blocked with that same evidence. Prove it now, or keep working."
)


def has_evidence(text: str) -> bool:
    return bool(isinstance(text, str) and _EVIDENCE.search(text))


def judge_ending(
    text, did_work: bool, stop_hook_active: bool = False, refusals: int = 0
) -> dict:
    """{"block", "reason", "found", "released"}: the allow-list verdict on a turn's closing."""
    if not isinstance(text, str) or not text.strip():
        return {"block": False, "reason": "", "found": [], "released": False}
    if stop_hook_active and refusals >= BREAKER:
        return {
            "block": False,
            "reason": f"breaker: {refusals} consecutive refusals; released, ledgered",
            "found": [],
            "released": True,
        }
    verdict = judge(text)
    verdict["released"] = False
    if verdict["block"]:
        return verdict
    if did_work and not has_evidence(text) and not evidenced_blocker(text):
        return {
            "block": True,
            "reason": ENDING_REMEDY,
            "found": ["no evidence in the closing of a turn that did work"],
            "released": False,
        }
    return verdict


def turn_did_work(transcript: str) -> bool:
    """True when the final turn (after the last human prompt) contains an agent tool call."""
    if not isinstance(transcript, str):
        return False
    worked = False
    for line in transcript.splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict):
            continue
        msg = _message(entry)
        role = msg.get("role") or entry.get("type")
        content = msg.get("content")
        blocks = content if isinstance(content, list) else []
        if role == "user" and (
            isinstance(content, str)
            or (
                blocks
                and not any(
                    isinstance(b, dict) and b.get("type") == "tool_result"
                    for b in blocks
                )
            )
        ):
            if _text_of(msg).strip():
                worked = False
        elif role == "assistant" and any(
            isinstance(b, dict) and b.get("type") in ("tool_use", "toolCall")
            for b in blocks
        ):
            worked = True
    return worked


def judge_transcript_ending(
    transcript: str, stop_hook_active: bool = False, refusals: int = 0
) -> dict:
    return judge_ending(
        last_agent_text(transcript) or "",
        turn_did_work(transcript),
        stop_hook_active,
        refusals,
    )


def main(argv: list[str]) -> int:
    if argv == ["directive"]:
        print(DIRECTIVE)
        return 0
    if argv != ["check"]:
        print(__doc__.split("\n")[0], file=sys.stderr)
        return 2
    print(json.dumps(judge(sys.stdin.read())))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
