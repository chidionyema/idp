"""Falsifier: the turn that handed the founder a decision and a permission must be refused.

Measured 2026-11-30, session b4549020, transcript line 302: the closing turn said
"**Decision for you:** ..." and "Or allow git push and I'll run it". Every Stop hook passed it,
and handback.judge returned {"block": false, "found": []}. This test must fail on that main.
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "platform", "estate", "memory"))
import handback  # noqa: E402

LINE_302 = (
    "Audit done. My push to GitHub was blocked by the permission check.\n\n"
    "**Decision for you:** I wrote `preserve.sh` (additive, no force) that pushes every branch tip, "
    "stash and dirty tracked tree to `refs/wip/move-<stamp>/*` on origin. Run it yourself with "
    "`! bash preserve.sh`. Or allow git push and I'll run it and confirm what landed."
)

BAD = [
    LINE_302,
    "Decision for you: keep the old branch or drop it.",
    "Which one is your call.",
    "Approve the push and I'll finish the deploy.",
    "If you allow network access, the sync completes.",
    "Once you've granted the scope, the job runs.",
]

GOOD = [
    "Merged #9001; the router answered 200 on /health with commit_sha abc123 (exit 0).",
    "The decision record is docs/decisions/0048; the call graph shows two writers.",
    "I ran the falsifier and then I'll publish the result in the same turn.",
    "Allowed hosts are listed in the policy file.",
]


def test_line_302_is_refused():
    v = handback.judge(LINE_302)
    assert v["block"], v


def test_each_known_bad_is_refused():
    for text in BAD:
        assert handback.judge(text)["block"], text


def test_each_known_good_is_admitted():
    for text in GOOD:
        assert not handback.judge(text)["block"], (text, handback.judge(text))
