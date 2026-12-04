"""A noise event never takes the Greenlane slot (2026-11-20).

GitHub keeps one PENDING run per concurrency group; a newer pending run replaces it. Every
check_run and workflow_run in the repository starts greenlane.yml and only then reaches the job
`if:` that skips it, so the firehose displaced the pending re-arm and lane-push ticks: 14 lanes sat
pending with no batch after b6176 (08:18), and 02:12-07:26 overnight. This evaluates the real
`concurrency.group` and the real job `if:` from the workflow, with a small interpreter for the
GitHub expression subset they use, and proves: every event the job would skip gets its own
run-scoped group, and every event the job runs keeps the shared group it had.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

WF = Path(__file__).resolve().parents[1] / ".github" / "workflows" / "greenlane.yml"
TOKEN = re.compile(
    r"\s*(?:(?P<str>'[^']*')|(?P<op>&&|\|\||==|!=|!|\(|\)|,)|(?P<id>[A-Za-z_][\w.\-]*))"
)


def _tokens(src: str) -> list[tuple[str, str]]:
    out, i = [], 0
    src = src.strip()
    while i < len(src):
        m = TOKEN.match(src, i)
        if not m or m.end() == i:
            raise ValueError(f"cannot read expression at {src[i : i + 30]!r}")
        kind = m.lastgroup
        out.append((kind, m.group(kind)))
        i = m.end()
        while i < len(src) and src[i].isspace():
            i += 1
    return out


class Expr:
    """GitHub expressions: ||, &&, !, ==, !=, (), 'str', dotted names, startsWith, format."""

    def __init__(self, src: str, ctx: dict):
        self.t, self.i, self.ctx = _tokens(src), 0, ctx

    def peek(self):
        return self.t[self.i] if self.i < len(self.t) else (None, None)

    def take(self, value=None):
        tok = self.peek()
        if value is not None and tok[1] != value:
            raise ValueError(f"expected {value!r}, got {tok!r}")
        self.i += 1
        return tok

    def value(self):
        v = self.or_()
        if self.i != len(self.t):
            raise ValueError(f"trailing tokens {self.t[self.i :]!r}")
        return v

    def or_(self):
        v = self.and_()
        while self.peek()[1] == "||":
            self.take()
            r = self.and_()
            v = v if v else r
        return v

    def and_(self):
        v = self.cmp()
        while self.peek()[1] == "&&":
            self.take()
            r = self.cmp()
            v = r if v else v
        return v

    def cmp(self):
        v = self.unary()
        while self.peek()[1] in ("==", "!="):
            op = self.take()[1]
            r = self.unary()
            v = (v == r) if op == "==" else (v != r)
        return v

    def unary(self):
        if self.peek()[1] == "!":
            self.take()
            return not self.unary()
        return self.atom()

    def atom(self):
        kind, val = self.take()
        if val == "(":
            v = self.or_()
            self.take(")")
            return v
        if kind == "str":
            return val[1:-1]
        if val in ("startsWith", "format"):
            self.take("(")
            args = [self.or_()]
            while self.peek()[1] == ",":
                self.take()
                args.append(self.or_())
            self.take(")")
            if val == "startsWith":
                return str(args[0] or "").lower().startswith(str(args[1]).lower())
            return re.sub(
                r"\{(\d+)\}", lambda m: str(args[int(m.group(1)) + 1]), args[0]
            )
        cur = self.ctx
        for part in val.split("."):
            cur = cur.get(part) if isinstance(cur, dict) else None
        return cur


def _unwrap(s: str) -> str:
    s = s.strip()
    return s[3:-2] if s.startswith("${{") else s


def _wf():
    return yaml.safe_load(WF.read_text())


def _group(ctx):
    return Expr(_unwrap(_wf()["concurrency"]["group"]), ctx).value()


def _runs(ctx):
    return bool(Expr(_unwrap(_wf()["jobs"]["greenlane"]["if"]), ctx).value())


def _ev(name, **payload):
    return {"github": {"event_name": name, "run_id": 4242, "event": payload}}


EVENTS = {
    "lane push": _ev(
        "workflow_run", workflow_run={"event": "push", "head_branch": "lane/x"}
    ),
    "queue push": _ev(
        "workflow_run", workflow_run={"event": "push", "head_branch": "queue/b1"}
    ),
    "image updates": _ev(
        "workflow_run",
        workflow_run={"event": "push", "head_branch": "flux/image-updates"},
    ),
    "main push": _ev(
        "workflow_run", workflow_run={"event": "push", "head_branch": "main"}
    ),
    "submit push": _ev(
        "workflow_run", workflow_run={"event": "push", "head_branch": "submit/x"}
    ),
    "a PR run": _ev(
        "workflow_run", workflow_run={"event": "pull_request", "head_branch": "lane/x"}
    ),
    "queue verdict": _ev(
        "check_run", check_run={"check_suite": {"head_branch": "queue/b9"}}
    ),
    "other check": _ev("check_run", check_run={"check_suite": {"head_branch": "main"}}),
    "lane incident": _ev(
        "issues", issue={"title": "[lane] llm-router: a lane is down"}
    ),
    "other issue": _ev("issues", issue={"title": "some issue"}),
    "re-arm dispatch": _ev("workflow_dispatch"),
    "hand-raised PR": _ev("pull_request_target"),
}


# #9012 retired Greenlane v1. The property these tests held -- a noise event never takes the
# Greenlane slot -- now holds absolutely: the only trigger left is a human dispatch, so no
# repository event (check_run, workflow_run, issues, pushes, PRs) can start the workflow at all.
# The interpreter above stays for the day a triggered Greenlane returns.
def _on() -> dict:
    wf = yaml.safe_load(WF.read_text())
    return wf.get("on", wf.get(True))


def test_an_event_the_job_skips_never_shares_a_slot():
    triggers = set(_on())
    for name, ctx in EVENTS.items():
        if ctx["github"]["event_name"] != "workflow_dispatch":
            assert ctx["github"]["event_name"] not in triggers, name


def test_an_event_the_job_runs_keeps_the_group_it_had():
    assert set(_on()) == {"workflow_dispatch"}
    # and the one job left only tells the dispatcher Greenlane is retired: it holds no slot.
    assert set(_wf()["jobs"]) == {"retired-notice"}


def test_the_measured_noise_is_noise():
    for name in ("main push", "submit push", "a PR run", "other check", "other issue"):
        assert name in EVENTS, name
        assert EVENTS[name]["github"]["event_name"] not in set(_on()), name
