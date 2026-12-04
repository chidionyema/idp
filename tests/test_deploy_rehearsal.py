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
        DR, "probe", lambda url, deadline: (seen.append(url), (200, ""))[1]
    )
    cat = surface(tmp_path, "echo 'origin web https://s.example.test/'")
    rc = DR.run(cat, "s", head(), str(tmp_path / "r.json"))
    r = json.loads((tmp_path / "r.json").read_text())
    assert rc == 0 and r["ok"] is True
    assert r["head"] == head() and re.fullmatch(r"[0-9a-f]{64}", r["digest"])
    assert seen == ["https://s.example.test/"]
    assert (tmp_path / "teardown.log").read_text() == "torn\n"


def test_a_script_claiming_success_still_has_to_serve(tmp_path, monkeypatch):
    monkeypatch.setattr(DR, "probe", lambda url, deadline: (404, "Not Found"))
    cat = surface(
        tmp_path, "echo 'origin web https://s.example.test/'; echo all good; exit 0"
    )
    assert DR.run(cat, "s", head(), str(tmp_path / "r.json")) == 1
    assert json.loads((tmp_path / "r.json").read_text())["ok"] is False


def test_failed_deploy_and_missing_origins_fail_and_teardown_still_runs(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(DR, "probe", lambda url, deadline: (200, ""))
    assert DR.run(surface(tmp_path, "exit 3"), "s", head(), None) == 1
    assert (
        DR.run(
            surface(tmp_path, "echo 'origin api https://a.test/'"), "s", head(), None
        )
        == 1
    )
    assert (tmp_path / "teardown.log").read_text() == "torn\ntorn\n"


def test_a_proof_for_another_head_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(DR, "probe", lambda url, deadline: (200, ""))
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
        and r["reason"] == "probe 404"
        and r["subject"] == "mumchimp-store"
    )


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
    monkeypatch.setattr(DR, "probe", lambda url, deadline: (200, ""))
    cat = surface(tmp_path, "echo 'origin web https://s.example.test/'")
    cat["surfaces"][0]["teardown"] = "echo 'Are you sure? [y/N]: Aborted'; exit 1"
    assert DR.run(cat, "s", head(), None) == 1
    assert "Aborted" in capsys.readouterr().out


# Production proof (founder 2026-12-04 15:36/15:37): after a release, production must run the shipped
# commit and answer; hourly, it must still answer and run a commit that landed on main.
SHA = "a" * 40
ENV = {"ESTATE_ZONE": "example.test"}
# Every production contract marker, so the default text reader never touches the network in tests.
_ALL_MARKERS = " ".join(
    p.get("contains", "")
    for s in CAT["surfaces"]
    for p in s.get("production", {}).get("probes", [])
)
DR.fetch_text = lambda url, timeout=20: (200, _ALL_MARKERS)
# A surface that answers but cannot say what it runs (identity removed): never ok.
import copy as _copy

CAT_NOID = _copy.deepcopy(CAT)
for _s in CAT_NOID["surfaces"]:
    _s["production"].pop("identity", None)


def ok_probe(url, deadline):
    return (200, "")


def ident(sha):
    return lambda url: (200, {"commit_sha": sha}, "")


def test_every_rehearsed_surface_declares_where_it_runs_in_production():
    for s in CAT["surfaces"]:
        prod = s.get("production")
        assert prod and prod["origins"] and prod["probes"], s["name"]
        for o in prod["origins"].values():
            assert o.startswith("https://"), (s["name"], o)
            assert "meridianlabs" not in o, (
                "the estate zone is written once (LAW 46): use ${ESTATE_ZONE}"
            )


def test_production_running_the_shipped_commit_is_ok(tmp_path):
    r = tmp_path / "r.json"
    assert (
        DR.prove(CAT, "estate-live-state", SHA, str(r), ENV, ok_probe, ident(SHA)) == 0
    )
    rec = json.loads(r.read_text())
    assert rec["ok"] and rec["identity"]["running"] == SHA
    assert rec["probes"][0]["url"] == "https://live.example.test/health"


def test_production_running_another_commit_fails_and_names_both():
    assert (
        DR.prove(CAT, "estate-live-state", SHA, None, ENV, ok_probe, ident("b" * 40))
        == 1
    )


def test_a_probe_that_does_not_answer_fails():
    assert (
        DR.prove(
            CAT,
            "public-sites-edge",
            SHA,
            None,
            ENV,
            lambda u, d: (503, "down"),
            ident(SHA),
        )
        == 1
    )


def test_an_unset_zone_is_blind_never_an_empty_host():
    assert DR.prove(CAT, "estate-live-state", SHA, None, {}, ok_probe, ident(SHA)) == 2


def test_a_surface_that_cannot_say_what_it_runs_is_blind_not_ok():
    assert (
        DR.prove(CAT_NOID, "mumchimp-store", SHA, None, ENV, ok_probe, ident(SHA)) == 2
    )


def test_a_malformed_sha_is_blind():
    assert (
        DR.prove(CAT, "estate-live-state", "abc", None, ENV, ok_probe, ident(SHA)) == 2
    )


def test_sustained_proof_needs_a_commit_on_main():
    assert (
        DR.prove(
            CAT,
            "lightspeed-promoter",
            "",
            None,
            ENV,
            ok_probe,
            ident(SHA),
            sustain=True,
            landed=lambda s: True,
        )
        == 0
    )
    assert (
        DR.prove(
            CAT,
            "lightspeed-promoter",
            "",
            None,
            ENV,
            ok_probe,
            ident(SHA),
            sustain=True,
            landed=lambda s: False,
        )
        == 1
    )
    assert (
        DR.prove(
            CAT,
            "lightspeed-promoter",
            "",
            None,
            ENV,
            ok_probe,
            ident(None),
            sustain=True,
            landed=lambda s: True,
        )
        == 1
    )


def test_an_answer_without_the_intended_effect_fails():
    # lightspeed answers 200, but its contract is the GitHub App identity: github_auth must be app.
    def no_app(url):
        return (200, '{"github_auth":"none"}')

    assert (
        DR.prove(
            CAT,
            "lightspeed-promoter",
            SHA,
            None,
            ENV,
            ok_probe,
            ident(SHA),
            texter=no_app,
        )
        == 1
    )


def test_every_production_surface_states_an_effect_contract():
    for s in CAT["surfaces"]:
        assert any(p.get("contains") for p in s["production"]["probes"]), s["name"]


def test_proof_events_carry_the_verdict(tmp_path):
    d = tmp_path / "receipts"
    d.mkdir()
    DR.prove(
        CAT, "estate-live-state", SHA, str(d / "a.json"), ENV, ok_probe, ident(SHA)
    )
    DR.prove(
        CAT,
        "lightspeed-promoter",
        SHA,
        str(d / "b.json"),
        ENV,
        ok_probe,
        ident("b" * 40),
    )
    ev = {e["subject"]: e for e in DR.prove_events(str(d), "run")}
    assert ev["estate-live-state"]["status"] == "DIRECT"
    assert (
        ev["lightspeed-promoter"]["status"] == "FAIL"
        and "not the shipped" in ev["lightspeed-promoter"]["reason"]
    )


def test_every_production_surface_says_what_it_runs():
    for s in CAT["surfaces"]:
        assert s["production"].get("identity"), s["name"]


def test_optimus_production_proof_scenarios():
    assert _wrong() == 0


def _wrong() -> int:
    """delivery.production_proof_wrong_verdicts: of 8 production states, how many prove() misjudges."""
    cases = [
        (("estate-live-state", SHA, ENV, ok_probe, ident(SHA), False, None), 0),
        (("estate-live-state", SHA, ENV, ok_probe, ident("b" * 40), False, None), 1),
        (
            (
                "estate-live-state",
                SHA,
                ENV,
                ok_probe,
                lambda u: (502, None, "bad gateway"),
                False,
                None,
            ),
            1,
        ),
        (
            (
                "public-sites-edge",
                SHA,
                ENV,
                lambda u, d: (503, ""),
                ident(SHA),
                False,
                None,
            ),
            1,
        ),
        (("estate-live-state", SHA, {}, ok_probe, ident(SHA), False, None), 2),
        (("mumchimp-store", SHA, ENV, ok_probe, ident(SHA), False, None), 0),
        (
            (
                "lightspeed-promoter",
                "",
                ENV,
                ok_probe,
                ident(SHA),
                True,
                lambda s: True,
            ),
            0,
        ),
        (
            (
                "lightspeed-promoter",
                "",
                ENV,
                ok_probe,
                ident(SHA),
                True,
                lambda s: False,
            ),
            1,
        ),
    ]
    wrong = 0
    for (name, sha, env, pr, fe, sus, landed), want in cases:
        got = DR.prove(CAT, name, sha, None, env, pr, fe, sustain=sus, landed=landed)
        wrong += got != want
    return wrong


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.delivery.production_proof_wrong_verdicts={_wrong()}")
