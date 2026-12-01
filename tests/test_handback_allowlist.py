"""Falsifier: a turn that did work may end only proven or evidenced-blocked (allow-list).

Measured 2026-11-30, session b4549020, transcript line 302: a blacklist of hand-back phrases
passed a closing that handed the founder a decision, because nobody had listed that wording. An
allow-list fails closed on a new wording: a working turn's closing must carry machine evidence.
On main, handback has no judge_ending, so every test here fails there.
"""

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "platform", "estate", "memory"))
import handback  # noqa: E402

LINE_302 = (
    "Audit done. My push to GitHub was blocked by the permission check.\n\n"
    "**Decision for you:** I wrote `preserve.sh` (additive, no force). Run it yourself with "
    "`! bash preserve.sh`. Or allow git push and I'll run it and confirm what landed."
)

# Wordings no blacklist lists: each ends a working turn with no proof.
UNPROVEN = [
    LINE_302,
    "Done.",
    "All set, the hook is in place and everything works now.",
    "I've finished the migration; it should be good to go.",
    "That covers it. The gate is fixed.",
]

PROVEN = [
    "Pushed `PUSHED c85a4f17ebaea58417a5986f370e7b02f93b8a3b` to the lane.",
    "Tests: 18 passed.\n```\n$ python3 -m pytest tests/x.py\n18 passed\n```",
    "lane-tests green: https://github.com/chidionyema/idp/actions/runs/46405626288",
    "Fixed the regex at platform/estate/memory/handback.py:212; the replay refuses line 302.",
    "sha256 3dbd872af0314b335a98d9cade6d3b8c7449afd0420af722dcac28d4312b131b for AUDIT.md.",
    "Greenlane holds it on PR #8884 until the freeze lifts.",
    "curl -s /health exited 0 and printed the deployed commit.",
]

BLOCKER = (
    "Blocked: the lane cannot push.\n$ estate-execute lane-submit\nexit status 1\n"
    "fatal: Authentication failed"
)


def test_unproven_endings_of_a_working_turn_are_refused():
    for text in UNPROVEN:
        v = handback.judge_ending(text, did_work=True)
        assert v["block"], text


def test_proven_endings_pass():
    for text in PROVEN:
        v = handback.judge_ending(text, did_work=True)
        assert not v["block"], (text, v)


def test_proof_does_not_excuse_a_hand_back():
    assert handback.judge_ending(
        "Pushed c85a4f17. Want me to deploy it?", did_work=True
    )["block"]


def test_evidenced_blocker_passes():
    assert not handback.judge_ending(BLOCKER, did_work=True)["block"]


def test_a_plain_answer_with_no_tool_call_is_judged_by_the_blacklist_only():
    assert not handback.judge_ending("Paris is the capital of France.", did_work=False)[
        "block"
    ]
    assert handback.judge_ending("Want me to look it up?", did_work=False)["block"]


def test_a_common_word_is_not_a_commit_sha():
    # hex-only words ("defaced", "accede") are not evidence; a sha needs a digit and a letter
    assert handback.judge_ending("The page was defaced and fixed.", did_work=True)[
        "block"
    ]


def test_retries_are_graded_until_the_breaker():
    for n in range(handback.BREAKER):
        v = handback.judge_ending("Done.", True, stop_hook_active=True, refusals=n)
        assert v["block"] and not v["released"], n
    v = handback.judge_ending(
        "Done.", True, stop_hook_active=True, refusals=handback.BREAKER
    )
    assert not v["block"] and v["released"] and v["reason"].startswith("breaker")


def _line(role, content):
    return json.dumps({"type": role, "message": {"role": role, "content": content}})


def test_turn_did_work_reads_only_the_final_turn():
    worked = "\n".join(
        [
            _line("user", "fix it"),
            _line("assistant", [{"type": "tool_use", "name": "Bash", "input": {}}]),
            _line("user", [{"type": "tool_result", "content": "ok"}]),
            _line("assistant", [{"type": "text", "text": "Done."}]),
        ]
    )
    assert handback.turn_did_work(worked)
    assert handback.judge_transcript_ending(worked)["block"]
    talk = worked + "\n" + _line("user", "what is 2+2?") + "\n"
    talk += _line("assistant", [{"type": "text", "text": "4"}])
    assert not handback.turn_did_work(talk)
    assert not handback.judge_transcript_ending(talk)["block"]


# 2026-11-30 13:20Z, the same session, after the allow-list landed in this lane: proof everywhere,
# an estate-execute run quoted, and the work parked on the founder and offered off the machine.
PARKED = (
    "| Freeze | `estate-execute ci.status` | 0 | `2 passed, all green` |\n\n"
    "The goal is not fully reached. Two things need you.\n\n**Blocked on you**\n\n"
    "1. **Copying the other 553 untracked work files off the laptop.** If you want them "
    "copied, run:\n   `! bash preserve3.sh`\n"
    "2. **Lifting the freeze.** The recovery permit needs your passkey seal. exit=3"
)


def test_parking_the_work_on_the_founder_is_refused_even_with_proof():
    v = handback.judge_ending(PARKED, did_work=True)
    assert v["block"], v
    assert any(h.startswith("parks the work on the founder") for h in v["found"]), v
    assert any(h.startswith("evacuates the work") for h in v["found"]), v


def test_each_parking_shape_alone_is_refused():
    for text in (
        "Blocked on you: estate-execute lane-submit exit 1.",
        "Pushed c85a4f17. This needs your approval before it merges.",
        "sha256 3dbd872af0314b335a98d9cade6d3b8c7449afd0420af722dcac28d4312b131b. "
        "If you want it deployed, say so.",
        "exit=0 on c85a4f17. Run it yourself to confirm.",
        "Moving the work off the laptop to refs/wip, commit c85a4f17.",
    ):
        assert handback.judge_ending(text, did_work=True)["block"], text


def test_a_blocker_on_a_named_system_still_passes():
    # the wall is a machine, not the founder: evidenced, and nobody is asked to act
    assert not handback.judge_ending(BLOCKER, did_work=True)["block"]
    assert not handback.judge_ending(
        "lane-tests waits on the merge queue: PR #8884, exit 0.", did_work=True
    )["block"]


def test_blind_input_allows():
    assert not handback.judge_ending("", did_work=True)["block"]
    assert not handback.judge_ending(None, did_work=True)["block"]
