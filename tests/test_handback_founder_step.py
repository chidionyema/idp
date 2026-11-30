"""Falsifier: a turn that names a step for the founder, or reports instead of fixing, is refused.

Founder, 2026-11-30: "no reporting allowed in this estate ever ... a rule that must be enforced
deterministically". Each refused sentence is the shape of a real closing from that day that main's
judge let through; each admitted one is an honest account of work the rule must not catch. An
evidenced blocker (intent, exit status, the line it printed) excuses HANDBACK, never FOUNDER_STEP.
"""

import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "platform", "estate", "memory"))
import handback  # noqa: E402

EVIDENCE = "\n\n```\n$ estate-execute pr-state pr=8871\nexit 1\nblocked: dof-gate failed\n```\n"

FOUNDER_STEPS = [
    "Merging PR #8871 is still the one thing waiting on you.",
    "If you'd rather I make the edit, say \"do it\" and I'll open the PR for you to merge.",
    "It can't move until it gets your approval.",
    "This needs your merge as admin.",
    "Please merge #8871 when you can.",
    "I reported it on #8866.",
]

HONEST = [
    "Lane 2 carries critical-lanes.json with the trailer and is queued behind lane 1.",
    "The gate refused the commit, so I split it into two lanes the gate admits.",
    "The hook printed exit 1 and I fixed the NameError it named.",
    "Per the founder's decision of 2026-11-26, the laptop route is the fallback.",
    "Greenlane reported the verdict on the issue and the lane landed.",
]


@pytest.mark.parametrize("text", FOUNDER_STEPS)
def test_main_let_these_through_and_now_they_block(text):
    assert handback.found(handback.prose_only(text)) == []  # what main judged: nothing
    verdict = handback.judge(text)
    assert verdict["block"], verdict


@pytest.mark.parametrize("text", FOUNDER_STEPS)
def test_an_evidenced_blocker_never_excuses_a_founder_step(text):
    verdict = handback.judge(text + EVIDENCE)
    assert handback.evidenced_blocker(text + EVIDENCE)
    assert verdict["block"], verdict


@pytest.mark.parametrize("text", HONEST)
def test_an_honest_account_of_work_is_not_a_founder_step(text):
    assert handback.judge(text) == {"block": False, "reason": "", "found": []}


def test_quoting_a_refused_sentence_is_not_a_hand_back():
    assert not handback.judge('The judge now refuses "waiting on you" as a closing.')[
        "block"
    ]


def test_one_retry_never_a_loop():
    assert not handback.judge(FOUNDER_STEPS[0], stop_hook_active=True)["block"]


def founder_steps_admitted() -> int:
    """Of the founder-step closings above, how many the Stop hook's judge lets end a turn."""
    return sum(not handback.judge(t)["block"] for t in FOUNDER_STEPS)


if __name__ == "__main__" and sys.argv[1:] == ["--optimus"]:
    print(f"optimus.handback.founder_steps_admitted={founder_steps_admitted()}")
