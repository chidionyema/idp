# tests-for: always
"""idp#7771: every decision, from every surface, lands in ONE log (bin/estate-decision).

Founder, 2026-11-30: "centralise design and decision logging and route all decisions to a single
point of reference." Each case runs the real tool against a fake GitHub issues API.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / "bin" / "estate-decision"


class _GitHub(BaseHTTPRequestHandler):
    issues: list = []
    comments: list = []

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):  # noqa: N802 -- http.server's own name
        if "/issues?" in self.path:
            rows = [i for i in self.issues if "decision" in i["labels"]]
            return self._send(200, rows)
        self._send(404, {})

    def do_POST(self):  # noqa: N802 -- http.server's own name
        b = self._body()
        if self.path.endswith("/issues"):
            n = len(self.issues) + 1
            issue = {
                "number": n,
                "title": b["title"],
                "body": b["body"],
                "labels": b["labels"],
                "state": "open",
                "html_url": f"https://github.com/o/r/issues/{n}",
            }
            self.issues.append(issue)
            return self._send(201, issue)
        if self.path.endswith("/comments"):
            self.comments.append(b["body"])
            return self._send(201, {})
        self._send(404, {})

    def do_PATCH(self):  # noqa: N802 -- http.server's own name
        b = self._body()
        n = int(self.path.rsplit("/", 1)[1])
        issue = self.issues[n - 1]
        issue.update({k: v for k, v in b.items() if k in ("body", "state")})
        self._send(200, issue)


@pytest.fixture()
def gh():
    _GitHub.issues, _GitHub.comments = [], []
    srv = HTTPServer(("127.0.0.1", 0), _GitHub)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_port}", _GitHub
    srv.shutdown()


def _run(api: str, *args: str) -> tuple[int, dict]:
    env = {**os.environ, "ESTATE_DECISION_API": api, "ESTATE_DECISION_TOKEN": "t"}
    r = subprocess.run(
        ["python3", str(TOOL), *args], env=env, capture_output=True, text=True
    )
    return r.returncode, json.loads(r.stdout or "{}")


ASK = (
    "ask",
    "--question",
    "Retire the three homeless doors?",
    "--options",
    "retire: close #8856 and land the withdrawal, seal: seal the recovery permit",
    "--by",
    "claude-opus-argus",
    "--surface",
    "chat",
    "--irreducibility",
    "irreversible",
    "--refs",
    "#8856",
)


def test_an_ask_is_one_open_issue_with_the_fixed_block(gh):
    api, srv = gh
    rc, out = _run(api, *ASK)
    assert rc == 0 and out["status"] == "asked", out
    issue = srv.issues[0]
    assert issue["labels"] == ["decision"] and issue["state"] == "open"
    assert issue["title"].startswith(f"DEC {out['id']}: Retire")
    assert (
        "decider: judgment" in issue["body"]
        and "irreducibility: irreversible" in issue["body"]
    )
    assert (
        "options: retire: close #8856 and land the withdrawal; seal: seal the recovery permit"
        in issue["body"]
    )


def test_the_answer_closes_it_with_the_choice_and_never_twice(gh):
    api, srv = gh
    _, asked = _run(api, *ASK)
    rc, out = _run(
        api, "answer", "--id", asked["id"], "--chosen", "seal", "--by", "founder"
    )
    assert rc == 0 and out["chosen"] == "seal", out
    assert (
        srv.issues[0]["state"] == "closed"
        and "status: decided" in srv.issues[0]["body"]
    )
    assert srv.comments[-1].startswith(f"DECIDED {asked['id']}: seal")
    rc, out = _run(api, "answer", "--id", asked["id"], "--chosen", "retire")
    assert rc == 1 and "already decided" in out["error"], (
        "a new decision supersedes; never an edit"
    )


def test_a_choice_that_is_not_an_option_is_refused(gh):
    api, _ = gh
    _, asked = _run(api, *ASK)
    rc, out = _run(api, "answer", "--id", asked["id"], "--chosen", "maybe")
    assert rc == 1 and "not one of the options" in out["error"]


def test_a_founder_answer_in_his_own_words_is_kept_verbatim(gh):
    api, srv = gh
    _, asked = _run(api, *ASK)
    rc, out = _run(
        api, "answer", "--id", asked["id"], "--comment", "what is the 2nd degree impact"
    )
    assert rc == 0 and out["chosen"] == "verbatim"
    assert "what is the 2nd degree impact" in srv.comments[-1]


def test_a_judgment_says_why_no_rule_or_model_can_decide_it(gh):
    api, _ = gh
    args = [a for a in ASK if a not in ("--irreducibility", "irreversible")]
    rc, out = _run(api, *args)
    assert rc == 1 and "judgment names why" in out["error"]


def test_a_decision_made_in_a_chat_is_recorded_decided(gh):
    api, srv = gh
    rc, out = _run(
        api,
        "record",
        "--question",
        "Fail-closed default for the router?",
        "--options",
        "closed: fail closed, open: fail open",
        "--chosen",
        "closed",
        "--by",
        "founder",
        "--surface",
        "chat",
        "--decider",
        "judgment",
        "--irreducibility",
        "value-tradeoff",
    )
    assert rc == 0 and out["status"] == "decided"
    assert srv.issues[0]["state"] == "closed"


def test_one_record_per_decision(gh):
    api, _ = gh
    _, asked = _run(api, *ASK)
    rc, out = _run(api, *ASK, "--id", asked["id"])
    assert rc == 1 and "already logged" in out["error"]


def test_the_index_is_the_single_point_of_reference(gh):
    api, _ = gh
    _run(api, *ASK)
    rc, out = _run(api, "index", "--json")
    assert rc == 0 and len(out["open"]) == 1 and out["log"].endswith("label%3Adecision")
    assert out["design_records"]["adrs"] > 0


def test_the_founder_door_mirrors_every_ask_and_answer_into_the_log():
    door = (ROOT / "bin" / "founder-decision").read_text()
    assert door.count('record["log"] = _log(') == 2
    assert '"bin" / "estate-decision"' in door


def test_tests_never_write_to_the_real_log():
    assert os.environ.get("ESTATE_DECISION_API", "").startswith("http://127.0.0.1")
