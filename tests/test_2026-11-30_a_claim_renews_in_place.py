"""A claim is a lease: renewing it edits the claim comment in place (2026-11-30).

Measured over idp's comments since 27 Nov: 889 CLAIM comments for 173 distinct (agent, issue)
claims -- 716 (80.5%) were renewals posted as new comments, because bin/claim-gate lapses a claim
at 15 minutes and bin/claim-open could only POST. bin/claim-open now renews in place when the
issue's last claim comment is the agent's own, and `--stamp` is the 15-minute heartbeat.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HB0, HB1 = "2026-11-30T17:00:00Z", "2026-11-30T17:15:00Z"


def _load(name: str, rel: str):
    loader = importlib.machinery.SourceFileLoader(name, str(ROOT / rel))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


CO = _load("claim_open_lease", "bin/claim-open")
GATE = _load("claim_gate_lease", "bin/claim-gate")


def claim(agent: str, paths: str, hb: str = HB0, model: str = "") -> str:
    m = f" model={model}" if model else ""
    return f"CLAIM agent={agent}{m} paths={paths} heartbeat={hb}"


def gate_reads(comments: list[dict]) -> dict:
    """What bin/claim-gate judges: the last CLAIM over all comments, with its own regex."""
    hits = [m for c in comments for m in GATE.CLAIM.finditer(c.get("body", ""))]
    return hits[-1].groupdict()


def test_the_holders_own_last_claim_is_edited_and_the_gate_reads_the_renewal():
    comments = [
        {"id": 1, "body": claim("other", "x/**")},
        {"id": 2, "body": claim("me", "bin/a,bin/b") + "\n\nwhy: the work"},
    ]
    action, cid, body = CO.plan_stamp(comments, "me", ["bin/c"], HB1)
    assert (action, cid) == ("edit", 2)
    assert body == claim("me", "bin/a,bin/b,bin/c", HB1) + "\n\nwhy: the work"
    seen = gate_reads([comments[0], {"id": 2, "body": body}])
    assert seen["agent"] == "me" and seen["hb"] == HB1
    assert seen["paths"] == "bin/a,bin/b,bin/c", "a renewal widens, never narrows"


def test_another_agents_later_claim_means_a_new_comment():
    comments = [
        {"id": 1, "body": claim("me", "bin/a")},
        {"id": 2, "body": claim("other", "x")},
    ]
    action, cid, body = CO.plan_stamp(comments, "me", ["bin/a"], HB1)
    assert (action, cid) == ("post", None)
    assert body == claim("me", "bin/a", HB1)


def test_no_claim_yet_means_a_new_comment():
    assert CO.plan_stamp([{"id": 1, "body": "hello"}], "me", ["bin/a"], HB1) == (
        "post",
        None,
        claim("me", "bin/a", HB1),
    )


def test_the_model_field_survives_a_renewal():
    comments = [{"id": 7, "body": claim("me", "bin/a", model="opus")}]
    _, _, body = CO.plan_stamp(comments, "me", [], HB1)
    assert body == claim("me", "bin/a", HB1, model="opus")


def test_a_bare_stamp_that_must_post_re_declares_the_newest_own_paths():
    comments = [
        {"id": 1, "body": claim("me", "old/x")},
        {"id": 2, "body": claim("me", "bin/a,bin/b")},
        {"id": 3, "body": claim("other", "z")},
    ]
    assert CO.plan_stamp(comments, "me", [], HB1)[2] == claim("me", "bin/a,bin/b", HB1)


def test_a_working_session_leaves_one_claim_comment_not_one_per_renewal():
    """The measured class, replayed: 2 hours of 15-minute renewals."""
    comments = [{"id": 1, "body": claim("me", "bin/a")}]
    for k in range(8):
        hb = f"2026-11-30T{17 + k // 4:02d}:{(k % 4) * 15:02d}:00Z"
        action, cid, body = CO.plan_stamp(comments, "me", [], hb)
        if action == "edit":
            next(c for c in comments if c["id"] == cid)["body"] = body
        else:
            comments.append({"id": len(comments) + 1, "body": body})
    assert len(comments) == 1
    assert gate_reads(comments)["hb"] == "2026-11-30T18:45:00Z"


FAKE_GH = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json, os, sys
    state = os.environ["FAKE_GH_STATE"]
    a = sys.argv[1:]
    with open(os.environ["FAKE_GH_LOG"], "a") as f:
        f.write(json.dumps(a) + "\\n")
    comments = json.load(open(state))
    if a[:2] in (["repo", "view"], ["issue", "view"]) or a[:1] == ["graphql"]:
        # the stamp is REST only: GraphQL is refused here as it is in some sessions
        sys.exit("HTTP 403: GitHub GraphQL is not available")
    elif len(a) == 4 and a[0] == "api" and a[2:] == ["--jq", ".state"]:
        print("open")
    elif a[:2] == ["api", "--paginate"]:
        for c in comments:
            print(json.dumps({"id": c["id"], "body": c["body"]}))
    elif a[:3] == ["api", "-X", "PATCH"]:
        if os.environ.get("FAKE_PATCH_FAIL"):
            sys.stderr.write("HTTP 403: Resource not accessible\\n")
            sys.exit(1)
        cid = int(a[3].rsplit("/", 1)[1])
        for c in comments:
            if c["id"] == cid:
                c["body"] = a[5].split("=", 1)[1]
        json.dump(comments, open(state, "w"))
    elif a[:1] == ["api"] and a[1].endswith("/comments") and "-f" in a:
        # a new comment over REST: POST is gh api's default once a field is given
        body = a[a.index("-f") + 1].split("=", 1)[1]
        comments.append({"id": 100 + len(comments), "body": body})
        json.dump(comments, open(state, "w"))
        print(comments[-1]["id"])
    elif a[:2] == ["issue", "comment"]:
        sys.exit("HTTP 403: GitHub GraphQL is not available")
    else:
        sys.exit("unexpected gh " + " ".join(a))
    """
)


def _stamp(
    tmp_path: Path, comments: list[dict], **env
) -> tuple[list[dict], list[list[str]]]:
    bindir = tmp_path / "bin"
    bindir.mkdir()
    gh = bindir / "gh"
    gh.write_text(FAKE_GH)
    gh.chmod(0o755)
    state, log = tmp_path / "state.json", tmp_path / "gh.log"
    state.write_text(json.dumps(comments))
    log.write_text("")
    run_env = {
        **os.environ,
        "PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}",
        "FAKE_GH_STATE": str(state),
        "FAKE_GH_LOG": str(log),
        "ESTATE_CLAIM_REPO": str(ROOT),
        **env,
    }
    p = subprocess.run(
        [
            sys.executable,
            str(ROOT / "bin" / "claim-open"),
            "--issue",
            "9",
            "--agent",
            "me",
            "--stamp",
        ],
        capture_output=True,
        text=True,
        env=run_env,
        timeout=60,
    )
    assert p.returncode == 0, p.stdout + p.stderr
    return json.loads(state.read_text()), [
        json.loads(x) for x in log.read_text().splitlines()
    ]


def test_stamp_renews_the_holders_comment_in_place_end_to_end(tmp_path):
    after, calls = _stamp(tmp_path, [{"id": 5, "body": claim("me", "bin/a")}])
    assert len(after) == 1, "no new comment"
    assert gate_reads(after)["agent"] == "me" and gate_reads(after)["hb"] != HB0
    assert any(c[:3] == ["api", "-X", "PATCH"] for c in calls)
    assert not any(c[:2] == ["issue", "comment"] for c in calls)


def test_a_refused_edit_still_renews_by_posting(tmp_path):
    after, calls = _stamp(
        tmp_path, [{"id": 5, "body": claim("me", "bin/a")}], FAKE_PATCH_FAIL="1"
    )
    assert len(after) == 2, "the stamp is never lost"
    assert gate_reads(after)["agent"] == "me" and gate_reads(after)["paths"] == "bin/a"
