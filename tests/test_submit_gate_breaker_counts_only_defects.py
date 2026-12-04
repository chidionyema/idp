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


# --- a fingerprint is the failure's, not the text "log unavailable" (idp#9221/#9260) --------------
# 2026-12-04: tell-the-owner read `gh run view --log-failed` on its own, unfinished run; every
# failure printed "log unavailable" and stamped fp=29b80ccd18c9503e, so two unrelated failures by
# any agent were "identical" and the breaker reassigned claims (#9260 from handover; #9221 locked).


def _fake_gh(jobs: list[dict], logs: dict[int, str]):
    def gh(path: str) -> str:
        if path.endswith("/jobs?per_page=100"):
            return json.dumps({"jobs": jobs})
        job_id = int(path.rsplit("/", 2)[-2])
        return logs.get(job_id, "")

    return gh


def _evidence(jobs, logs, run="111"):
    import sys

    sys.path.insert(0, str(ROOT))
    from greenlane.submit_gate_upgrade import failed_run_evidence

    return failed_run_evidence("o/r", run, gh=_fake_gh(jobs, logs))


def _job(jid: int, name: str, step: str) -> dict:
    return {
        "id": jid,
        "name": name,
        "conclusion": "failure",
        "steps": [{"name": step, "conclusion": "failure"}],
    }


def test_two_different_failures_get_two_different_fingerprints():
    fmt = _evidence(
        [_job(1, "gate / fast-gate", "fast-gate")],
        {1: "2026-12-04T17:30:00Z FAIL  ruff-fmt  the Python this push touches\n"},
    )
    claim = _evidence(
        [_job(2, "identity", "claim-gate")],
        {2: "2026-12-04T16:35:00Z FAIL  claim-gate  accept refused\n"},
    )
    assert fmt["fingerprint"] and claim["fingerprint"]
    assert fmt["fingerprint"] != claim["fingerprint"]
    assert fmt["fingerprint"] != "29b80ccd18c9503e"


def test_the_same_failure_on_another_run_is_identical():
    log = "{ts} FAIL  ruff-fmt  see https://github.com/o/r/actions/runs/{run}/job/9\n"
    a = _evidence(
        [_job(1, "gate / fast-gate", "fast-gate")],
        {1: log.format(ts="2026-12-04T17:30:00Z", run="111")},
    )
    b = _evidence(
        [_job(7, "gate / fast-gate", "fast-gate")],
        {7: log.format(ts="2026-12-04T18:02:11Z", run="222")},
        run="222",
    )
    assert a["fingerprint"] == b["fingerprint"]


def test_a_failure_nothing_could_read_is_never_a_strike():
    ev = _evidence([], {})
    assert ev["fingerprint"] == ""
    assert "submit-gate-unclassified owner=" in GATE
    unclassified = "<!-- submit-gate-unclassified owner=estate-forge -->"
    assert strikes([unclassified, unclassified, unclassified]) == 0


def test_the_door_no_longer_reads_its_own_unfinished_run_log():
    assert "--log-failed" not in GATE
    assert "failed_run_evidence" in GATE


def test_the_breakers_own_refusal_is_never_stamped_as_a_strike():
    assert '[ "$failed_job" = "breaker" ]' in GATE
    held = "<!-- submit-gate-breaker-held owner=estate-forge -->"
    assert strikes([stamp("aaaa"), held, held, held]) == 1
