"""Ask helm again when the chart host hangs up, and only then.

2026-09-07, run 34122274707: bin/idp-ci's kyverno rung reported

    FAIL  render   platform/observability-collector: the render did not complete
    FAIL  render   platform/temporal: the render did not complete

and the cause under both was `read: connection reset by peer` fetching index.yaml from
charts.signoz.io and go.temporal.io -- two GitHub Pages hosts on the same address, in the same
second, for two platform directories nobody had touched. Main went red on that, and rule-guard
then correctly refused every merge onto a red main, so one remote hiccup stopped three
unrelated pull requests.

A render that fails because the far end hung up is not a verdict about this repository. It is
retried, three attempts with a widening pause. A chart that is genuinely wrong -- a version
that does not exist, values the chart rejects -- fails all three the same way and costs three
extra seconds, so nothing that should be red is turned green here.

This lives in its own module rather than inside bin/idp-kyverno-render's heredoc because the
script it came from spends minutes downloading policies and running the Kyverno CLI before it
reaches the first helm call, and a retry graded through all of that is a test nobody will run.
"""

import re
import subprocess
import time

ATTEMPTS = 3

# 2026-12-01 (idp#8940): the render shard failed on 4 of the 7 merge-queue batches b6591-b6598, and
# again on b6631, each time on a different set of charts, with "failed to fetch
# https://github.com/<org>/<repo>/releases/download/<chart>.tgz : 618 jwt:expired". Those charts are
# GitHub release assets: the download is a redirect to a signed URL that the far end refused at
# random. `transient` names exactly such a refusal of the DOWNLOAD, so a caller that passes it as
# `retry_if` asks again only then, and a chart that is missing (404) or wrong fails on the first
# answer instead of costing two more attempts.
_TRANSIENT_STATUS = re.compile(r"failed to fetch \S+ : (408|429|5\d\d|618)\b")
_TRANSIENT_WORDS = (
    "jwt:expired",
    "connection reset by peer",
    "i/o timeout",
    "TLS handshake timeout",
    "context deadline exceeded",
    "unexpected EOF",
)


def transient(stderr):
    """True when helm failed to download the chart, not when the chart itself is wrong."""
    text = stderr or ""
    return bool(_TRANSIENT_STATUS.search(text)) or any(
        w in text for w in _TRANSIENT_WORDS
    )


def template(
    cmd, env, attempts=ATTEMPTS, sleep=time.sleep, run=subprocess.run, retry_if=None
):
    """Run `cmd`, retrying a failure up to `attempts` times.

    Returns (CompletedProcess, [one-line reason per failed attempt]). The reasons are returned
    rather than swallowed so the caller can say "three attempts, all failed" instead of hiding
    a flaky host behind a single message (LAW 28).

    `retry_if(stderr) -> bool`, when given, decides whether a failure is asked again;
    a failure it rejects is returned at once. Without it every failure is retried.
    """
    tried = []
    for i in range(attempts):
        r = run(cmd, text=True, capture_output=True, env=env)
        if r.returncode == 0:
            return r, tried
        err = (r.stderr or "").strip()
        tried.append(err.splitlines()[-1] if err else f"exit {r.returncode}")
        if retry_if is not None and not retry_if(r.stderr or r.stdout or ""):
            return r, tried
        if i < attempts - 1:
            sleep(1.5 * (i + 1))
    return r, tried
