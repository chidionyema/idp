"""bin/idp-rehearse-worker: a Cloudflare Worker release rehearsed under its own name (idp#9242).

The rehearsal runs the release's real code and config, so what it must never do is reach
production: no route, no cron, no secret, and it must answer on its own workers.dev origin.
"""

import importlib.machinery
import importlib.util
import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
TOOL = ROOT / "bin" / "idp-rehearse-worker"
WORKERS = ["estate-live-state", "lightspeed-promoter", "public-sites-edge"]


def load():
    loader = importlib.machinery.SourceFileLoader("rehearse_worker", str(TOOL))
    spec = importlib.util.spec_from_loader("rehearse_worker", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


@pytest.mark.parametrize("worker", WORKERS)
def test_the_real_configs_lose_every_route_and_cron_and_keep_their_objects(worker):
    mod = load()
    src = (ROOT / "platform" / worker / "wrangler.toml").read_text()
    cfg = mod.rehearsal_config(src, f"{worker}-rehearsal")
    assert f'name = "{worker}-rehearsal"' in cfg
    assert "workers_dev = false" in cfg and "workers_dev = true" not in cfg
    assert not re.search(r"pattern\s*=|crons\s*=|\[\[?routes|\[triggers", cfg)
    # What the worker needs to boot survives: its Durable Object bindings and migrations.
    assert cfg.count("[[durable_objects.bindings]]") == src.count(
        "[[durable_objects.bindings]]"
    )
    assert cfg.count("[[migrations]]") == src.count("[[migrations]]")
    # Only the worker's own name changes: the bindings keep theirs (a rename gave every Durable
    # Object binding one name and wrangler refused the config: submit-gate run 47332237804).
    names = re.findall(r"^name\s*=\s*\"([^\"]+)\"", cfg, re.M)
    src_names = re.findall(r"^name\s*=\s*\"([^\"]+)\"", src, re.M)
    assert names[0] == f"{worker}-rehearsal" and names[1:] == src_names[1:]
    assert len(names) == len(set(names))


def test_the_array_forms_of_a_route_cannot_survive():
    mod = load()
    src = 'name = "x"\nroutes = [\n  "a.example/*",\n  { pattern = "b.example/*", zone_name = "z" },\n]\nroute = "c.example/*"\n[vars]\nA = "1"\n'
    cfg = mod.rehearsal_config(src, "x-rehearsal")
    assert "example" not in cfg and "[vars]" in cfg and 'A = "1"' in cfg


def test_a_config_that_still_binds_a_route_is_refused(monkeypatch):
    mod = load()
    # A table form the stripper does not know to drop is caught by the residual check.
    monkeypatch.setattr(mod, "DROPPED", ("triggers",))
    with pytest.raises(ValueError):
        mod.rehearsal_config('name = "x"\n[[routes]]\npattern = "p/*"\n', "x-rehearsal")


def test_the_tool_never_writes_a_secret_or_names_production():
    text = TOOL.read_text()
    assert "secret put" not in text and "secret bulk" not in text
    for host in ("meridianlabs.cloud", "mumchimp.com"):
        assert host not in text


def stub(mod, monkeypatch, tmp_path, wrangler_rc=0, delete=None, subdomain="acct"):
    calls = []

    def fake_call(method, url, token, body=None):
        calls.append((method, url, token))
        if url.endswith("/permission_groups"):
            return {
                "result": [
                    {
                        "id": "g1",
                        "name": mod.SCOPE_GROUP,
                        "scopes": ["com.cloudflare.api.account"],
                    }
                ]
            }
        if url.endswith("/user/tokens") and method == "POST":
            n = sum(
                1 for c in calls if c[1].endswith("/user/tokens") and c[0] == "POST"
            )
            return {"success": True, "result": {"id": f"tid{n}", "value": f"child{n}"}}
        if url.endswith("/workers/subdomain"):
            return {"result": {"subdomain": subdomain}}
        if method == "DELETE" and "/workers/scripts/" in url:
            return delete or {"success": True}
        return {"success": True}

    ran = []

    def fake_run(argv, **kw):
        ran.append((argv, kw))
        return subprocess.CompletedProcess(argv, wrangler_rc, "", "")

    monkeypatch.setattr(mod, "call", fake_call)
    monkeypatch.setattr(
        mod.subprocess,
        "run",
        lambda argv, **kw: (
            fake_run(argv, **kw)
            if argv[0] != "/usr/bin/git"
            else subprocess.CompletedProcess(argv, 0, "a" * 40 + "\n", "")
        ),
    )
    monkeypatch.setattr(mod, "STATE", tmp_path)
    monkeypatch.setenv("CLOUDFLARE_ROOT_TOKEN", "ROOTVALUE")
    monkeypatch.setenv("CLOUDFLARE_ACCOUNT_ID", "acc1")
    return calls, ran


def test_deploy_uses_the_child_token_never_the_root_and_prints_its_own_origin(
    monkeypatch, tmp_path, capsys
):
    mod = load()
    calls, ran = stub(mod, monkeypatch, tmp_path)
    # The tool writes the rehearsal config into the worker dir; keep the real tree clean.
    monkeypatch.setattr(mod, "ROOT", tmp_path)
    (tmp_path / "platform" / "lightspeed-promoter").mkdir(parents=True)
    (tmp_path / "platform" / "lightspeed-promoter" / "wrangler.toml").write_text(
        (ROOT / "platform" / "lightspeed-promoter" / "wrangler.toml").read_text()
    )
    assert mod.deploy("lightspeed-promoter") == 0
    out = capsys.readouterr().out
    assert "origin edge https://lightspeed-promoter-rehearsal.acct.workers.dev" in out
    argv, kw = ran[0]
    assert "deploy" in argv and "wrangler.rehearsal.toml" in argv
    first_minted = "child1"  # the first child the stub mints
    assert kw["env"]["CLOUDFLARE_API_TOKEN"] == first_minted
    assert "CLOUDFLARE_ROOT_TOKEN" not in kw["env"]
    assert "COMMIT_SHA:" + "a" * 40 in argv
    written = (
        tmp_path / "platform" / "lightspeed-promoter" / "wrangler.rehearsal.toml"
    ).read_text()
    assert "pattern" not in written


def test_a_failed_wrangler_is_a_failed_rehearsal(monkeypatch, tmp_path, capsys):
    mod = load()
    stub(mod, monkeypatch, tmp_path, wrangler_rc=1)
    monkeypatch.setattr(mod, "ROOT", tmp_path)
    (tmp_path / "platform" / "estate-live-state").mkdir(parents=True)
    (tmp_path / "platform" / "estate-live-state" / "wrangler.toml").write_text(
        'name = "x"\n'
    )
    assert mod.deploy("estate-live-state") == 1
    assert "origin" not in capsys.readouterr().out


def test_an_unknown_worker_is_refused(monkeypatch, tmp_path, capsys):
    mod = load()
    stub(mod, monkeypatch, tmp_path)
    assert mod.deploy("meridian-router-edge") == 1


def test_teardown_deletes_the_script_and_every_token_it_minted(
    monkeypatch, tmp_path, capsys
):
    mod = load()
    calls, _ = stub(mod, monkeypatch, tmp_path)
    (tmp_path / "rehearse-public-sites-edge.token-id").write_text("tid-deploy")
    assert mod.teardown("public-sites-edge") == 0
    deleted = [c[1] for c in calls if c[0] == "DELETE"]
    assert any(
        u.endswith("/workers/scripts/public-sites-edge-rehearsal?force=true")
        for u in deleted
    )
    assert any(u.endswith("/user/tokens/tid-deploy") for u in deleted)
    assert any(u.endswith("/user/tokens/tid1") for u in deleted)
    assert all(c[2] == "ROOTVALUE" for c in calls if c[1].endswith("/user/tokens/tid1"))


def test_teardown_of_a_script_that_never_existed_is_ok_and_any_other_failure_is_not(
    monkeypatch, tmp_path, capsys
):
    mod = load()
    stub(mod, monkeypatch, tmp_path, delete={"success": False, "_http": 404})
    assert mod.teardown("estate-live-state") == 0
    stub(
        mod,
        monkeypatch,
        tmp_path,
        delete={"success": False, "_http": 500, "errors": [{"message": "boom"}]},
    )
    assert mod.teardown("estate-live-state") == 1
    assert "FAIL" in capsys.readouterr().out


def test_a_script_not_yet_visible_is_waited_for_and_nothing_else_is_retried(
    monkeypatch,
):
    mod = load()
    monkeypatch.setattr(mod.time, "sleep", lambda s: None)
    seen = []

    def seq(answers):
        it = iter(answers)

        def fake(method, url, token, body=None):
            seen.append((method, url, body))
            return next(it)

        return fake

    gone = {
        "success": False,
        "errors": [{"code": 10007, "message": "This Worker does not exist"}],
    }
    monkeypatch.setattr(mod, "call", seq([gone, gone, {"success": True}]))
    assert mod.enable_subdomain("a", "w-rehearsal", "t") is None
    assert len(seen) == 3 and seen[-1][2] == {
        "enabled": True,
        "previews_enabled": False,
    }
    # any other error is final on the first answer
    seen.clear()
    denied = {
        "success": False,
        "errors": [{"code": 10000, "message": "Authentication error"}],
    }
    monkeypatch.setattr(mod, "call", seq([denied, {"success": True}]))
    assert "not enabled" in mod.enable_subdomain("a", "w-rehearsal", "t")
    assert len(seen) == 1
    # a script that never appears fails after the bound, naming the code
    clock = iter([0.0, 10.0, 50.0, 100.0, 200.0])
    monkeypatch.setattr(mod.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(mod, "call", seq([gone] * 10))
    assert "10007" in mod.enable_subdomain("a", "w-rehearsal", "t")


def test_wrangler_is_never_asked_to_enable_workers_dev():
    mod = load()
    for w in WORKERS:
        cfg = mod.rehearsal_config(
            (ROOT / "platform" / w / "wrangler.toml").read_text(), f"{w}-rehearsal"
        )
        assert "workers_dev = true" not in cfg


CROSS = chr(0x2718)  # wrangler's error mark, kept out of the source as a byte

# submit-gate run 47441318937, verbatim apart from the masked account: the script uploaded, then
# wrangler's own workers.dev sync met 10007 before the upload was visible to that endpoint.
RACE_10007 = (
    "Total Upload: 812.44 KiB / gzip: 160.12 KiB\n"
    "Uploaded estate-live-state-rehearsal (1.34 sec)\n"
    "\n"
    "\x1b[31m"
    + CROSS
    + " \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mA request to the "
    "Cloudflare API (/accounts/***/workers/scripts/estate-live-state-rehearsal/subdomain) "
    "failed.\x1b[0m\n"
    "\n"
    "  This Worker does not exist on your account. [code: 10007]\n"
)


def test_only_the_upload_then_10007_subdomain_race_is_settled():
    mod = load()
    name = "estate-live-state-rehearsal"
    assert mod.upload_landed_before_subdomain_settled(RACE_10007, name)
    assert not mod.upload_landed_before_subdomain_settled(
        RACE_10007.replace("Uploaded ", "Uploading "), name
    ), "no upload line: nothing landed"
    assert not mod.upload_landed_before_subdomain_settled(
        RACE_10007.replace("10007", "10000"), name
    ), "another code is a real failure"
    assert not mod.upload_landed_before_subdomain_settled(
        RACE_10007, "lightspeed-promoter-rehearsal"
    ), "another script's line proves nothing"
    assert not mod.upload_landed_before_subdomain_settled(
        RACE_10007 + CROSS + " [ERROR] Build failed\n", name
    ), "a second error is never absorbed"


def test_the_10007_race_continues_to_the_bounded_subdomain_settle(
    monkeypatch, tmp_path, capsys
):
    mod = load()
    calls, _ = stub(mod, monkeypatch, tmp_path)
    monkeypatch.setattr(
        mod.subprocess,
        "run",
        lambda argv, **kw: (
            subprocess.CompletedProcess(argv, 0, "a" * 40 + "\n", "")
            if argv[0] == "/usr/bin/git"
            else subprocess.CompletedProcess(argv, 1, "", RACE_10007)
        ),
    )
    monkeypatch.setattr(mod, "ROOT", tmp_path)
    (tmp_path / "platform" / "estate-live-state").mkdir(parents=True)
    (tmp_path / "platform" / "estate-live-state" / "wrangler.toml").write_text(
        'name = "x"\n'
    )
    assert mod.deploy("estate-live-state") == 0
    out = capsys.readouterr().out
    assert "settled below" in out
    assert "origin edge https://estate-live-state-rehearsal.acct.workers.dev" in out
    assert any(
        c[0] == "POST" and c[1].endswith("/estate-live-state-rehearsal/subdomain")
        for c in calls
    ), "workers.dev is still set by enable_subdomain, which waits 10007 out"


def test_native_dependency_binding_is_isolated():
    mod = load()
    original = (ROOT / "platform/public-sites-edge/wrangler.toml").read_text()
    isolated = mod.bind_native_rehearsal(
        mod.rehearsal_config(original, "public-sites-edge-rehearsal")
    )
    assert 'service = "meridian-public-web-rehearsal"' in isolated
    assert 'service = "meridian-public-web"' not in isolated
    with pytest.raises(ValueError):
        mod.bind_native_rehearsal('service = "another-worker"')
    with pytest.raises(ValueError):
        mod.bind_native_rehearsal(original + '\nservice = "meridian-public-web"\n')


def test_native_self_reference_is_also_isolated():
    mod = load()
    original = (ROOT / "web/wrangler.toml").read_text()
    isolated = mod.bind_native_rehearsal(
        mod.rehearsal_config(original, mod.MERIDIAN_REHEARSAL)
    )
    assert 'name = "meridian-public-web-rehearsal"' in isolated
    assert 'service = "meridian-public-web-rehearsal"' in isolated
    assert 'service = "meridian-public-web"' not in isolated
