"""A Job is proved by completing, and a CronJob by running once (idp#9149).

bin/idp-shadow-verify refused every CronJob ('observation is silent about probes': a CronJob has
no selector, so no pods were ever found), while bin/idp-shadow graded every CronJob converged by
fiat ({"succeeded": True}). Both are wrong in the same direction a proof cannot afford.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load(name: str):
    loader = importlib.machinery.SourceFileLoader(
        name.replace("-", "_"), str(ROOT / "bin" / name)
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _grade(obs):
    v = _load("idp-shadow-verify")
    fn = next(getattr(v, n) for n in ("grade", "verdict", "judge") if hasattr(v, n))
    return fn(obs)


def _job(kind, ok, probes=None):
    return {
        "kind": kind,
        "metadata": {"name": "store-db-backup", "namespace": "prospector"},
        "ready": ok,
        "succeeded": ok,
        "probes": probes,
        "tests": [],
    }


def test_a_completed_cronjob_run_passes_without_readiness_probes():
    ok, reasons = _grade(_job("CronJob", True))
    assert ok, reasons


def test_a_cronjob_whose_run_did_not_complete_fails():
    ok, reasons = _grade(_job("CronJob", False))
    assert not ok and any("did not complete" in r for r in reasons)


def test_a_long_running_workload_still_needs_its_probes():
    obs = {
        "kind": "Deployment",
        "metadata": {"name": "web", "namespace": "x"},
        "ready": True,
        "requiredReplicas": 1,
        "availableReplicas": 1,
        "readyReplicas": 1,
        "probes": None,
        "tests": [],
    }
    ok, reasons = _grade(obs)
    assert not ok and any("silent about probes" in r for r in reasons)


def test_the_observer_never_grades_a_cronjob_converged_by_fiat():
    code = [
        ln
        for ln in (ROOT / "bin/idp-shadow").read_text().splitlines()
        if not ln.lstrip().startswith("#")
    ]
    src = "\n".join(code)
    assert '{"succeeded": True, "ready": True}' not in src
    assert '"--from=cronjob/' in src or "--from=cronjob/" in src
