"""ci-success is the one check main requires for ci.yml, so it must judge every job in ci.yml.

Measured 2026-10-14: offline-gate was absent from ci-success's `needs`. On the Greenlane candidate
a5ef26fae (PR #6191) offline-gate was `failure`, ci-success `success`, and main fast-forwarded red.
A job added to ci.yml and not to `needs` is a gate nothing enforces; this test refuses it.
"""

from pathlib import Path

import yaml

CI = Path(__file__).resolve().parents[1] / ".github" / "workflows" / "ci.yml"

# Jobs that run only after a commit has landed on main. They cannot block a landing that has
# already happened, so judging them in ci-success would only make main's own run red.
AFTER_LANDING = {"estate-graph-sync"}


def jobs():
    return yaml.safe_load(CI.read_text())["jobs"]


def test_ci_success_needs_every_job_in_the_workflow():
    all_jobs = jobs()
    needs = set(all_jobs["ci-success"]["needs"])
    missing = sorted(set(all_jobs) - needs - AFTER_LANDING - {"ci-success"})
    assert not missing, f"ci-success does not judge {missing}: add them to its needs"


def test_after_landing_jobs_only_run_after_landing():
    all_jobs = jobs()
    for name in AFTER_LANDING:
        cond = str(all_jobs[name].get("if", ""))
        assert "refs/heads/main" in cond and "push" in cond, (
            f"{name} runs before landing: {cond!r}"
        )


def test_the_loop_judges_needs_not_a_second_list():
    steps = jobs()["ci-success"]["steps"]
    script = "\n".join(str(s.get("run", "")) for s in steps)
    assert "keys[]" in script, (
        "ci-success must iterate the keys of needs, not a hand-written list"
    )


def test_portal_uses_same_ci_gate_without_duplicate_push_workflow():
    all_jobs = jobs()
    for name in ("portal-build", "portal-phone"):
        assert set(all_jobs[name]["needs"]) == {"fast-gate", "verifier", "security-scan"}
    assert set(all_jobs["portal-app"]["needs"]) == {"portal-build", "portal-phone"}
    assert {"portal-build", "portal-phone", "portal-app"} <= set(all_jobs["ci-success"]["needs"])
    assert not CI.with_name("portal-app.yml").exists()
    runner = "\n".join(s.get("run", "") for s in all_jobs["portal-app"]["steps"])
    assert 'case "$build" in success)' in runner
    verdict = "\n".join(s.get("run", "") for s in all_jobs["ci-success"]["steps"])
    assert 'portal-phone' in verdict and 'portal-app' in verdict and 'portal-build' in verdict


def test_primary_ci_owns_overlapping_guard_checks():
    all_jobs = jobs()
    for name in ("guarded-paths", "no-harness-folders", "ruff-required"):
        assert name in all_jobs["ci-success"]["needs"]
    for name in ("guarded-paths", "ruff-required"):
        doc = yaml.safe_load(CI.with_name(name + ".yml").read_text())
        assert set(doc.get(True, doc.get("on"))) == {"workflow_dispatch"}
    doc = yaml.safe_load(CI.with_name("no-harness-folders.yml").read_text())
    trigger = doc.get(True, doc.get("on"))
    assert set(trigger) == {"push", "workflow_dispatch"}
    assert set(trigger["push"]["branches-ignore"]) == {"main", "queue/**"}
    assert "bin/idp-ci-guarded-paths" in CI.read_text()


def test_every_concrete_ci_job_has_a_finite_runtime_budget():
    for name, job in jobs().items():
        if "runs-on" in job:
            assert 0 < job.get("timeout-minutes", 0) <= 30, name
    root = next(s for s in jobs()["bdd-suites"]["steps"] if s.get("name", "").startswith("pytest tests"))
    assert root["timeout-minutes"] <= 22
    assert root["env"]["TESTS_FOR_WORKERS"] == "auto"
    assert "bin/idp-ci-base" in root["run"]


def test_explicit_ci_parallelism_is_not_silently_discarded():
    script = (CI.parents[2] / "bin/idp-tests-for").read_text()
    assert 'workers=(-n "$requested")' in script
    assert "explicitly requested parallelism unavailable" in script
    assert 'required cheap-suite inventory missing' in script


def test_expensive_jobs_wait_for_security_without_breaking_pull_requests():
    all_jobs = jobs()
    expected = (
        "${{ !cancelled() && needs.fast-gate.result == 'success' && "
        "needs.verifier.result == 'success' && (needs.security-scan.result == 'success' || "
        "(github.event_name == 'pull_request' && needs.security-scan.result == 'skipped')) }}"
    )
    for name in ("offline-gate", "bdd-suites", "messaging-demo", "migrate-domain",
                 "portal-build", "portal-phone"):
        assert set(all_jobs[name]["needs"]) == {"fast-gate", "verifier", "security-scan"}, name
        assert all_jobs[name]["if"] == expected, name
    # Security is independent and cannot depend on any of the heavy jobs.
    assert not all_jobs["security-scan"].get("needs")
    assert all_jobs["security-scan"]["if"] == "github.event_name != 'pull_request'"
    summary = all_jobs["ci-success"]["steps"][0]
    assert summary["env"]["CI_EVENT_NAME"] == "${{ github.event_name }}"
    assert '"$job" == security-scan && "$CI_EVENT_NAME" != pull_request && "$result" != success' in summary["run"]
    assert "security-scan" in all_jobs["ci-success"]["needs"]
