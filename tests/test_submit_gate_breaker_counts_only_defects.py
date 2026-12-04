"""The 2-strike breaker counts identical recorded defects only (idp#9221).

Its own refusal comment, and a failure caused by main moving under the head, are not strikes: on
2026-12-04 claim #9221 reached 3 stamps in 80 minutes from two merge conflicts and the breaker's
own refusal, and the lane was refused with no defect in it.
"""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATE = (ROOT / ".github/workflows/submit-gate.yml").read_text(encoding="utf-8")


def breaker_filter(agent: str) -> str:
    m = re.search(r'--jq "(\[\.\[\] \| select\(\.body \| test\(.*?)" 2>/dev/null', GATE)
    assert m, "the breaker's strike filter is not where this test expects it"
    return m.group(1).replace('\\"', '"').replace("${agent}", agent)


def strikes(comments: list[str], agent: str = "estate-forge") -> int:
    out = subprocess.run(
        ["jq", "-c", breaker_filter(agent)],
        input=json.dumps([{"body": b} for b in comments]),
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return int(out.strip())


def stamp(fp: str, owner: str = "estate-forge") -> str:
    return f"<!-- submit-gate head=abc -->\nfailed\n<!-- submit-gate-breaker fp={fp} owner={owner} -->"


def test_two_identical_failures_are_two_strikes():
    assert strikes([stamp("aaaa"), stamp("aaaa")]) == 2


def test_different_failures_are_not_identical():
    assert strikes([stamp("aaaa"), stamp("bbbb"), stamp("cccc")]) == 1


def test_the_refusal_comment_is_not_a_strike():
    refusal = "<!-- submit-gate-breaker-reassign head=abc -->\n**2-strike circuit breaker tripped**"
    assert strikes([stamp("aaaa"), stamp("aaaa"), refusal, refusal]) == 2


def test_another_owner_is_not_counted():
    assert strikes([stamp("aaaa", "someone-else"), stamp("aaaa", "someone-else")]) == 0


def test_a_moved_main_is_stamped_as_base_moved_not_as_a_strike():
    assert "submit-gate-base-moved fp=" in GATE
    base_moved = "<!-- submit-gate-base-moved fp=aaaa owner=estate-forge -->"
    assert strikes([base_moved, base_moved, base_moved]) == 0
    assert re.search(
        r"CONFLICT\|merge conflict\|behind main\|not up to date\|expectedHeadOid", GATE
    )
