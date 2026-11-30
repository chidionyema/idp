"""The common-mode reactor sees ANY required check, not only dof-gate (#8856 RCA, P2).

2026-11-30 00:48-04:56: 19 red verdicts across 6 independent lanes, all `security-scan` on base
064bf0a04e, and the reactor answered "INSUFFICIENT" every time because it classified only
`-- dof-gate >`. Reasons below are copied from refs/greenlane/state.
"""

from greenlane.common_failure_reaction import classify, failing_checks

BASE = "064bf0a04e27f9d1c1e58f43333bd7883dd21016"
POLICY = "a" * 40


def red(lane, check, outcome="red"):
    return {
        "base": BASE,
        "outcome": outcome,
        "members": [lane],
        "reason": (
            "ci-success failure https://github.com/chidionyema/idp/actions/runs/46351693568/"
            f"job/141627592162 -- {check} > Run ./.github/actions/{check} https://g"
        ),
    }


def test_the_real_reason_names_security_scan_and_not_the_url():
    assert failing_checks(red("lane/a", "security-scan")["reason"]) == {"security-scan"}


def test_check_names_with_spaces_and_parentheses_are_read_whole():
    assert failing_checks("x -- bdd-suites (acceptance, 1/2) > step") == {
        "bdd-suites (acceptance, 1/2)"
    }
    assert failing_checks("x -- fast-gate / fast-gate > step") == {
        "fast-gate / fast-gate"
    }


def test_todays_security_scan_common_mode_is_classified():
    lanes = [
        "lane/8856-doors-stage",
        "lane/8856-doors-test-safe",
        "lane/dof-test-live-door-525",
    ]
    f = classify({"history": [red(n, "security-scan") for n in lanes * 2]}, POLICY)
    assert f.status == "COMMON_MODE"
    assert f.check == "security-scan"
    assert f.count == 6 and len(f.lanes) == 3


def test_one_lane_failing_repeatedly_is_not_common_mode():
    f = classify({"history": [red("lane/only", "security-scan")] * 5}, POLICY)
    assert f.status == "INSUFFICIENT"


def test_dof_gate_keeps_priority_and_its_original_fingerprint():
    import hashlib

    hist = [red("lane/a", "dof-gate"), red("lane/b", "dof-gate")]
    hist += [red(n, "security-scan") for n in ("lane/c", "lane/d", "lane/e")]
    f = classify({"history": hist}, POLICY)
    assert f.check == "dof-gate"
    assert (
        f.fingerprint
        == hashlib.sha256(f"greenlane\0{BASE}\0{POLICY}\0dof-gate".encode()).hexdigest()
    )


def test_a_landing_ends_the_epoch():
    hist = [red("lane/a", "security-scan"), red("lane/b", "security-scan")]
    hist.append(
        {"base": BASE, "outcome": "landed", "members": ["lane/x"], "reason": ""}
    )
    assert classify({"history": hist}, POLICY).status == "INSUFFICIENT"


def test_each_check_gets_its_own_fingerprint():
    a = classify(
        {"history": [red(n, "security-scan") for n in ("lane/a", "lane/b")]}, POLICY
    )
    b = classify(
        {"history": [red(n, "claim-gate") for n in ("lane/a", "lane/b")]}, POLICY
    )
    assert a.fingerprint and b.fingerprint and a.fingerprint != b.fingerprint
