"""A chart download the far end refused is asked again; a chart that is wrong is not.

2026-12-01: the render shard of the bdd suite failed on 4 of the 7 merge-queue batches
b6591-b6598, each time on a different set of charts, with

    failed to fetch https://github.com/nats-io/k8s/releases/download/nats-2.14.6/nats-2.14.6.tgz : 618 jwt:expired

(jobs 142310277040, 142314024883, 142345611469, 142348528524). The charts were right; GitHub
refused the signed redirect of a release asset at random. Every lane in the queue was judged red
for it. The compiler now retries a TRANSPORT refusal a bounded number of times, and only that:
a missing chart (404) and a broken chart fail on the first answer, and a refusal that outlasts
the retries still fails closed.

These grade the compiler through a fake helm, so the suite pays nothing to run them.
"""

import importlib.machinery
import importlib.util
import json
import pathlib
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]

_spec = importlib.util.spec_from_loader(
    "idp_compile_helm_fetch",
    importlib.machinery.SourceFileLoader(
        "idp_compile_helm_fetch", str(ROOT / "bin" / "idp-compile-helm")
    ),
)
compiler = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(compiler)

NATS_URL = "https://nats-io.github.io/k8s/helm/charts/"
REFUSED = (
    "Error: failed to fetch https://github.com/nats-io/k8s/releases/download/"
    "nats-2.14.6/nats-2.14.6.tgz : 618 jwt:expired"
)
MISSING = (
    "Error: failed to fetch https://github.com/nats-io/k8s/releases/download/"
    "nats-9.9.9/nats-9.9.9.tgz : 404 Not Found"
)
RENDERED = "---\nkind: ConfigMap\nmetadata:\n  name: demo\n"

RELEASE = {
    "metadata": {"name": "nats", "namespace": "event-bus"},
    "spec": {
        "chart": {
            "spec": {
                "chart": "nats",
                "version": "2.14.6",
                "sourceRef": {"kind": "HelmRepository", "name": "nats"},
            }
        }
    },
}


def _compile(monkeypatch, tmp_path, answers):
    """Render RELEASE against a fake helm whose `helm template` answers come from `answers`."""
    templates = []

    def fake_run(args, **kw):
        args = list(args)
        if args[:3] == ["helm", "repo", "list"]:
            return subprocess.CompletedProcess(
                args, 0, stdout=json.dumps([]), stderr=""
            )
        if args[:2] == ["helm", "template"]:
            templates.append(args)
            rc, out, err = answers[min(len(templates), len(answers)) - 1]
            return subprocess.CompletedProcess(args, rc, stdout=out, stderr=err)
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    monkeypatch.setattr(compiler, "_run", fake_run)
    monkeypatch.setattr(compiler, "_sleep", lambda _s: None, raising=False)
    compiler._REPO_STATE.clear()
    compiler._CONFIGURED_REPOS = None
    compiler._REPO_INDEX_DIR = tmp_path / "repository"
    (tmp_path / "repository").mkdir(parents=True, exist_ok=True)
    record = compiler.compile_release(RELEASE, {"nats": NATS_URL})
    return record, templates


def test_a_refused_download_is_asked_again_and_renders(monkeypatch, tmp_path):
    """The exact refusal measured on b6598 is a transport answer: the render is retried."""
    record, templates = _compile(
        monkeypatch, tmp_path, [(1, "", REFUSED), (0, RENDERED, "")]
    )

    assert record["error"] is None, record["error"]
    assert len(templates) == 2, "the refused download was asked for again"
    assert record["objects"], "the retried render produced the objects"


def test_a_missing_chart_fails_on_the_first_answer(monkeypatch, tmp_path):
    """A 404 is a verdict about the chart, not the link: it is not retried."""
    record, templates = _compile(monkeypatch, tmp_path, [(1, "", MISSING)])

    assert len(templates) == 1, "a missing chart is not asked for again"
    assert "404" in record["error"]


def test_a_refusal_that_outlasts_the_retries_still_fails_closed(monkeypatch, tmp_path):
    """The retry is bounded and never turns a persistent refusal green."""
    record, templates = _compile(monkeypatch, tmp_path, [(1, "", REFUSED)])

    assert len(templates) == compiler.helm_retry.ATTEMPTS
    assert "jwt:expired" in record["error"]
    assert record["objects"] == []


def test_only_transport_answers_count_as_transient():
    """The classifier names a download refusal, and nothing about a chart's own content."""
    assert compiler.helm_retry.transient(REFUSED)
    assert compiler.helm_retry.transient(
        "Error: failed to fetch https://x/y.tgz : 503 Service Unavailable"
    )
    assert not compiler.helm_retry.transient(MISSING)
    assert not compiler.helm_retry.transient(
        "Error: template: nats/templates/x.yaml:3: function fromToml not defined"
    )
    assert not compiler.helm_retry.transient("")


def test_the_shared_retry_returns_at_once_on_a_failure_its_filter_rejects():
    """retry_if is the one switch: a rejected failure is one call and no wait, while the
    default (no filter) keeps asking, as bin/idp-kyverno-render relies on."""
    calls, waits = [], []

    def run(cmd, **kw):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr=MISSING)

    hr = compiler.helm_retry
    r, tried = hr.template(
        ["helm"], {}, sleep=waits.append, run=run, retry_if=hr.transient
    )
    assert (r.returncode, len(calls), waits, len(tried)) == (1, 1, [], 1)

    calls.clear()
    r, tried = hr.template(["helm"], {}, sleep=waits.append, run=run)
    assert (len(calls), waits) == (hr.ATTEMPTS, [1.5, 3.0])
