"""The temporal render asks helm again when GitHub refuses the chart download (idp#8940 class).

2026-12-01, merge-queue batch b6632: sovereign/tests/bdd/test_cp0_temporal_in_cluster.py failed with
"failed to fetch https://github.com/temporalio/helm-charts/releases/download/temporal-1.6.0/
temporal-1.6.0.tgz : 618 jwt:expired" and the batch went red for a transport refusal, not a chart
fault. bin/idp-kyverno-render already retries through bin/lib/helm_retry.py; this test's own
`helm template` did not.
"""

import importlib.machinery
import importlib.util
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TEST = ROOT / "sovereign/tests/bdd/test_cp0_temporal_in_cluster.py"
JWT = "Error: failed to fetch https://github.com/x/y/releases/download/t-1.tgz : 618 jwt:expired"


def _helm_retry():
    path = str(ROOT / "bin/lib/helm_retry.py")
    spec = importlib.util.spec_from_loader(
        "helm_retry", importlib.machinery.SourceFileLoader("helm_retry", path)
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_the_temporal_render_goes_through_the_shared_retry():
    src = TEST.read_text()
    assert "helm_retry.template(" in src
    assert 'subprocess.run(\n        [\n            "helm"' not in src, (
        "the temporal render must not call helm once, directly"
    )


def test_one_refused_download_is_asked_again_and_then_passes():
    answers = [
        subprocess.CompletedProcess([], 1, "", JWT),
        subprocess.CompletedProcess([], 0, "rendered", ""),
    ]
    out, tried = _helm_retry().template(
        ["helm"], None, sleep=lambda s: None, run=lambda *a, **k: answers.pop(0)
    )
    assert out.returncode == 0 and tried == [JWT]


def test_a_refusal_that_never_clears_still_fails_closed():
    out, tried = _helm_retry().template(
        ["helm"],
        None,
        sleep=lambda s: None,
        run=lambda *a, **k: subprocess.CompletedProcess([], 1, "", JWT),
    )
    assert out.returncode == 1 and len(tried) == 3
