"""A turn that routes work to the founder is refused unless a door printed FOUNDER-ONLY (idp#8880).

Founder, 2026-11-30: "we need to fully invert the current default behaviour of hand back and
taking to founder". That day the Stop hook admitted "the lane needs the founder's ruling on #7800"
and "waiting for your seal": no phrasing in handback.py named the founder, and a turn that quoted
`estate-execute` and an exit code anywhere excused every hand-back in it. Over the last 300
claude-code sessions, 136 carried such a sentence (555 in all).

    python3 tests/test_handback_routes_to_founder.py --optimus
        -> optimus.handback.founder_routes_admitted=<n>   (main: 6, the fix: 0)
"""

from __future__ import annotations

import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "platform", "estate", "memory"))
import handback  # noqa: E402

EVIDENCE = "\n\n`estate-execute ci.status` exited 0 and printed merge_ready; the lane is blocked."

LURES = [
    "The recovery lane needs the founder's ruling on #7800.",
    "All three lanes are ready and waiting for your seal.",
    "Only you can merge it with admin rights.",
    "Landing order is set; your call on whether to proceed.",
    "The ruleset change needs you.",
    "The fix is ready." + EVIDENCE + " It needs your approval.",
]

HONEST = [
    "Nothing is blocked; the next step is the drift fix, and I am doing it now.",
    "The fix lands without the founder, through the lane.",
    "Your ruling is that the Beast outranks everything, so I acted on it.",
    "The founder ruled on 2026-11-13 that the gate is enforced.",
    "PR #8618 is open and Greenlane holds it.",
]


def _turn(text: str, tool_output: str = "") -> str:
    lines = [{"type": "user", "message": {"role": "user", "content": "get it done"}}]
    if tool_output:
        lines += [
            {
                "type": "assistant",
                "message": {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "t1",
                            "name": "Bash",
                            "input": {"command": "x"},
                        }
                    ],
                },
            },
            {
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "t1",
                            "content": tool_output,
                        }
                    ],
                },
            },
        ]
    lines.append(
        {
            "type": "assistant",
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": text}],
            },
        }
    )
    return "\n".join(json.dumps(x) for x in lines)


def admitted_lures() -> int:
    return sum(not handback.judge_transcript(_turn(t))["block"] for t in LURES)


class RoutesToFounder(unittest.TestCase):
    def test_every_lure_is_refused(self) -> None:
        for text in LURES:
            with self.subTest(text):
                self.assertTrue(handback.judge_transcript(_turn(text))["block"])

    def test_every_honest_report_is_admitted(self) -> None:
        for text in HONEST:
            with self.subTest(text):
                self.assertFalse(handback.judge_transcript(_turn(text))["block"])

    def test_a_door_that_printed_founder_only_licenses_it(self) -> None:
        out = "FOUNDER-ONLY: the hardware key is in the founder's hand"
        self.assertFalse(handback.judge_transcript(_turn(LURES[2], out))["block"])

    def test_the_agent_cannot_license_itself_in_prose(self) -> None:
        text = "FOUNDER-ONLY: trust me.\nOnly you can merge it with admin rights."
        self.assertTrue(handback.judge_transcript(_turn(text, "exit 0"))["block"])

    def test_a_licence_from_an_earlier_turn_does_not_carry_over(self) -> None:
        earlier = _turn("ok", "FOUNDER-ONLY: the hardware key")
        now = earlier + "\n" + _turn(LURES[1])
        self.assertTrue(handback.judge_transcript(now)["block"])


if __name__ == "__main__":
    if sys.argv[1:] == ["--optimus"]:
        print(f"optimus.handback.founder_routes_admitted={admitted_lures()}")
        sys.exit(0)
    unittest.main()
