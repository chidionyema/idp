"""FleetView: how long a live plan has left, from its own pace (idp#6974).

THE ESTIMATE. A session's plan is a goal with sub-goals, and the plan contract records when it was
declared and when each sub-goal was completed. So the plan's own pace is the estimate:

    remaining ~= (time since the plan was declared / sub-goals done) x sub-goals left

No history and no model guess (founder 2026-10-23: "if 5 subgoals for example and 3/5 done then we
should be able to estimate"). Elapsed time already carries the waiting -- CI, the lane, a loaded
cluster -- so the pace is the estate's real speed today, not an idealised one; a plan that grows
corrects the estimate on its next completion. With nothing done there is no pace yet, and the line
says so rather than inventing a number.

WHERE THE PLAN LIVES. Nowhere but the session transcript: platform/estate/memory/plan.py rebuilds
it by replaying the transcript's plan-tool calls, refused calls changing nothing. This replays the
same calls through the same `plan.apply`, and reads each call's time from the transcript line's
own `timestamp`, so the board's plan is the plan the lock enforces, never a second copy of it.

CONFIG (LAW 46):
  ESTATE_TRANSCRIPT_ROOTS  colon-separated Claude Code `projects` directories holding
                           <slug>/<session uuid>.jsonl (default: the estate harness's, then
                           ~/.claude's)
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
from typing import Any

_DEFAULT_ROOTS = "~/.estate/harness/cc/projects:~/.claude/projects"
_PLAN_MODULE = (
    Path(__file__).resolve().parents[5] / "platform" / "estate" / "memory" / "plan.py"
)

# (path, mtime_ns, size) -> pace. A live transcript grows every turn, so a changed file is a
# re-read; an unchanged one -- most of a 7-day board -- is not read twice.
_cache: dict[tuple[str, int, int], dict[str, Any] | None] = {}
_plan_mod = None


def _plan():
    """platform/estate/memory/plan.py, loaded by path (mirrors sessions.py's own loaders)."""
    global _plan_mod
    if _plan_mod is None:
        spec = importlib.util.spec_from_file_location(
            "fleetview_plan_impl", _PLAN_MODULE
        )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"cannot load {_PLAN_MODULE}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _plan_mod = module
    return _plan_mod


def _roots() -> list[Path]:
    raw = os.environ.get("ESTATE_TRANSCRIPT_ROOTS", _DEFAULT_ROOTS)
    return [Path(os.path.expanduser(p)) for p in raw.split(":") if p]


def _ts(value: Any) -> dt.datetime | None:
    if not isinstance(value, str):
        return None
    try:
        t = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)


def _iso(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _duration(minutes: float) -> str:
    if minutes < 90:
        return f"~{max(1, round(minutes))} min"
    return f"~{minutes / 60:.1f} h"


def pace_from_transcript(text: str) -> dict[str, Any] | None:
    """The live plan in a Claude Code transcript and its pace, or None when it has no plan."""
    plan_mod = _plan()
    names = set(plan_mod.PLAN_TOOLS) | {"estate-plan"}
    plan = None
    started: dt.datetime | None = None
    last: dt.datetime | None = None
    for line in text.splitlines():
        if '"timestamp"' not in line:
            continue
        hit = '"tool_use"' in line and any(n in line for n in names)
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if not isinstance(msg, dict) or msg.get("isSidechain"):
            continue  # a subagent's calls are its own session, not this one's plan
        at = _ts(msg.get("timestamp"))
        if at is None:
            continue
        last = at if last is None or at > last else last
        if not hit:
            continue
        content = (msg.get("message") or {}).get("content")
        for block in content if isinstance(content, list) else []:
            if not (isinstance(block, dict) and block.get("type") == "tool_use"):
                continue
            call = plan_mod.as_plan_call(
                str(block.get("name", "")), block.get("input") or {}
            )
            if not call:
                continue
            r = plan_mod.apply(plan, *call)
            if not r["ok"]:
                continue  # refused: it changed nothing when it was made, so it changes nothing here
            # A new goal is a new piece of work and its clock starts now; a revision that keeps
            # the goal (a sub-goal added or reworded) keeps the clock running.
            if plan is None or r["plan"]["goal"] != plan["goal"]:
                started = at
            plan = r["plan"]
    if plan is None or started is None:
        return None

    total = len(plan["subgoals"])
    done = len(plan["done"])
    left = total - done
    elapsed = max(0.0, ((last or started) - started).total_seconds() / 60)
    if left == 0:
        remaining, line = 0.0, f"{done}/{total} · done"
    elif done == 0:
        remaining, line = None, f"0/{total} · estimate after the first subgoal"
    else:
        remaining = elapsed / done * left
        line = f"{done}/{total} · {_duration(remaining)} left"
    return {
        "goal": plan["goal"],
        "done": done,
        "total": total,
        "started_at": _iso(started),
        "elapsed_min": round(elapsed, 1),
        "remaining_min": None if remaining is None else round(remaining, 1),
        "line": line,
    }


def transcript_for(session_uuid: str) -> Path | None:
    if not session_uuid or "/" in session_uuid or session_uuid.startswith("."):
        return None
    for root in _roots():
        for path in root.glob(f"*/{session_uuid}.jsonl"):
            if path.is_file():
                return path
    return None


def pace_for_session(session_id: str) -> dict[str, Any] | None:
    """The pace of the board row `session_id` ("claude-code:<uuid>" or "<repo>:<uuid>"), or None
    when it has no transcript on this machine or no plan in it. Never raises: a board row must not
    disappear because its estimate could not be read."""
    try:
        path = transcript_for(session_id.rsplit(":", 1)[-1])
        if path is None:
            return None
        st = path.stat()
        key = (str(path), st.st_mtime_ns, st.st_size)
        if key not in _cache:
            for old in [k for k in _cache if k[0] == key[0]]:
                del _cache[old]
            _cache[key] = pace_from_transcript(path.read_text(errors="replace"))
        return _cache[key]
    except Exception:  # noqa: BLE001 - the estimate is an annotation, never a dependency
        return None
