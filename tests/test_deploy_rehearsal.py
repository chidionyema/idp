"""bin/idp-deploy-rehearsal: no deploy surface is admitted on assertion (idp#9198).

The founder's invariant, 2026-12-04: a component that deploys proves its exact head before
admission, and one that cannot is a red flag on the founder surface. These falsifiers hold the
partition W = covered + uncovered exact, the plan total over the judge's own files, and a
rehearsal bound to the head and bytes it ran.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
TOOL = ROOT / "bin" / "idp-deploy-rehearsal"


def load():
    loader = importlib.machinery.SourceFileLoader("idp_deploy_rehearsal", str(TOOL))
    spec = importlib.util.spec_from_loader("idp_deploy_rehearsal", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


DR = load()
CAT = DR.load_catalog()


def test_the_real_estate_is_partitioned_exactly():
    c = DR.coverage(CAT)
    assert (
        c["unlisted"] == []
        and c["stale"] == []
        and c["phantom"] == []
        and c["overlap"] == []
    ), c
    assert set(c["covered"]) | set(c["uncovered"]) == set(c["deploying"])
    assert ".github/workflows/mumchimp-deploy.yml" in c["covered"]


def tree(tmp_path: Path, files: dict[str, str]) -> Path:
    for rel, text in files.items():
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    return tmp_path


def test_a_new_deploy_workflow_cannot_appear_unlisted(tmp_path):
    root = tree(
        tmp_path,
        {
            ".github/workflows/new.yml": "jobs:\n  x:\n    steps:\n      - run: npx wrangler@4 deploy\n"
        },
    )
    c = DR.coverage({"surfaces": [], "uncovered": []}, root)
    assert c["unlisted"] == [".github/workflows/new.yml"]


def test_a_comment_is_not_a_deploy(tmp_path):
    root = tree(
        tmp_path,
        {
            ".github/workflows/doc.yml": "# a wrangler deploy was rejected here\non: push\n"
        },
    )
    assert DR.deploying_workflows(root) == []


def test_uncovered_cannot_hide_a_covered_or_vanished_workflow(tmp_path):
    root = tree(
        tmp_path, {".github/workflows/a.yml": "      - run: modal deploy app.py\n"}
    )
    s = {"workflow": ".github/workflows/a.yml"}
    c = DR.coverage(
        {
            "surfaces": [s],
            "uncovered": [".github/workflows/a.yml", ".github/workflows/gone.yml"],
        },
        root,
    )
    assert c["overlap"] == [".github/workflows/a.yml"]
    assert ".github/workflows/gone.yml" in c["stale"]
    c = DR.coverage(
        {"surfaces": [{"workflow": ".github/workflows/none.yml"}], "uncovered": []},
        root,
    )
    assert c["phantom"] == [".github/workflows/none.yml"]


def test_plan_selects_by_path_and_the_judge_cannot_change_unjudged():
    assert DR.plan(CAT, ["platform/prospector/modal/mumchimp_store.py"]) == [
        "mumchimp-store"
    ]
    assert DR.plan(CAT, [".github/workflows/mumchimp-deploy.yml"]) == ["mumchimp-store"]
    assert DR.plan(CAT, ["README.md"]) == []
    all_names = [s["name"] for s in CAT["surfaces"]]
    assert DR.plan(CAT, ["catalog/deploy-rehearsals.json"]) == all_names
    assert DR.plan(CAT, ["bin/idp-deploy-rehearsal"]) == all_names


def surface(tmp_path: Path, deploy: str, probes=(("web", "/"),)) -> dict:
    return {
        "surfaces": [
            {
                "name": "s",
                "workflow": ".github/workflows/s.yml",
                "paths": ["bin/idp-deploy-rehearsal"],
                "deploy": deploy,
                "teardown": f"echo torn >> {tmp_path / 'teardown.log'}",
                "probes": [{"origin": o, "path": p} for o, p in probes],
                "deadline_s": 1,
            }
        ],
        "uncovered": [],
    }


def head() -> str:
    return subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def test_receipt_binds_head_digest_and_the_tools_own_probe(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(
        DR, "probe", lambda url, deadline, *args: (seen.append(url), (200, ""))[1]
    )
    cat = surface(tmp_path, "echo 'origin web https://s.example.test/'")
    rc = DR.run(cat, "s", head(), str(tmp_path / "r.json"))
    r = json.loads((tmp_path / "r.json").read_text())
    assert rc == 0 and r["ok"] is True
    assert r["head"] == head() and re.fullmatch(r"[0-9a-f]{64}", r["digest"])
    assert seen == ["https://s.example.test/"]
    assert (tmp_path / "teardown.log").read_text() == "torn\n"


def test_a_script_claiming_success_still_has_to_serve(tmp_path, monkeypatch):
    monkeypatch.setattr(DR, "probe", lambda url, deadline, *args: (404, "Not Found"))
    cat = surface(
        tmp_path, "echo 'origin web https://s.example.test/'; echo all good; exit 0"
    )
    assert DR.run(cat, "s", head(), str(tmp_path / "r.json")) == 1
    assert json.loads((tmp_path / "r.json").read_text())["ok"] is False


def test_failed_deploy_and_missing_origins_fail_and_teardown_still_runs(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(DR, "probe", lambda url, deadline, *args: (200, ""))
    assert DR.run(surface(tmp_path, "exit 3"), "s", head(), None) == 1
    assert (
        DR.run(
            surface(tmp_path, "echo 'origin api https://a.test/'"), "s", head(), None
        )
        == 1
    )
    assert (tmp_path / "teardown.log").read_text() == "torn\ntorn\n"


def test_a_proof_for_another_head_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(DR, "probe", lambda url, deadline, *args: (200, ""))
    cat = surface(tmp_path, "echo 'origin web https://s.example.test/'")
    assert DR.run(cat, "s", "0" * 40, None) == 1
    assert not (tmp_path / "teardown.log").exists(), (
        "nothing deploys for a head that is not checked out"
    )


def test_probe_refuses_plain_http():
    assert DR.probe("http://127.0.0.1:1/", 0) == (0, "not an https origin")


def test_events_put_every_unrehearsed_deploy_and_every_result_on_the_founder_feed(
    tmp_path,
):
    (tmp_path / "s.json").write_text(
        json.dumps(
            {
                "surface": "mumchimp-store",
                "head": "a" * 40,
                "digest": "b" * 64,
                "probes": [],
                "ok": False,
                "reason": "probe 404",
            }
        )
    )
    ev = DR.events(CAT, str(tmp_path), "https://run")
    unre = [e for e in ev if e["kind"] == "coverage"]
    assert {e["subject"] for e in unre} == {
        "unrehearsed:" + w for w in DR.coverage(CAT)["uncovered"]
    }
    assert all(
        e["status"] == "BLIND" and e["source"] == "deploy-rehearsal" for e in unre
    )
    (r,) = [e for e in ev if e["kind"] == "rehearsal"]
    assert (
        r["status"] == "BLIND"
        and r["reason"].startswith("probe 404 at aaaaaaaaaaaa")
        and r["subject"] == "mumchimp-store"
    )
    # live-state refuses a BLIND event that carries a value (fold.mjs eventProblem), and one refused
    # event refuses the batch: every event must pass the consumer's contract.
    for e in ev:
        if e["status"] == "BLIND":
            assert e["value"] is None and e["reason"], e
        else:
            assert e["value"] is not None, e


def test_rehearsal_never_writes_a_secret_and_never_names_the_live_app_or_volume():
    rh = (ROOT / "bin" / "idp-rehearse-mumchimp").read_text(encoding="utf-8")
    code = "\n".join(ln for ln in rh.splitlines() if not ln.lstrip().startswith("#"))
    assert "idp-vault-to-modal" not in code and "modal secret" not in code
    assert "unset MUMCHIMP_MODAL_SECRET" in code
    assert "MUMCHIMP_MODAL_APP=$APP" in code and "APP=mumchimp-store-rehearsal" in code
    assert "MUMCHIMP_MODAL_VOLUME=mumchimp-store-rehearsal-data" in code
    wf = (ROOT / ".github" / "workflows" / "deploy-rehearsal.yml").read_text(
        encoding="utf-8"
    )
    assert "oci-token-exchange" not in wf and "id-token: write" not in wf


def test_admission_waits_for_the_rehearsal():
    sg = (ROOT / ".github" / "workflows" / "submit-gate.yml").read_text(
        encoding="utf-8"
    )
    ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    assert re.search(r"promote:\n\s+needs: \[[^\]]*\brehearse\b", sg), (
        "the lane is promoted before it is rehearsed"
    )
    assert (
        "uses: ./.github/workflows/deploy-rehearsal.yml" in sg
        and "uses: ./.github/workflows/deploy-rehearsal.yml" in ci
    )
    needs = re.search(r"ci-success:\n(?:.*\n)*?\s+needs: \[([^\]]*)\]", ci).group(1)
    assert "deploy-rehearsal" in [x.strip() for x in needs.split(",")]


@pytest.mark.skipif(shutil.which("bash") is None, reason="bash")
def test_rehearse_script_parses():
    assert (
        subprocess.run(
            ["bash", "-n", str(ROOT / "bin" / "idp-rehearse-mumchimp")], check=False
        ).returncode
        == 0
    )


def test_teardown_never_waits_on_a_prompt():
    # submit-gate run 47298562633: both probes answered 200, then `modal app stop` asked for
    # confirmation with no terminal and the rehearsal app stayed up (min_containers=1 keeps billing).
    rh = (ROOT / "bin" / "idp-rehearse-mumchimp").read_text(encoding="utf-8")
    stops = re.findall(r"modal app stop[^\n]*", rh)
    assert stops and all("--yes" in s for s in stops), stops


def test_a_failed_teardown_reports_what_the_command_said(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(DR, "probe", lambda url, deadline, *args: (200, ""))
    cat = surface(tmp_path, "echo 'origin web https://s.example.test/'")
    cat["surfaces"][0]["teardown"] = "echo 'Are you sure? [y/N]: Aborted'; exit 1"
    assert DR.run(cat, "s", head(), None) == 1
    assert "Aborted" in capsys.readouterr().out


@pytest.mark.parametrize(
    ("body", "expected", "result"),
    [
        (b'{"ok":true,"commit_sha":"abc"}', {"ok": True, "commit_sha": "$HEAD"}, ""),
        (
            b'{"ok":false,"commit_sha":"abc"}',
            {"ok": True, "commit_sha": "$HEAD"},
            "RESPONSE_CONTRACT_MISMATCH:ok",
        ),
        (b'{"ok":1,"commit_sha":"abc"}', {"ok": True}, "RESPONSE_CONTRACT_MISMATCH:ok"),
        (
            b'{"ok":true,"commit_sha":"stale"}',
            {"commit_sha": "$HEAD"},
            "RESPONSE_CONTRACT_MISMATCH:commit_sha",
        ),
        (b"<html>holding page</html>", {"ok": True}, "INVALID_JSON"),
        (b"{}", {"ok": True}, "RESPONSE_CONTRACT_MISMATCH:ok"),
        (b"", {"ok": True}, "EMPTY_RESPONSE"),
    ],
)
def test_response_contract_rejects_false_green(body, expected, result):
    assert DR.response_problem(body, {"expect_json": expected}, "abc") == result


def test_catalogue_shape_rejects_a_200_error_object():
    assert DR.response_problem(b"[]", {"expect_json_type": "array"}, "abc") == ""
    assert (
        DR.response_problem(
            b'{"error":"offline"}', {"expect_json_type": "array"}, "abc"
        )
        == "WRONG_JSON_SHAPE"
    )


def test_http_200_with_failed_semantics_cannot_admit(tmp_path, monkeypatch):
    monkeypatch.setattr(
        DR, "probe", lambda *args: (200, "RESPONSE_CONTRACT_MISMATCH:commit_sha")
    )
    cat = surface(tmp_path, "echo 'origin web https://s.example.test/'")
    receipt = tmp_path / "r.json"
    assert DR.run(cat, "s", head(), str(receipt)) == 1
    assert json.loads(receipt.read_text())["ok"] is False
    assert (tmp_path / "teardown.log").exists()


def test_empty_probe_set_never_deploys(tmp_path):
    cat = surface(tmp_path, "echo unexpected", probes=())
    assert DR.run(cat, "s", head(), None) == 1
    assert not (tmp_path / "teardown.log").exists()


def test_changed_uncovered_workflow_cannot_silently_skip_rehearsal():
    for workflow in CAT["uncovered"]:
        with pytest.raises(ValueError, match="UNREHEARSED_DEPLOY_CHANGE"):
            DR.plan(CAT, [workflow])


def test_all_cloudflare_rehearsals_bind_the_exact_head():
    for s in CAT["surfaces"]:
        if "cloudflare" in s["needs"]:
            assert (
                DR.probe_contract(s, s["probes"][0])["expect_json"]["commit_sha"]
                == "$HEAD"
            )


def test_health_and_catalogue_contracts_are_derived_from_existing_catalogue():
    assert DR.probe_contract({"needs": ["modal"]}, {"path": "/health"}) == {
        "path": "/health",
        "expect_json_type": "object",
        "expect_json": {"ok": True},
    }
    assert DR.probe_contract({}, {"path": "/catalog"})["expect_json_type"] == "array"


def test_http_200_reads_response_and_refuses_wrong_revision(monkeypatch):
    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def geturl(self):
            return "https://example.test/health"

        def read(self, size):
            assert size == DR.MAX_PROBE_BODY + 1
            return b'{"ok":true,"commit_sha":"wrong"}'

    monkeypatch.setattr(
        DR.urllib.request, "urlopen", lambda *args, **kwargs: Response()
    )
    assert DR.probe(
        "https://example.test/health",
        DR.time.monotonic() + 1,
        {"expect_json": {"commit_sha": "$HEAD"}},
        "right",
    ) == (200, "RESPONSE_CONTRACT_MISMATCH:commit_sha")
