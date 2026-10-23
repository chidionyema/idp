"""A live plan's time left is its own pace: elapsed / sub-goals done x sub-goals left (idp#6974)."""

from __future__ import annotations

import json

from fleetview_backend import plan_pace, sessions

T0 = "2026-10-23T08:00:00.000Z"


def _call(ts: str, name: str, args: dict) -> str:
    return json.dumps(
        {
            "timestamp": ts,
            "type": "assistant",
            "message": {"content": [{"type": "tool_use", "name": name, "input": args}]},
        }
    )


def _plan(n: int, goal: str = "ship the pace estimate to Fleet") -> dict:
    return {
        "goal": goal,
        "subgoals": [{"id": f"g{i}", "text": f"step number {i}"} for i in range(n)],
    }


def _finish(ts: str, gid: str) -> list[str]:
    p = "mcp__estate-memory__"
    return [
        _call(
            ts,
            p + "add_bdd",
            {"goal_id": gid, "given": "a state", "when": "it acts", "then": "it shows"},
        ),
        _call(
            ts,
            p + "address_edgecases",
            {"goal_id": gid, "edgecases": ["none, because test"]},
        ),
        _call(
            ts,
            p + "address_2nd_order_effects",
            {"goal_id": gid, "effects": ["none, because test"]},
        ),
        _call(ts, p + "complete_goal", {"goal_id": gid}),
    ]


def _transcript(*lines: str) -> str:
    return "\n".join(lines) + "\n"


def test_three_of_five_done_in_ninety_minutes_leaves_about_an_hour():
    text = _transcript(
        _call(T0, "mcp__estate-memory__declare_plan", _plan(5)),
        *_finish("2026-10-23T08:30:00Z", "g0"),
        *_finish("2026-10-23T09:00:00Z", "g1"),
        *_finish("2026-10-23T09:30:00Z", "g2"),
    )
    p = plan_pace.pace_from_transcript(text)
    assert (p["done"], p["total"], p["remaining_min"]) == (3, 5, 60.0)
    assert p["line"] == "3/5 · ~60 min left"


def test_nothing_done_gives_no_number():
    text = _transcript(
        _call(T0, "mcp__estate-memory__declare_plan", _plan(4)),
        json.dumps(
            {"timestamp": "2026-10-23T09:00:00Z", "type": "user", "message": {}}
        ),
    )
    p = plan_pace.pace_from_transcript(text)
    assert p["remaining_min"] is None
    assert p["line"] == "0/4 · estimate after the first subgoal"


def test_a_refused_completion_does_not_count():
    gid = "g0"
    text = _transcript(
        _call(T0, "mcp__estate-memory__declare_plan", _plan(2)),
        # complete_goal before add_bdd is refused by plan.apply, so it changed nothing.
        _call(
            "2026-10-23T08:10:00Z",
            "mcp__estate-memory__complete_goal",
            {"goal_id": gid},
        ),
    )
    assert plan_pace.pace_from_transcript(text)["done"] == 0


def test_a_new_goal_restarts_the_clock_and_a_revision_does_not():
    text = _transcript(
        _call(
            T0, "mcp__estate-memory__declare_plan", _plan(2, "the old piece of work")
        ),
        _call("2026-10-23T10:00:00Z", "mcp__estate-memory__revise_plan", _plan(2)),
        _call("2026-10-23T10:20:00Z", "mcp__estate-memory__revise_plan", _plan(3)),
        *_finish("2026-10-23T10:40:00Z", "g0"),
    )
    p = plan_pace.pace_from_transcript(text)
    assert p["started_at"] == "2026-10-23T10:00:00Z"
    assert (p["done"], p["total"], p["remaining_min"]) == (1, 3, 80.0)


def test_a_subagents_calls_are_not_this_sessions_plan():
    line = json.loads(_call(T0, "mcp__estate-memory__declare_plan", _plan(2)))
    line["isSidechain"] = True
    assert plan_pace.pace_from_transcript(json.dumps(line)) is None


def test_the_board_row_carries_the_pace(tmp_path, monkeypatch):
    uuid = "0b1c2d3e-0000-4000-8000-000000000001"
    (tmp_path / "-proj").mkdir()
    (tmp_path / "-proj" / f"{uuid}.jsonl").write_text(
        _transcript(
            _call(T0, "mcp__estate-memory__declare_plan", _plan(2)),
            *_finish("2026-10-23T08:15:00Z", "g0"),
        )
    )
    monkeypatch.setenv("ESTATE_TRANSCRIPT_ROOTS", str(tmp_path))
    rows = sessions._with_plan(
        [
            {
                "session_id": f"claude-code:{uuid}",
                "runtime": "claude-code",
                "state": "running",
            },
            {
                "session_id": "claude-code:not-on-disk",
                "runtime": "claude-code",
                "state": "running",
            },
            {
                "session_id": f"claude-code:{uuid}",
                "runtime": "claude-code",
                "state": "stopped",
            },
        ]
    )
    assert rows[0]["plan"]["line"] == "1/2 · ~15 min left"
    assert rows[1]["plan"] is None
    assert "plan" not in rows[2]


def test_face_reads_the_same_line():
    from fleetview_backend import voice

    row = {
        "session_id": "claude-code:abc123",
        "runtime": "claude-code",
        "activity": "thinking",
        "task": "pace estimate",
        "plan": {"line": "3/5 · ~60 min left"},
    }
    assert "plan 3/5 · ~60 min left" in voice.fleet_summary([row])
