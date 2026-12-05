"""idp#9197: every failure is classed, a repeat is a breach, and an incident whose subject is gone drains.

Measured 2026-12-02..04 on chidionyema/idp: 1,710 failed runs, 1,741 failed jobs, 45 classes failing
more than once. The incident ledger held 50 open incidents against a cap of 50; none was ever
dispatched or verified, and 21 were one-shot dependabot or Legion runs that could never go green.
Each test below fails on the loop before this change.
"""

from __future__ import annotations

import importlib.util
import json
import re
from datetime import timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "incident_loop_classed", ROOT / "platform/estate/libexec/incident-loop.py"
)
assert SPEC and SPEC.loader
loop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(loop)

REPO = "chidionyema/idp"

# One real failing line per class, copied from the job logs of 2026-12-02..04 (timestamp kept).
REAL_LINES = {
    "greenlane-poisoned-batch-tip": "2026-12-02T09:01:02.1Z RuntimeError: gh api repos/chidionyema/idp/commits/c49e65425618d4c9fe53eb1748916c3328939bfa/check-runs?per_page=100&filter=latest&page=1: rc=1 gh: No commit found for SHA: c49e65425618d4c9fe53eb1748916c3328939bfa (HTTP 422)",
    "registry-witness-stale": "2026-12-04T05:03:32.2Z FAIL  registry the committed capability witness is not the generator's output; fix: bin/capability-index emit --write  (3s)",
    "bdd-proof-not-published": "2026-12-03T10:00:00.0Z FAIL  bddproof pull request #9092 carries no BDD-PROOF ... END-BDD-PROOF block",
    "control-primitive-seal-unreachable": "2026-12-03T10:00:00.0Z FATAL: Protected control primitive (.github/workflows/) modified without Founder Passkey seal.",
    "lane-lapses-in-the-queue": "2026-12-03T10:00:00.0Z FAIL  claim-gate  chidionyema/idp#9129 heartbeat is 52m old (lapse is 45m): re-stamp CLAIM agent=x paths=... heartbeat=<UTC now> to keep working",
    "claim-line-missing": "2026-12-03T10:00:00.0Z FAIL  claim-gate  no `Claim: <owner>/<repo>#<n>` line: declare the work on an issue first.",
    "portal-phone-login-redirect": "2026-12-03T10:00:00.0Z     [iphone] › packages/app/e2e-tests/mobile-shell.test.ts:57:9 › mobile shell › a phone is served /fleet, not a login redirect ",
    "image-critical-cve": "2026-12-03T10:00:00.0Z ##[error]cross-spawn 7.0.3, fixed in 7.0.5, 6.0.6 (Node.js)",
    "clocks-page-stale": "2026-12-03T10:00:00.0Z E       AssertionError: docs/scheduling/CLOCKS.md is stale: run bin/estate-clocks",
    "empty-cli-stdout-misread-as-blind": "2026-12-03T10:00:00.0Z HTTP 502: 502 Bad Gateway (https://api.github.com/graphql)",
}


def _sigs():
    return loop.load_signatures(ROOT / "catalog/failure-signatures.json")


def test_the_signature_catalog_is_well_formed():
    data = json.loads((ROOT / "catalog/failure-signatures.json").read_text())
    names = [s["class"] for s in data["signatures"]]
    assert len(names) == len(set(names)), "one signature per class"
    for s in data["signatures"]:
        re.compile(s["pattern"])
        assert s["root_cause"].strip(), s["class"]


@pytest.mark.parametrize("cls", sorted(REAL_LINES))
def test_a_real_failure_line_is_named_by_its_class(cls):
    text = (
        "\x1b[36;1msome echo\x1b[0m\n"
        + REAL_LINES[cls]
        + "\n##[error]Process completed with exit code 1."
    )
    got, line = loop.classify_text(text, _sigs())
    assert got == cls
    assert line and not line.startswith("2026-"), (
        "the proof line is the log line, stamp stripped"
    )


def test_dynamic_workflow_names_are_one_family():
    assert (
        loop.normalize_workflow(
            "npm_and_yarn in /backstage for adm-zip - Update #1730042392"
        )
        == "npm_and_yarn in /backstage for adm-zip - Update #N"
    )
    assert (
        loop.normalize_workflow("agent (auto): LEGION #8936")
        == "agent (auto): LEGION #N"
    )
    assert loop.normalize_workflow("ci") == "ci"


def _incident(run_id: int, workflow: str, branch: str) -> dict:
    severity, blast = ("critical", "main") if branch == "main" else ("major", "lane")
    return {
        "id": loop.fingerprint("ci", REPO, f"{workflow}@{branch}"),
        "source": "ci",
        "repo": REPO,
        "severity": severity,
        "blast": blast,
        "title": f"{workflow} failed on {branch}",
        "url": f"https://example.invalid/{run_id}",
        "detail": {"run_id": run_id, "workflow": workflow, "branch": branch},
    }


def _fake_actions(logs: dict[int, list[tuple[str, str]]]):
    """run id -> [(job name, job log)]; job ids are run_id*10+index."""

    def gh(args, timeout=45):
        url = args[1]
        m = re.search(r"actions/runs/(\d+)/jobs", url)
        if m:
            jobs = logs[int(m.group(1))]
            return (
                0,
                json.dumps(
                    [
                        {
                            "id": int(m.group(1)) * 10 + i,
                            "name": name,
                            "step": "s",
                            "conclusion": "failure",
                        }
                        for i, (name, _log) in enumerate(jobs)
                    ]
                ),
                "",
            )
        m = re.search(r"actions/jobs/(\d+)/logs", url)
        if m:
            jid = int(m.group(1))
            return 0, logs[jid // 10][jid % 10][1], ""
        raise AssertionError(url)

    return gh


def test_one_class_on_two_branches_is_one_recurrent_incident(monkeypatch):
    witness = REAL_LINES["registry-witness-stale"]
    monkeypatch.setattr(
        loop,
        "run_gh",
        _fake_actions(
            {
                1: [("ci-success", "FAIL"), ("gate / fast-gate", witness)],
                2: [("gate / fast-gate", witness)],
            }
        ),
    )
    out = loop.classify_incidents(
        REPO,
        {"sense": {}},
        [_incident(1, "ci", "main"), _incident(2, "portal-app", "lane/x")],
        _sigs(),
    )
    assert len(out) == 1
    inc = out[0]
    assert inc["id"] == loop.fingerprint("ci", REPO, "class:registry-witness-stale")
    assert inc["detail"]["issue_class"] == "registry-witness-stale"
    assert inc["detail"]["occurrences"] == 2 and inc["detail"]["recurrent"] is True
    assert inc["severity"] == "critical", "the worst branch decides the severity"
    assert "RECURRENT" in inc["title"]


def test_a_failure_no_signature_names_is_an_unclassified_incident(monkeypatch):
    monkeypatch.setattr(
        loop,
        "run_gh",
        _fake_actions(
            {7: [("deploy", "FAIL  thing  the widget is sideways\n##[error]exit 1")]}
        ),
    )
    out = loop.classify_incidents(
        REPO, {"sense": {}}, [_incident(7, "deploy", "lane/y")], _sigs()
    )
    assert len(out) == 1
    inc = out[0]
    assert inc["title"].startswith("UNCLASSIFIED ")
    assert "catalog/failure-signatures.json" in inc["title"]
    assert inc["severity"] == "major", "an unclassified failure is never minor"
    assert "the widget is sideways" in inc["detail"]["log_tail"]


def test_a_class_settles_only_after_it_stops_appearing(monkeypatch):
    now = loop.wall_now()
    stamp = lambda h: (now - timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    row = lambda h, detail: {"detail": json.dumps(detail), "last_seen": stamp(h)}  # noqa: E731
    ok, why = loop.ci_resolved(REPO, row(7, {"issue_class": "clocks-page-stale"}))
    assert ok and "clocks-page-stale" in why
    assert loop.ci_resolved(REPO, row(1, {"issue_class": "clocks-page-stale"})) == (
        False,
        "",
    )
    assert loop.ci_resolved(REPO, row(99, {"unclassified": True})) == (False, "")


def test_incidents_whose_subject_is_gone_drain_and_live_ones_stay(
    monkeypatch, tmp_path
):
    conn = loop.open_ledger(tmp_path / "incidents.db")
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    rows = {
        "dyn": _incident(
            11, "npm_and_yarn in /backstage for adm-zip - Update #1730042392", "main"
        ),
        "gone": _incident(12, "ci", "lane/deleted"),
        "retired": _incident(13, "greenlane", "main"),
        "live": _incident(14, "build-multiarch", "main"),
        "lane": _incident(15, "ci", "lane/alive"),
    }
    unclassified = _incident(16, "deploy", "lane/z")
    unclassified["id"] = "unclassified-1"
    unclassified["detail"].update(
        unclassified=True,
        log_tail="E       AssertionError: docs/scheduling/CLOCKS.md is stale",
    )
    for inc in [*rows.values(), unclassified]:
        loop.record_incident(conn, inc, policy)

    def gh(args, timeout=45):
        url = args[1]
        if url.endswith("actions/workflows?per_page=100"):
            return 0, "ci\nbuild-multiarch\n", ""
        if "/branches/" in url:
            return (
                (1, "", "gh: Not Found (HTTP 404)")
                if "deleted" in url
                else (0, "x", "")
            )
        raise AssertionError(url)

    monkeypatch.setattr(loop, "run_gh", gh)
    notes = loop.supersede_gone_subjects(conn, REPO)
    state = {
        r["id"]: r["state"] for r in conn.execute("SELECT id, state FROM incidents")
    }
    assert state[rows["dyn"]["id"]] == "superseded"
    assert state[rows["gone"]["id"]] == "superseded"
    assert state[rows["retired"]["id"]] == "superseded"
    assert state[rows["live"]["id"]] == "open"
    assert state[rows["lane"]["id"]] == "open"
    assert state["unclassified-1"] == "superseded"
    assert any("reclassified as clocks-page-stale" in n for n in notes)


def test_a_refused_dispatch_is_a_note_never_a_red_tick(monkeypatch, tmp_path):
    db = tmp_path / "incidents.db"
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    policy["sense"] = {**policy["sense"], "verify_per_tick": 0, "recover_per_tick": 0}
    original_open = loop.open_ledger
    monkeypatch.setattr(loop, "open_ledger", lambda: original_open(db))
    monkeypatch.setattr(loop, "sense_ci", lambda repo, p: [_incident(21, "ci", "main")])
    monkeypatch.setattr(loop, "classify_incidents", lambda repo, p, incs: incs)
    monkeypatch.setattr(loop, "supersede_gone_subjects", lambda conn, repo: [])
    monkeypatch.setattr(loop, "sense_identity", lambda repo, p: [])
    monkeypatch.setattr(loop, "sense_doors", lambda p: [])
    monkeypatch.setattr(loop.clock_guard, "commit", lambda: {"state": "ok"})
    monkeypatch.setattr(loop, "raise_ticket", lambda conn, p, row: 1)

    def refuse(conn, p, row):
        raise loop.LoopError("DISPATCH_DISABLED_REFUSED: test")

    monkeypatch.setattr(loop, "dispatch_incident", refuse)
    summary = loop.tick(policy, REPO)
    assert any(n.startswith("dispatch blocked for") for n in summary["notes"]), summary


def test_ticket_lookup_reuses_the_same_incident_not_another(monkeypatch):
    row = {"id": "c0cc54bdd003048e", "url": "https://example.invalid/run"}
    marker = f"- incident: `{row['id']}`"
    replies = iter(
        [
            [{"number": 9450, "body": marker}, {"number": 9449, "body": marker}],
            [{"number": 9000, "body": "- incident: `other`\n" + row["url"]}],
        ]
    )
    monkeypatch.setattr(
        loop, "run_gh", lambda *a, **kw: (0, json.dumps(next(replies)), "")
    )
    assert loop.find_existing_ticket(row) == 9449


@pytest.mark.parametrize(
    "response",
    [
        (1, "", "HTTP 502"),
        (0, "", ""),
        (0, "{}", ""),
        (0, "[{}]", ""),
        (0, json.dumps([{"number": n} for n in range(1, 101)]), ""),
    ],
)
def test_blind_ticket_lookup_never_authorises_creation(monkeypatch, response):
    monkeypatch.setattr(loop, "run_gh", lambda *a, **kw: response)
    with pytest.raises(loop.LoopError, match="ticket lookup BLIND"):
        loop.find_existing_ticket({"id": "test-id", "url": "https://example.invalid"})


def test_ticket_lookup_preserves_legacy_reuse_without_cross_incident_alias(monkeypatch):
    row = {"id": "test-id", "url": "https://example.invalid/run"}
    replies = iter(
        [
            [],
            [
                {"number": 1, "body": "- incident: `other`\n" + row["url"]},
                {"number": 2, "body": row["url"]},
            ],
        ]
    )
    monkeypatch.setattr(
        loop, "run_gh", lambda *a, **kw: (0, json.dumps(next(replies)), "")
    )
    assert loop.find_existing_ticket(row) == 2


def test_every_failed_job_is_classified_even_after_four(monkeypatch):
    known = REAL_LINES["registry-witness-stale"]
    other = REAL_LINES["claim-line-missing"]
    monkeypatch.setattr(
        loop,
        "run_gh",
        _fake_actions(
            {
                7: [
                    ("first", known),
                    ("second", known),
                    ("third", known),
                    ("fourth", known),
                    ("fifth", other),
                    ("unknown-a", "FAIL novel error"),
                    ("unknown-b", "FAIL different error"),
                ]
            }
        ),
    )
    out = loop.classify_incidents(
        REPO, {"sense": {}}, [_incident(7, "ci", "main")], _sigs()
    )
    assert len(out) == 4
    assert len({x["id"] for x in out}) == 4
    known_rows = {
        x["detail"]["issue_class"]: x for x in out if x["detail"]["issue_class"]
    }
    detail = known_rows["registry-witness-stale"]["detail"]
    assert len(detail["witnesses"]) == 4
    assert detail["occurrences"] == 1
    assert known_rows["claim-line-missing"]["detail"]["occurrences"] == 1
    assert sum(bool(x["detail"].get("unclassified")) for x in out) == 2


def test_older_failed_runs_of_same_workflow_survive_classification(monkeypatch):
    line = REAL_LINES["registry-witness-stale"]
    monkeypatch.setattr(
        loop, "run_gh", _fake_actions({7: [("job", line)], 8: [("job", line)]})
    )
    older = _incident(7, "ci", "main")
    newer = _incident(8, "ci", "main")
    newer["detail"]["prior_runs"] = [older]
    out = loop.classify_incidents(REPO, {"sense": {}}, [newer], _sigs())
    assert len(out) == 1
    detail = out[0]["detail"]
    assert detail["recurrent"]
    assert detail["occurrences"] == 2
    assert {w["run_id"] for w in detail["witnesses"]} == {7, 8}


def test_aggregate_only_is_not_startup_failure(monkeypatch):
    monkeypatch.setattr(loop, "run_gh", _fake_actions({8: [("ci-success", "FAIL")]}))
    verdict = loop.classify_run(REPO, 8, _sigs(), ("ci-success",))
    assert not verdict["classified"]
    assert "aggregate" in verdict["why"]


@pytest.mark.parametrize("response", [(1, "", "HTTP 502"), (0, "{}", ""), (0, "", "")])
def test_invalid_job_page_is_blind_not_startup_failure(monkeypatch, response):
    monkeypatch.setattr(loop, "run_gh", lambda *a, **kw: response)
    verdict = loop.classify_run(REPO, 9, _sigs())
    assert not verdict["classified"]
    assert "jobs:" in verdict["why"]


def test_classification_budget_preserves_individual_runs(monkeypatch):
    older = _incident(7, "ci", "main")
    newer = _incident(8, "ci", "main")
    newer["detail"]["prior_runs"] = [older]
    out = loop.classify_incidents(
        REPO, {"sense": {"classify_per_tick": 0}}, [newer], _sigs()
    )
    assert len(out) == 2
    assert len({x["id"] for x in out}) == 2
    assert all(x["detail"]["classify_note"] for x in out)


def test_guarded_direct_main_refusal_is_classified():
    line = (
        "FAIL    freeze  AGENTS.md, .github/workflows/ci.yml"
        " changed on main by no pull request"
    )
    assert loop.classify_text(line, _sigs())[0] == "authority-boundary-fails-open"


if __name__ == "__main__" and "--optimus" in __import__("sys").argv:
    # The reading: real failure lines the signature catalog cannot name. 0 is the target.
    sigs = _sigs()
    missed = sum(
        1 for line in REAL_LINES.values() if not loop.classify_text(line, sigs)[0]
    )
    print(f"optimus.incidents.failures_without_a_class={missed}")
