"""Falsifiers for bin/legion-admit (idp#8283): every refusal happens BEFORE inference.

Each historical Legion failure is replayed against the real entrypoint in a disposable
git repository, and against a real local HTTP server standing in for a provider:

  #8061  seven files against MAX_FILES_PER_CHANGE=5, refused at submit after inference
  #8165  a patch to .github/workflows/greenlane.yml, refused at submit after inference
  #7838  Gemini 429 then MiniMax 429, discovered by the harness crashing
  (new)  a mission with no scope at all, which the submit lane could not bound

and the positive controls: an in-bounds mission is admitted, the scope envelope it writes
is the exact one the submit lane verifies (idp-agent-base-apply.py --scope-file), and a
patch outside the admitted scope is refused by that submit lane.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
ADMIT = ROOT / "bin/legion-admit"
APPLY = ROOT / "bin/idp-agent-base-apply.py"


def git(repo, *args, check=True):
    return subprocess.run(
        ["git", *args], cwd=repo, check=check, capture_output=True, text=True
    )


@pytest.fixture
def repo(tmp_path):
    r = tmp_path / "repo"
    (r / "web").mkdir(parents=True)
    git(r, "init", "-q", "-b", "main")
    git(r, "config", "user.name", "Agent-Test")
    git(r, "config", "user.email", "test@example.invalid")
    for i in range(8):
        (r / "web" / f"f{i}.txt").write_text(f"{i}\n")
    git(r, "add", ".")
    git(r, "commit", "-qm", "base")
    git(
        r,
        "update-ref",
        "refs/remotes/origin/main",
        git(r, "rev-parse", "HEAD").stdout.strip(),
    )
    return r


class _Provider(BaseHTTPRequestHandler):
    codes: dict = {}
    seen: list = []

    delay: dict = {}

    def do_POST(self):  # noqa: N802
        import time as _t

        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n))
        lane = self.path.split("/")[1]
        type(self).seen.append(
            (lane, body["model"], body["max_tokens"], self.headers["Authorization"])
        )
        code = type(self).codes.get(lane, 200)
        _t.sleep(type(self).delay.get(lane, 0))
        self.send_response(code)
        self.end_headers()
        self.wfile.write(
            b'{"choices":[]}' if code == 200 else b'{"error":"secret-detail"}'
        )

    def log_message(self, *a):
        pass


@pytest.fixture
def provider():
    _Provider.codes, _Provider.seen, _Provider.delay = {}, [], {}
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Provider)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield srv, f"http://127.0.0.1:{srv.server_port}"
    srv.shutdown()


def admit(repo, out, mission, base_url=None, extra=(), **env_over):
    env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_OUTPUT",)}
    env.update({"TASK": mission, "GEMINI_API_KEY": "g-key", "MINIMAX_API_KEY": "m-key"})
    if base_url:
        env["LEGION_GOOGLE_BASE"] = base_url + "/google"
        env["LEGION_MINIMAX_BASE"] = base_url + "/minimax"
    env.update(env_over)
    return subprocess.run(
        [sys.executable, str(ADMIT), "--out", str(out), *extra],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def record(out):
    return json.loads((out / "admission.json").read_text())


# ---- scope: refused before inference -------------------------------------------------


def test_a_mission_with_no_scope_is_refused_before_inference(repo, tmp_path, provider):
    _, url = provider
    r = admit(repo, tmp_path / "o", "[LEGION] fix the contact page", url)
    assert r.returncode == 2, r.stdout + r.stderr
    assert "SCOPE_UNDECLARED" in r.stdout
    assert record(tmp_path / "o")["decision"] == "REFUSED_SCOPE"
    assert _Provider.seen == [], (
        "a provider was called for a mission that could not be admitted"
    )


def test_8061_seven_files_are_refused_before_inference(repo, tmp_path, provider):
    _, url = provider
    files = ", ".join(f"web/f{i}.txt" for i in range(7))
    r = admit(repo, tmp_path / "o", f"Do it.\nScope: {files}\n", url)
    assert r.returncode == 2
    assert "7 files exceeds MAX_FILES_PER_CHANGE (5)" in r.stdout
    assert _Provider.seen == []


def test_8165_a_protected_path_is_refused_before_inference(repo, tmp_path, provider):
    _, url = provider
    r = admit(repo, tmp_path / "o", "Scope: .github/workflows/greenlane.yml", url)
    assert r.returncode == 2
    assert "protected paths" in r.stdout
    assert _Provider.seen == []


@pytest.mark.parametrize(
    "scope", ["web/*.txt", "web/f1.txt ../etc/passwd", "web/f1.txt, bin/x"]
)
def test_globs_traversal_and_cross_subsystem_scopes_are_refused(repo, tmp_path, scope):
    r = admit(repo, tmp_path / "o", f"Scope: {scope}", extra=("--skip-capacity",))
    assert r.returncode == 2, r.stdout


def test_two_different_scope_declarations_are_ambiguous(repo, tmp_path):
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt\nScope: web/f2.txt",
        extra=("--skip-capacity",),
    )
    assert r.returncode == 2 and "SCOPE_AMBIGUOUS" in r.stdout


def test_a_new_python_file_is_refused_before_inference_the_commit_hook_would_refuse_it(
    repo, tmp_path
):
    r = admit(
        repo, tmp_path / "o", "Scope: web/new_tool.py", extra=("--skip-capacity",)
    )
    assert r.returncode == 2 and "LANGUAGE_GATE" in r.stdout
    ok = admit(
        repo, tmp_path / "o2", "Scope: tests/test_new.py", extra=("--skip-capacity",)
    )
    assert ok.returncode == 0, ok.stdout


def test_a_dirty_admission_checkout_is_blind(repo, tmp_path):
    (repo / "web" / "f1.txt").write_text("tampered\n")
    r = admit(repo, tmp_path / "o", "Scope: web/f1.txt", extra=("--skip-capacity",))
    assert r.returncode == 2 and "not clean" in r.stdout


# ---- capacity: refused before inference, in seconds -----------------------------------


def test_7838_both_providers_429_is_refused_before_inference(repo, tmp_path, provider):
    _, url = provider
    _Provider.codes = {"google": 429, "minimax": 429}
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        LEGION_FAILOVER="1",
        HARNESS="gemini",
    )
    assert r.returncode == 75, r.stdout
    assert (
        "CAPACITY_EXHAUSTED" in r.stdout
        and "google=rate-limited" in r.stdout
        and "minimax=rate-limited" in r.stdout
    )
    assert "secret-detail" not in r.stdout + r.stderr, (
        "the provider body reached the public log"
    )
    rec = record(tmp_path / "o")
    assert rec["decision"] == "REFUSED_CAPACITY" and "provider" not in rec
    assert [s[2] for s in _Provider.seen] == [1, 1], "probes must be 1-token requests"


def test_gemini_429_selects_minimax_when_failover_is_allowed(repo, tmp_path, provider):
    _, url = provider
    _Provider.codes = {"google": 429}
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        LEGION_FAILOVER="1",
        HARNESS="gemini",
    )
    assert r.returncode == 0, r.stdout
    assert record(tmp_path / "o")["provider"] == "minimax"


def test_no_failover_means_no_second_provider(repo, tmp_path, provider):
    _, url = provider
    _Provider.codes = {"google": 429}
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        LEGION_FAILOVER="0",
        HARNESS="gemini",
    )
    assert r.returncode == 75
    assert [s[0] for s in _Provider.seen] == ["google"]


def test_an_unreachable_provider_is_transport_not_capacity(repo, tmp_path):
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        "http://127.0.0.1:9",
        HARNESS="gemini",
        LEGION_FAILOVER="0",
    )
    assert r.returncode == 75 and "google=transport" in r.stdout


def test_a_missing_key_is_not_reported_as_capacity(repo, tmp_path, provider):
    _, url = provider
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        HARNESS="gemini",
        LEGION_FAILOVER="0",
        GEMINI_API_KEY="",
    )
    assert r.returncode == 75 and "google=no-key" in r.stdout
    assert _Provider.seen == []


def test_the_key_never_reaches_stdout(repo, tmp_path, provider):
    _, url = provider
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        HARNESS="gemini",
        GEMINI_API_KEY="SUPERSECRET-123",
    )
    assert r.returncode == 0
    assert (
        "SUPERSECRET"
        not in r.stdout + r.stderr + (tmp_path / "o" / "admission.json").read_text()
    )
    assert _Provider.seen[0][3] == "Bearer SUPERSECRET-123"


# ---- positive control and end-to-end binding with the submit lane ----------------------


def test_admitted_scope_is_the_one_the_submit_lane_enforces(repo, tmp_path, provider):
    _, url = provider
    out = tmp_path / "o"
    r = admit(
        repo,
        out,
        "Fix it.\n**Scope:** `web/f1.txt`, `web/f2.txt`\n",
        url,
        HARNESS="gemini",
    )
    assert r.returncode == 0, r.stdout + r.stderr
    raw = (out / "scope.json").read_bytes()
    digest = (out / "scope.sha256").read_text().strip()
    assert hashlib.sha256(raw).hexdigest() == digest
    env = json.loads(raw)
    assert env["paths"] == ["web/f1.txt", "web/f2.txt"]
    assert "web/f1.txt" in (out / "contract.txt").read_text()
    base = env["base"]
    (tmp_path / "base").write_text(base + "\n")

    def submit(changes):
        for name in changes:
            (repo / name).write_text("agent\n")
        (tmp_path / "patch").write_text(git(repo, "diff", "--binary").stdout)
        git(repo, "checkout", "--", ".")
        res = subprocess.run(
            [
                sys.executable,
                str(APPLY),
                "--base-file",
                str(tmp_path / "base"),
                "--patch",
                str(tmp_path / "patch"),
                "--scope-file",
                str(out / "scope.json"),
                "--scope-sha256",
                digest,
            ],
            cwd=repo,
            capture_output=True,
            text=True,
        )
        git(repo, "reset", "-q", "--hard")
        git(repo, "checkout", "-q", "main")
        return res

    ok = submit(["web/f1.txt"])
    assert ok.returncode == 0, ok.stderr
    assert json.loads(ok.stdout)["changed_files"] == ["web/f1.txt"]
    bad = submit(["web/f1.txt", "web/f5.txt"])
    assert bad.returncode == 2 and "exceeds admitted scope" in bad.stderr


def test_github_output_carries_the_trusted_digest(repo, tmp_path, provider):
    _, url = provider
    gh = tmp_path / "gh_out"
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        HARNESS="gemini",
        GITHUB_OUTPUT=str(gh),
    )
    assert r.returncode == 0
    lines = dict(l.split("=", 1) for l in gh.read_text().splitlines())
    assert (
        lines["scope_sha256"] == (tmp_path / "o" / "scope.sha256").read_text().strip()
    )
    assert (
        hashlib.sha256(lines["scope_json"].encode()).hexdigest()
        == lines["scope_sha256"]
    )
    assert lines["provider"] == "google"


# ---- resilience: every way a provider can misbehave ends in a bounded, named verdict -------


def test_a_hanging_provider_is_cut_at_the_probe_timeout_and_the_next_lane_is_tried(
    repo, tmp_path, provider
):
    import time

    _, url = provider
    _Provider.delay = {"google": 5}
    t0 = time.monotonic()
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        HARNESS="gemini",
        LEGION_FAILOVER="1",
        LEGION_PROBE_TIMEOUT_S="1",
    )
    assert time.monotonic() - t0 < 4, "the probe waited past its bound"
    assert r.returncode == 0, r.stdout
    rec = record(tmp_path / "o")
    assert rec["probes"][0]["verdict"] == "transport" and rec["provider"] == "minimax"


@pytest.mark.parametrize(
    ("code", "verdict"),
    [
        (500, "unavailable"),
        (503, "unavailable"),
        (401, "authentication"),
        (403, "authentication"),
        (404, "model-unavailable"),
        (418, "http-418"),
    ],
)
def test_every_non_200_is_refused_with_its_own_class(
    repo, tmp_path, provider, code, verdict
):
    _, url = provider
    _Provider.codes = {"google": code}
    r = admit(
        repo,
        tmp_path / "o",
        "Scope: web/f1.txt",
        url,
        HARNESS="gemini",
        LEGION_FAILOVER="0",
    )
    assert r.returncode == 75 and f"google={verdict}" in r.stdout
    assert record(tmp_path / "o")["decision"] == "REFUSED_CAPACITY"


def test_the_refusal_record_is_left_for_the_sealed_debug_pack(repo, tmp_path):
    """A refused run still leaves admission.json: the evidence the encrypt step seals."""
    r = admit(repo, tmp_path / "o", "no scope here", extra=("--skip-capacity",))
    assert r.returncode == 2
    rec = record(tmp_path / "o")
    assert rec["decision"] == "REFUSED_SCOPE" and "SCOPE_UNDECLARED" in rec["reason"]


def test_claude_native_needs_no_probe_it_proves_its_provider_itself(
    repo, tmp_path, provider
):
    _, url = provider
    r = admit(repo, tmp_path / "o", "Scope: web/f1.txt", url, HARNESS="claude-code")
    assert r.returncode == 0 and _Provider.seen == []


# A new provider is data, not another branch in the scheduler.
def _auto_module():
    import importlib.util
    from importlib.machinery import SourceFileLoader

    loader = SourceFileLoader("legion_auto_test", str(ADMIT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _registry(
    path, provider, cls="free", price=0, models=("capable", "backup"), billing=None
):
    path.mkdir(exist_ok=True)
    header = (
        f'id="{provider}"\ndialect="openai"\n'
        f'base_url="https://{provider}.example"\n'
        'request_path="/v1/chat/completions"\n[auth]\nkind="bearer"\n'
        f'key_env="{provider.upper()}_API_KEY"\n'
    )
    if billing:
        header += f'\n[billing]\nkind="{billing}"\nperiod="monthly"\n'
    rows = "".join(
        f'\n[[models]]\nid="{m}"\nclass="{cls}"\n'
        f"price_in_per_mtok={price}\nprice_out_per_mtok={price}\n"
        "context_window=131072\n"
        for m in models
    )
    (path / f"{provider}.toml").write_text(header + rows)


def test_auto_excludes_unfunded_and_disabled(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "north")
    _registry(tmp_path, "south", "paid", 2)
    _registry(tmp_path, "west")
    env = {
        "NORTH_API_KEY": "n",
        "SOUTH_API_KEY": "s",
        "WEST_API_KEY": "w",
        "LEGION_DISABLED_PROVIDERS": "west",
    }
    routes = mod.auto_candidates(tmp_path, env)
    assert {r["provider"] for r in routes} == {"north"}
    assert routes[0]["base"] == "https://north.example/v1"
    env["LEGION_PAID_PROVIDERS"] = "south"  # stale flag is never spend authority
    assert {r["provider"] for r in mod.auto_candidates(tmp_path, env)} == {"north"}


def test_auto_rate_limit_skips_account_not_only_model(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "north")
    _registry(tmp_path, "south")
    env = {"NORTH_API_KEY": "n", "SOUTH_API_KEY": "s"}
    seen = []

    def probe(route, env):
        seen.append(route["provider"])
        return {
            "verdict": "rate-limited" if route["provider"] == "north" else "capacity"
        }

    selected, _ = mod.auto_select(mod.auto_candidates(tmp_path, env), env, probe)
    assert selected["provider"] == "south"
    assert seen == ["north", "south"]


def test_auto_new_provider_only_requires_registry(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "new")
    env = {"NEW_API_KEY": "n"}
    selected, _ = mod.auto_select(
        mod.auto_candidates(tmp_path, env), env, lambda r, e: {"verdict": "capacity"}
    )
    assert selected["provider"] == "new"


@pytest.mark.parametrize(
    "response,verdict",
    [
        (
            {
                "model": "backup",
                "choices": [
                    {
                        "message": {
                            "tool_calls": [
                                {
                                    "function": {
                                        "name": "legion_ready",
                                        "arguments": '{"ready":true}',
                                    }
                                }
                            ]
                        }
                    }
                ],
            },
            "capacity",
        ),
        (
            {"model": "other", "choices": [{"message": {"tool_calls": []}}]},
            "tool-or-model-unverified",
        ),
        ({"model": "backup", "choices": []}, "invalid-response"),
        (
            {"model": "backup", "choices": [{"message": {"content": "yes"}}]},
            "tool-or-model-unverified",
        ),
    ],
)
def test_auto_probe_requires_model_and_tool(tmp_path, response, verdict):
    from unittest import mock

    mod = _auto_module()
    _registry(tmp_path, "north")
    env = {"NORTH_API_KEY": "secret"}
    route = mod.auto_candidates(tmp_path, env)[0]
    with mock.patch("urllib.request.build_opener") as opener:
        reader = opener.return_value.open.return_value.__enter__.return_value
        reader.read.return_value = json.dumps(response).encode()
        assert mod.auto_probe(route, env)["verdict"] == verdict


def test_auto_launcher_binds_base_model_and_isolates_key(tmp_path):
    from unittest import mock

    mod = _auto_module()
    _registry(tmp_path, "north")
    env = {
        "NORTH_API_KEY": "n",
        "OTHER_API_KEY": "other",
        "ADMITTED_PROVIDER": "north",
        "ADMITTED_MODEL": "backup",
        "ADMITTED_KEY_ENV": "NORTH_API_KEY",
        "LEGION_SELECTED_KEY": "n",
        "RUNNER_TEMP": str(tmp_path),
        "PATH": "/usr/bin",
    }
    route = mod.auto_candidates(tmp_path, env)[0]
    record = {
        "decision": "ADMITTED",
        "route": route,
        "base": "exact",
        "paths": ["web/f0.txt"],
    }
    with (
        mock.patch("subprocess.check_output", return_value="exact\n"),
        mock.patch("subprocess.run") as run,
        mock.patch.object(mod, "verify_agent_scope") as scope_check,
    ):
        run.return_value.returncode = 0
        assert mod.auto_launch(tmp_path, record, "test", tmp_path, env) == 0
        scope_check.assert_called_once_with(["web/f0.txt"])
        assert run.call_args.kwargs["env"]["LEGION_SELECTED_KEY"] == "n"
        assert "OTHER_API_KEY" not in run.call_args.kwargs["env"]
        assert run.call_args.kwargs["timeout"] == mod.DEFAULT_LAUNCH_TIMEOUT_S
        config = (tmp_path / "legion-pi/models.json").read_text()
        assert '"apiKey": "$LEGION_SELECTED_KEY"' in config
        model = json.loads(config)["providers"]["estate-admitted"]["models"][0]
        assert model["contextWindow"] <= 32768
        assert model["maxTokens"] == 4096
    with pytest.raises(ValueError, match="admission mismatch"):
        mod.auto_launch(
            tmp_path, record, "test", tmp_path, dict(env, ADMITTED_MODEL="fake")
        )


def test_an_exhausted_account_is_not_reprobed_on_the_next_run(tmp_path):
    # Founder, 2026-11-19 21:46 (#8283): run 44619180014 retried Gemini and MiniMax unchanged
    # after both had 429'd. The cooldown written by one run is read by the next.
    mod = _auto_module()
    _registry(tmp_path, "north")
    _registry(tmp_path, "south")
    env = {"NORTH_API_KEY": "n", "SOUTH_API_KEY": "s"}
    cool = tmp_path / "cooldown.json"
    seen = []

    def probe(route, env):
        seen.append(route["provider"])
        return {
            "verdict": "rate-limited" if route["provider"] == "north" else "capacity"
        }

    routes = mod.auto_candidates(tmp_path, env)
    first = mod.load_cooldown(cool, 1000.0)
    mod.auto_select(routes, env, probe, cooldown=first, now=1000.0)
    mod.save_cooldown(cool, first, 1000.0)
    assert seen == ["north", "south"]

    seen.clear()
    second = mod.load_cooldown(cool, 1060.0)
    selected, observed = mod.auto_select(
        routes, env, probe, cooldown=second, now=1060.0
    )
    assert seen == ["south"]
    assert selected["provider"] == "south"
    assert observed[0] == {
        "provider": "north",
        "model": routes[0]["model"],
        "verdict": "cooling",
        "until": 1000 + mod.COOLDOWN_S["rate-limited"],
    }


def test_a_cooldown_expires_and_the_account_is_probed_again(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "north")
    env = {"NORTH_API_KEY": "n"}
    cool = tmp_path / "cooldown.json"
    mod.save_cooldown(cool, {"north": 2000.0}, 1000.0)
    assert mod.load_cooldown(cool, 1999.0) == {"north": 2000.0}
    assert mod.load_cooldown(cool, 2000.0) == {}
    seen = []
    selected, _ = mod.auto_select(
        mod.auto_candidates(tmp_path, env),
        env,
        lambda r, e: seen.append(r["provider"]) or {"verdict": "capacity"},
        cooldown=mod.load_cooldown(cool, 2001.0),
        now=2001.0,
    )
    assert seen == ["north"] and selected["provider"] == "north"


def test_an_unreadable_cooldown_file_cools_nothing(tmp_path):
    mod = _auto_module()
    cool = tmp_path / "cooldown.json"
    cool.write_text("{not json")
    assert mod.load_cooldown(cool, 0.0) == {}
    cool.write_text('["north"]')
    assert mod.load_cooldown(cool, 0.0) == {}
    assert mod.load_cooldown(None, 0.0) == {}


def test_paid_catalogue_route_refused_before_network_even_with_old_allowlist(tmp_path):
    from unittest import mock

    mod = _auto_module()
    _registry(tmp_path, "south", "paid", 2)
    env = {"SOUTH_API_KEY": "present", "LEGION_PAID_PROVIDERS": "south"}
    assert mod.auto_candidates(tmp_path, env) == []
    stale = dict(provider="south", model="capable", price_in=2, price_out=2)
    stale["class"] = "paid"
    seen = []

    def illicit_probe(route, unused):
        seen.append(route)
        return {"verdict": "capacity"}

    selected, observations = mod.auto_select([stale], env, illicit_probe)
    assert selected is None and seen == []
    assert observations[0]["verdict"] == "cost-unverified"
    with mock.patch("urllib.request.build_opener") as opener:
        assert mod.auto_probe(stale, env)["verdict"] == "cost-unverified"
        opener.assert_not_called()


def test_unpriced_or_falsely_free_record_cannot_probe_or_launch(tmp_path):
    from unittest import mock

    mod = _auto_module()
    env = {"NORTH_API_KEY": "present"}
    forged = dict(provider="north", model="capable", price_in=0, price_out=1)
    forged["class"] = "free"
    selected, observations = mod.auto_select([forged], env)
    assert selected is None and observations[0]["verdict"] == "cost-unverified"
    with mock.patch("urllib.request.build_opener") as opener:
        assert mod.auto_probe(forged, env)["verdict"] == "cost-unverified"
        opener.assert_not_called()
    with pytest.raises(ValueError, match="COST_UNVERIFIED"):
        mod.auto_launch(
            tmp_path,
            {"decision": "ADMITTED", "route": forged},
            "task",
            tmp_path,
            env,
        )


def test_remote_legacy_model_probe_is_refused_before_network():
    from unittest import mock

    mod = _auto_module()
    env = {
        "GEMINI_API_KEY": "secret",
        "LEGION_GOOGLE_BASE": "https://vendor.example/v1",
    }
    with (
        mock.patch.dict(os.environ, env),
        mock.patch("urllib.request.urlopen") as remote,
    ):
        result = mod.probe("google", "gemini-test")
    assert result["verdict"] == "cost-unverified"
    remote.assert_not_called()


def test_auto_agent_postflight_refuses_runaway_and_untracked_changes(repo, monkeypatch):
    """The untrusted worker cannot pass 1,070 files to a three-file submit."""
    mod = _auto_module()
    monkeypatch.chdir(repo)
    (repo / "web/f0.txt").write_text("authorised edit\n")
    mod.verify_agent_scope(["web/f0.txt"])
    with pytest.raises(ValueError, match="AGENT_SCOPE_ESCAPE: 1"):
        mod.verify_agent_scope(["web/f2.txt"])
    (repo / "web/rogue.txt").write_text("untracked escape\n")
    with pytest.raises(ValueError, match="AGENT_SCOPE_ESCAPE: 1"):
        mod.verify_agent_scope(["web/f0.txt"])
    git(repo, "add", "web/rogue.txt")
    with pytest.raises(ValueError, match="AGENT_SCOPE_ESCAPE: 1"):
        mod.verify_agent_scope(["web/f0.txt"])


def test_auto_agent_postflight_refuses_empty_patch(repo, monkeypatch):
    mod = _auto_module()
    monkeypatch.chdir(repo)
    with pytest.raises(ValueError, match="AGENT_EMPTY_PATCH"):
        mod.verify_agent_scope(["web/f0.txt"])
    with pytest.raises(ValueError, match="AGENT_SCOPE_EMPTY"):
        mod.verify_agent_scope([])


def test_a_launch_refusal_names_its_own_class_and_never_the_exception_text(
    repo, monkeypatch
):
    """Measured 2026-11-28, run 46137092198: `harness exit 2 launcher_refusals=1 files_changed=0`
    and the only line printed was `REFUSED: provider admission invalid`: many causes, one line."""
    mod = _auto_module()
    monkeypatch.chdir(repo)
    with pytest.raises(ValueError) as empty:
        mod.verify_agent_scope(["web/f0.txt"])
    assert mod.launch_refusal_class(empty.value) == "AGENT_EMPTY_PATCH"
    with pytest.raises(ValueError) as none:
        mod.verify_agent_scope([])
    assert mod.launch_refusal_class(none.value) == "AGENT_SCOPE_EMPTY"
    (repo / "web/f0.txt").write_text("authorised edit\n")
    with pytest.raises(ValueError) as escape:
        mod.verify_agent_scope(["web/f2.txt"])
    assert mod.launch_refusal_class(escape.value) == "AGENT_SCOPE_ESCAPE"
    assert (
        mod.launch_refusal_class(ValueError("COST_UNVERIFIED: paid"))
        == "COST_UNVERIFIED"
    )
    mismatch = ValueError("provider admission mismatch")
    assert mod.launch_refusal_class(mismatch) == "ADMISSION_MISMATCH"
    base = ValueError("provider admission base mismatch")
    assert mod.launch_refusal_class(base) == "ADMISSION_BASE_MISMATCH"
    absent = ValueError("provider not admitted")
    assert mod.launch_refusal_class(absent) == "PROVIDER_NOT_ADMITTED"
    # Unknown is named unknown, and a worker's words or a key never reach the line.
    leaked = mod.launch_refusal_class(ValueError("sk-secret said the model"))
    assert leaked == "UNCLASSIFIED_VALUEERROR"
    assert (
        mod.launch_refusal_class(KeyError("NORTH_API_KEY")) == "UNCLASSIFIED_KEYERROR"
    )
    assert mod.launch_refusal_class(OSError("pi: not found")) == "UNCLASSIFIED_OSERROR"
    tokens = [token for _, token in mod.LAUNCH_REFUSALS]
    assert all(token.replace("_", "").isalpha() and token.isupper() for token in tokens)


# -- fitness gate (founder 2026-11-27: "know well ahead of time at the point of admission") --------


def _fit(
    tmp_path,
    provider,
    model,
    verdict="FIT",
    reason="test-passes",
    hours=6,
    ctx=32768,
    mx=4096,
):
    import time as _t

    led = tmp_path / "fitness"
    led.mkdir(exist_ok=True)
    exp = _t.strftime("%Y-%m-%dT%H:%M:%SZ", _t.gmtime(_t.time() + hours * 3600))
    (led / f"{provider}-{model.replace('/', '_')}.json").write_text(
        json.dumps(
            {
                "schema": "estate.lane-fitness.v1",
                "provider": provider,
                "model": model,
                "verdict": verdict,
                "reason": reason,
                "context_window": ctx,
                "max_tokens": mx,
                "expires_at": exp,
            }
        )
    )
    return led


def _route(provider="north", model="m", context=1_000_000):
    return {"provider": provider, "model": model, "context": context}


def test_a_lane_with_no_fitness_record_is_refused_not_assumed(tmp_path):
    import time as _t

    mod = _auto_module()
    kept, refused = mod.fitness_filter([_route()], tmp_path / "absent", _t.time())
    assert kept == [] and refused[0]["verdict"] == "no-fitness-record"
    kept, refused = mod.fitness_filter([_route()], None, _t.time())
    assert kept == [] and refused[0]["verdict"] == "no-fitness-record"


def test_the_measured_dead_lane_is_refused_before_inference(tmp_path):
    # MEASURED 2026-11-27: nemotron-3.5-lightning:free answered every probe, failed every mission.
    import time as _t

    mod = _auto_module()
    led = _fit(
        tmp_path,
        "openrouter",
        "nvidia/nemotron-3.5-lightning:free",
        "UNFIT",
        "empty-patch",
    )
    kept, refused = mod.fitness_filter(
        [_route("openrouter", "nvidia/nemotron-3.5-lightning:free")], led, _t.time()
    )
    assert kept == [] and refused[0]["verdict"] == "unfit:empty-patch"


def test_a_fresh_fit_record_at_launch_settings_admits(tmp_path):
    import time as _t

    mod = _auto_module()
    led = _fit(tmp_path, "north", "m")
    kept, refused = mod.fitness_filter([_route()], led, _t.time())
    assert kept == [_route()] and refused == []


def test_an_expired_fit_record_is_refused(tmp_path):
    import time as _t

    mod = _auto_module()
    led = _fit(tmp_path, "north", "m", hours=-1)
    kept, refused = mod.fitness_filter([_route()], led, _t.time())
    assert kept == [] and refused[0]["verdict"] == "fitness-expired"


def test_fitness_measured_under_other_settings_is_not_evidence(tmp_path):
    # Fit at 131k is no evidence for the 32k launch window the worker actually gets.
    import time as _t

    mod = _auto_module()
    led = _fit(tmp_path, "north", "m", ctx=131072)
    kept, refused = mod.fitness_filter([_route()], led, _t.time())
    assert kept == [] and refused[0]["verdict"] == "measured-under-other-settings"


# -- end to end through main(): no provider is contacted for an unfit lane (idp#3525) ----------
# The checks above judge fitness_filter alone. These run bin/legion-admit --harness auto as the
# worker does, with no secret and no network: GROQ_API_KEY is a dummy so the registry's free groq
# routes are candidates, and HTTPS_PROXY points at a local trap that counts and drops every
# connection, so a probe is an observed attempt at inference, never a real request.
# The checks live in tests/legion_fitness_gate.py, standard library only, because Greenlane's
# judge runs that file as the Optimus measure with a bare python3 that has no pytest.


def _gate_module():
    import importlib.util
    from importlib.machinery import SourceFileLoader

    loader = SourceFileLoader(
        "legion_fitness_gate", str(ROOT / "tests/legion_fitness_gate.py")
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


@pytest.mark.parametrize(
    "check",
    [
        "check_no_record_refused",
        "check_unfit_record_refused",
        "check_fit_record_reaches_probe",
    ],
)
def test_e2e_fitness_gate_before_any_provider_is_contacted(check, tmp_path):
    assert getattr(_gate_module(), check)(tmp_path) == ""


def test_the_measure_needs_no_pytest_and_reads_1():
    # -I drops user site-packages, as the judge's bare python3 has none: the measure must run
    # there and print a reading, or Greenlane reads UNKNOWN for a gate that holds (b6407).
    r = subprocess.run(
        [sys.executable, "-I", str(ROOT / "tests/legion_fitness_gate.py")],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert r.returncode == 0, r.stderr
    assert (
        r.stdout.strip().splitlines()[-1] == "optimus.legion.fitness_gate_enforced=1"
    ), r.stderr


def test_8283_a_declared_subscription_is_admitted_without_zero_catalogue_cost(tmp_path):
    """#8283: the founder's MiniMax lane is paid by subscription, not per token.

    Class "paid" and a real catalogue price are the facts on the vendor route; the
    registry's [billing] block is the declaration that a probe costs nothing extra.
    Before this test the zero-price boundary refused the lane with
    "cost-unverified" and no capacity was ever admitted.
    """
    mod = _auto_module()
    _registry(
        tmp_path, "mini", "paid", 2, models=("MiniMax-M3",), billing="subscription"
    )
    env = {"MINI_API_KEY": "present"}

    routes = mod.auto_candidates(tmp_path, env)
    assert [r["provider"] for r in routes] == ["mini"]
    assert routes[0]["billing"] == "subscription"
    assert mod.admissible_cost(routes[0]) is True

    seen = []

    def probe(route, _env):
        seen.append(route["provider"])
        return {"verdict": "capacity"}

    selected, _ = mod.auto_select(routes, env, probe)
    assert selected is not None and seen == ["mini"]


def test_8283_undeclared_unknown_or_forged_billing_is_still_refused(tmp_path):
    """The falsifier for the boundary: only a registry file that declares
    subscription, at the exact bytes the route was built from, is admissible.

    - no [billing] block: metered (the historical default);
    - an unknown kind: metered, never upgraded;
    - a route that merely *claims* subscription with no matching registry: refused.
    """
    from unittest import mock

    mod = _auto_module()
    _registry(tmp_path, "south", "paid", 2)
    _registry(tmp_path, "east", "paid", 2, billing="prepaid-credits")
    env = {"SOUTH_API_KEY": "s", "EAST_API_KEY": "e"}
    assert mod.auto_candidates(tmp_path, env) == []

    for provider in ("south", "east"):
        forged = {
            "provider": provider,
            "model": "capable",
            "class": "paid",
            "price_in": 2,
            "price_out": 2,
            "billing": "subscription",
        }
        assert mod.admissible_cost(forged) is False
        selected, observations = mod.auto_select(
            [forged], env, lambda r, e: {"verdict": "capacity"}
        )
        assert selected is None and observations[0]["verdict"] == "cost-unverified"
        with mock.patch("urllib.request.build_opener") as opener:
            assert mod.auto_probe(forged, env)["verdict"] == "cost-unverified"
            opener.assert_not_called()
        with pytest.raises(ValueError, match="COST_UNVERIFIED"):
            mod.auto_launch(
                tmp_path, {"decision": "ADMITTED", "route": forged}, "t", tmp_path, env
            )


def test_8283_the_lane_probe_follows_the_registry_not_a_flag(tmp_path, monkeypatch):
    """probe() used to refuse every non-loopback lane outright. It now reaches the
    network only for a lane whose registry declares subscription, and a stale
    LEGION_PAID_PROVIDERS cannot widen that."""
    from unittest import mock

    mod = _auto_module()
    _registry(tmp_path, "minimax", "paid", 2, billing="subscription")
    monkeypatch.setattr(mod, "REGISTRY", tmp_path)
    env = {
        "MINIMAX_API_KEY": "present",
        "LEGION_MINIMAX_BASE": "https://api.minimax.io/v1",
        "LEGION_PAID_PROVIDERS": "google,minimax",
    }
    with (
        mock.patch.dict(os.environ, env),
        mock.patch("urllib.request.urlopen") as remote,
    ):
        remote.side_effect = OSError("no network in this falsifier")
        assert mod.probe("minimax", "MiniMax-M3")["verdict"] == "transport"
        assert remote.call_count == 1
        # The same lane with the declaration removed is refused again, before the
        # network, and the stale allowlist changes nothing.
        _registry(tmp_path, "minimax", "paid", 2)
        assert mod.probe("minimax", "MiniMax-M3")["verdict"] == "cost-unverified"
        assert remote.call_count == 1


def test_an_unrouted_admission_record_is_named_not_a_traceback(repo, tmp_path):
    """Measured 2026-11-28 while writing the registered reading: an admission record with no
    route made admissible_cost(None) raise AttributeError, which was outside the launcher's
    except tuple, so the run ended on a traceback and the executor saw a crash where a refusal
    belonged (harness exit 2, launcher_refusals=1, no class named)."""
    mod = _auto_module()
    with pytest.raises(ValueError) as unrouted:
        mod.auto_launch(mod.REGISTRY, {"decision": "REFUSED"}, "task", tmp_path, {})
    assert "record has no route" in str(unrouted.value)
    assert mod.launch_refusal_class(unrouted.value) == "RECORD_UNROUTED"


def test_predispatch_mints_decision_id_and_matches_debugging_pack(repo, tmp_path):
    """Pre-dispatch brain binds decision_id and deterministic debugging-pack remedy before inference."""
    out = tmp_path / "o"
    mission = (
        "CI failed with: REFUSED: no live claim covers web/f1.txt\nScope: web/f1.txt\n"
    )
    r = admit(repo, out, mission, extra=("--skip-capacity",))
    assert r.returncode == 0, r.stdout + r.stderr
    rec = record(out)
    assert rec["decision_id"].startswith("DEC-")
    assert len(rec["decision_id"]) == 20
    assert rec["matched_debug_pack"] is not None
    assert rec["matched_debug_pack"]["id"] == "DBG-004"
    txt = (out / "contract.txt").read_text()
    assert f"BEAST_DECISION_ID: {rec['decision_id']}" in txt
    assert "MATCHED_DEBUG_PACK: DBG-004" in txt
    assert "ZERO-DISCRETION BINARY SCHEMA" in txt


def test_binary_schema_grader_rejects_prose_blockers_and_out_of_scope():
    """Off-schema prose, blocker excuses, and out-of-closure outputs are rejected fail-closed."""
    mod = _auto_module()
    dec_id = "DEC-0123456789abcdef"
    allowed = ["web/f1.txt"]

    for bad in (
        "",
        "I analyzed the issue and suggest...",
        "BLOCKER: needs your seal to proceed",
        json.dumps(
            {
                "decision_id": dec_id,
                "status": "PATCH_APPLIED",
                "touched_files": ["web/f2.txt"],
                "diff_sha256": "a" * 64,
                "falsifier_rc": 0,
            }
        ),
        json.dumps(
            {
                "decision_id": dec_id,
                "status": "PATCH_APPLIED",
                "touched_files": ["web/f1.txt"],
                "diff_sha256": "short",
                "falsifier_rc": 0,
            }
        ),
        json.dumps(
            {
                "decision_id": dec_id,
                "status": "PATCH_APPLIED",
                "touched_files": ["web/f1.txt"],
                "diff_sha256": "a" * 64,
                "falsifier_rc": 1,
            }
        ),
    ):
        with pytest.raises(ValueError, match="OFF_SCHEMA_WORKER_OUTPUT"):
            mod.grade_worker_output(bad, dec_id, allowed)

    good = json.dumps(
        {
            "decision_id": dec_id,
            "status": "PATCH_APPLIED",
            "touched_files": ["web/f1.txt"],
            "diff_sha256": "b" * 64,
            "falsifier_rc": 0,
        }
    )
    parsed = mod.grade_worker_output(good, dec_id, allowed)
    assert parsed["decision_id"] == dec_id and parsed["touched_files"] == allowed


def test_pi_minimax_402_falls_back_to_fit_route_when_fitness_dir_has_one(
    repo, tmp_path, provider, monkeypatch
):
    """Measured 2026-11-29 (runs 46231714796/46231713125/46231711445): HARNESS=pi
    refused with CAPACITY_EXHAUSTED (minimax=http-402) even when --fitness-dir already
    carried a fresh FIT route. With a FIT route, pi falls back cleanly; with no FIT
    route, pi still fails closed with exit 75."""
    _, url = provider
    _Provider.codes = {"minimax": 402}

    # 1. Known-bad: minimax=402 and empty fitness dir -> still refused exit 75.
    empty_fit = tmp_path / "empty-fit"
    empty_fit.mkdir()
    r_bad = admit(
        repo,
        tmp_path / "out_bad",
        "Scope: web/f1.txt",
        url,
        HARNESS="pi",
        extra=("--fitness-dir", str(empty_fit)),
    )
    assert r_bad.returncode == 75, r_bad.stdout + r_bad.stderr
    assert "minimax=http-402" in r_bad.stdout

    # 2. Known-good: minimax=402, but a fresh FIT route exists in fitness_dir ->
    # fallback selects that FIT route and admits (exit 0) instead of dying.
    mod = _auto_module()
    fit_dir = _fit(tmp_path, "openrouter", "nvidia/nemotron-3.5-lightning:free")
    good_route = {
        "provider": "openrouter",
        "model": "nvidia/nemotron-3.5-lightning:free",
        "base": f"{url}/openrouter",
        "key_env": "OPENROUTER_API_KEY",
        "context": 1_000_000,
        "class": "free",
        "price_in": 0,
        "price_out": 0,
        "billing": "metered",
    }
    monkeypatch.setattr(mod, "auto_candidates", lambda _reg, _env: [good_route])
    monkeypatch.setattr(
        mod,
        "auto_select",
        lambda routes, _env, cooldown=None, now=None: (
            (routes[0], [{"provider": routes[0]["provider"], "verdict": "capacity"}])
            if routes
            else (None, [])
        ),
    )
    # This synthetic routing test is independent of the real quarantine ledger.
    monkeypatch.setattr(mod, "quarantined", lambda *_args: None)
    chosen, fb_probes, fb_unfit = mod.pi_fitness_fallback(
        mod.REGISTRY,
        {"OPENROUTER_API_KEY": "k"},
        fit_dir,
        None,
        now=__import__("time").time(),
    )
    assert chosen is not None, f"expected FIT fallback route, unfit={fb_unfit}"
    assert chosen["provider"] == "openrouter"
    assert fb_probes and fb_probes[0]["verdict"] == "capacity"


def test_auto_launch_timeout_is_600s_default_and_classified_as_agent_timeout(
    tmp_path, monkeypatch
):
    """Measured 2026-11-29 (run 46231513944): a working agent with 2 in-scope files
    changed was killed at 241s by hardcoded timeout=240 with an unclassified traceback.
    Default launch timeout must be >=600s, env-configurable, and classify TimeoutExpired
    as AGENT_TIMEOUT."""
    mod = _auto_module()
    assert mod.DEFAULT_LAUNCH_TIMEOUT_S >= 600
    assert mod.launch_timeout_s({"LEGION_LAUNCH_TIMEOUT_S": "420"}) == 420
    assert (
        mod.launch_timeout_s({"LEGION_LAUNCH_TIMEOUT_S": "invalid"})
        == mod.DEFAULT_LAUNCH_TIMEOUT_S
    )

    err = ValueError("REFUSED: AGENT_TIMEOUT: harness exceeded 600s launch timeout")
    assert mod.launch_refusal_class(err) == "AGENT_TIMEOUT"

    # Verify auto_launch converts subprocess.TimeoutExpired into ValueError(AGENT_TIMEOUT)
    reg = tmp_path / "providers"
    reg.mkdir()
    reg_file = reg / "openrouter.toml"
    reg_file.write_text(
        'id = "openrouter"\ndialect = "openai"\n'
        'base_url = "https://openrouter.ai/api/v1"\n'
        'request_path = "/chat/completions"\n'
        '[auth]\nkind = "bearer"\nkey_env = "OPENROUTER_API_KEY"\n'
        '[[models]]\nid = "m-free"\nclass = "free"\n'
        "price_in_per_mtok = 0\nprice_out_per_mtok = 0\n"
        "context_window = 131072\n",
        encoding="utf-8",
    )
    route = {
        "provider": "openrouter",
        "model": "m-free",
        "base": "https://openrouter.ai/api/v1",
        "key_env": "OPENROUTER_API_KEY",
        "context": 131072,
        "class": "free",
        "price_in": 0,
        "price_out": 0,
        "billing": "metered",
        "registry": str(reg_file),
        "registry_sha256": hashlib.sha256(reg_file.read_bytes()).hexdigest(),
    }
    monkeypatch.setattr(mod, "auto_candidates", lambda _d, _e: [route])
    monkeypatch.setattr(mod.subprocess, "check_output", lambda *a, **k: "abc123\n")

    seen_timeout = {}

    def _boom(*args, **kwargs):
        seen_timeout["val"] = kwargs.get("timeout")
        raise subprocess.TimeoutExpired(cmd="pi", timeout=kwargs.get("timeout", 0))

    monkeypatch.setattr(mod.subprocess, "run", _boom)
    runner_tmp = tmp_path / "rt"
    runner_tmp.mkdir()
    rec = {
        "decision": "ADMITTED",
        "base": "abc123",
        "paths": ["web/f1.txt"],
        "route": route,
    }
    env = {
        "RUNNER_TEMP": str(runner_tmp),
        "ADMITTED_KEY_ENV": "OPENROUTER_API_KEY",
        "LEGION_SELECTED_KEY": "tok",
        "ADMITTED_PROVIDER": "openrouter",
        "ADMITTED_MODEL": "m-free",
        "LEGION_LAUNCH_TIMEOUT_S": "615",
    }
    with pytest.raises(ValueError) as exc_info:
        mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env)
    assert seen_timeout["val"] == 615
    assert mod.launch_refusal_class(exc_info.value) == "AGENT_TIMEOUT"


# ---- #7775 Slice A: shift-left SHIP-CONTRACT + auto backup failover -----------------


def test_8925_unregistered_ship_contract_is_refused_before_inference(
    repo, tmp_path, provider
):
    """Measured 2026-12-02 (run 46882033693, #8925): admit, agent, and firewall all
    passed, then submit-lane failed in claim-gate on unregistered SHIP-CONTRACT
    identifiers. Shift-left admission must refuse before any provider is probed."""
    _, url = provider
    mission = (
        "[LEGION] enforce default-deny Rego admission\n"
        "Scope: web/f1.txt\n\n"
        "SHIP-CONTRACT\n"
        'accept: GET https://raw.githubusercontent.com/chidionyema/idp/main/web/f1.txt expect 200 contains "1" within 30m\n'
        "optimus: estate.admission_falsifier_cases_admitted baseline=UNKNOWN target=1\n"
        "failure-classes: guard-fails-open-unnoticed\n"
        "debug-pack: DBG-999\n"
    )
    r = admit(repo, tmp_path / "o", mission, url)
    assert r.returncode == 2, r.stdout + r.stderr
    assert "SHIP_CONTRACT" in r.stdout
    assert "estate.admission_falsifier_cases_admitted" in r.stdout
    assert "guard-fails-open-unnoticed" in r.stdout
    assert "DBG-999" in r.stdout
    assert record(tmp_path / "o")["decision"] == "REFUSED_SHIP_CONTRACT"
    assert _Provider.seen == [], (
        "provider probed for a mission whose SHIP-CONTRACT claim-gate will refuse"
    )


def test_ship_contract_allows_new_registry_entries_when_catalog_files_are_in_scope(
    repo, tmp_path, provider
):
    """A mission whose Scope explicitly modifies catalog/optimus-metrics.json,
    catalog/issue-classes.json, or docs/debugging-packs.json is allowed to declare
    the new entry it is about to register, without false refusal."""
    (repo / "catalog").mkdir(parents=True)
    (repo / "docs").mkdir(parents=True)
    (repo / "catalog" / "optimus-metrics.json").write_text('{"metrics":[]}\n')
    (repo / "catalog" / "issue-classes.json").write_text('{"classes":[]}\n')
    (repo / "docs" / "debugging-packs.json").write_text('{"packs":[]}\n')
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "add catalogs")
    _, url = provider
    mission = (
        "[LEGION] register new metric/class/pack\n"
        "Scope: catalog/optimus-metrics.json catalog/issue-classes.json\n\n"
        "SHIP-CONTRACT\n"
        'accept: GET https://raw.githubusercontent.com/chidionyema/idp/main/catalog/optimus-metrics.json expect 200 contains "metrics" within 30m\n'
        "optimus: estate.new_pending_metric baseline=UNKNOWN target=1\n"
        "failure-classes: new-pending-class\n"
        "debug-pack: DBG-001\n"
    )
    r = admit(repo, tmp_path / "o", mission, url, extra=("--skip-capacity",))
    assert r.returncode == 0, r.stdout + r.stderr
    assert record(tmp_path / "o")["decision"] == "ADMITTED"


def test_ship_contract_with_registered_entries_is_admitted(repo, tmp_path, provider):
    _, url = provider
    mission = (
        "[LEGION] registered ship contract positive control\n"
        "Scope: web/f1.txt\n\n"
        "SHIP-CONTRACT\n"
        'accept: GET https://raw.githubusercontent.com/chidionyema/idp/main/web/f1.txt expect 200 contains "1" within 30m\n'
        "optimus: estate.platform_dirs_never_applied baseline=UNKNOWN target=0\n"
        "failure-classes: gate-blocks-its-own-repair\n"
        "debug-pack: DBG-001\n"
    )
    r = admit(repo, tmp_path / "o", mission, url, extra=("--skip-capacity",))
    assert r.returncode == 0, r.stdout + r.stderr
    assert record(tmp_path / "o")["decision"] == "ADMITTED"


def test_auto_failover_selects_distinct_provider_backup_and_recovers_on_timeout(
    tmp_path, monkeypatch
):
    """Measured 2026-12-02 (run 46895650103, #8936): auto selected one provider with
    ADMITTED_FALLBACK=0 and died after 601s with 0 files changed. With failover enabled,
    auto must admit a distinct-provider FIT backup route and recover cleanly on timeout."""
    mod = _auto_module()
    reg = tmp_path / "providers"
    reg.mkdir()
    r1_file = reg / "openrouter.toml"
    r1_file.write_text(
        'id = "openrouter"\ndialect = "openai"\n'
        'base_url = "https://openrouter.ai/api/v1"\n'
        'request_path = "/chat/completions"\n'
        '[auth]\nkind = "bearer"\nkey_env = "OPENROUTER_API_KEY"\n'
        '[[models]]\nid = "m-free"\nclass = "free"\n'
        "price_in_per_mtok = 0\nprice_out_per_mtok = 0\n"
        "context_window = 131072\n",
        encoding="utf-8",
    )
    r2_file = reg / "minimax.toml"
    r2_file.write_text(
        'id = "minimax"\ndialect = "openai"\n'
        'base_url = "https://api.minimax.io/v1"\n'
        'request_path = "/chat/completions"\n'
        '[auth]\nkind = "bearer"\nkey_env = "MINIMAX_API_KEY"\n'
        '[billing]\nkind = "subscription"\n'
        '[[models]]\nid = "MiniMax-M3.1-Flash"\nclass = "paid"\n'
        "price_in_per_mtok = 0.15\nprice_out_per_mtok = 0.60\n"
        "context_window = 1000000\n",
        encoding="utf-8",
    )
    env = {"OPENROUTER_API_KEY": "or-k", "MINIMAX_API_KEY": "mm-k"}
    routes = mod.auto_candidates(reg, env)
    assert len(routes) == 2

    def _always_cap(route, _env):
        return {
            "provider": route["provider"],
            "model": route["model"],
            "verdict": "capacity",
        }

    primary, backup, probes = mod.auto_select_with_backup(
        routes, env, probe_fn=_always_cap, failover=True
    )
    assert primary is not None and backup is not None
    assert primary["provider"] != backup["provider"]
    assert len(probes) == 2

    # Now verify auto_launch fails over from primary timeout (0 files changed) to backup.
    monkeypatch.setattr(mod, "auto_candidates", lambda _d, _e: routes)
    monkeypatch.setattr(mod.subprocess, "check_output", lambda *a, **k: "abc123\n")
    monkeypatch.setattr(mod, "verify_agent_scope", lambda paths: None)

    models_tried = []

    class _Proc:
        def __init__(self, rc):
            self.returncode = rc

    def _run(argv, **kwargs):
        if list(argv[:2]) in (["git", "diff"], ["git", "ls-files"]):
            return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")
        m_idx = argv.index("--model") + 1
        models_tried.append(argv[m_idx])
        if len(models_tried) == 1:
            raise subprocess.TimeoutExpired(cmd="pi", timeout=600)
        return _Proc(0)

    monkeypatch.setattr(mod.subprocess, "run", _run)
    runner_tmp = tmp_path / "rt"
    runner_tmp.mkdir()
    rec = {
        "decision": "ADMITTED",
        "base": "abc123",
        "paths": ["web/f1.txt"],
        "route": primary,
        "fallback_route": backup,
    }
    launch_env = {
        "RUNNER_TEMP": str(runner_tmp),
        "ADMITTED_KEY_ENV": primary["key_env"],
        "LEGION_SELECTED_KEY": "or-k",
        "ADMITTED_PROVIDER": primary["provider"],
        "ADMITTED_MODEL": primary["model"],
        "ADMITTED_FALLBACK_KEY_ENV": backup["key_env"],
        "LEGION_FALLBACK_KEY": "mm-k",
        "ADMITTED_FALLBACK_PROVIDER": backup["provider"],
        "ADMITTED_FALLBACK_MODEL": backup["model"],
    }
    rc = mod.auto_launch(reg, rec, "do task", tmp_path / "sess", launch_env)
    assert rc == 0
    assert models_tried == [primary["model"], backup["model"]]


def _two_route_launch(tmp_path, monkeypatch, *, with_fallback_key=True):
    """Two distinct-provider FIT routes, a stubbed harness, and a clean tree."""
    mod = _auto_module()
    reg = tmp_path / "providers"
    reg.mkdir()
    (reg / "openrouter.toml").write_text(
        'id = "openrouter"\ndialect = "openai"\n'
        'base_url = "https://openrouter.ai/api/v1"\n'
        'request_path = "/chat/completions"\n'
        '[auth]\nkind = "bearer"\nkey_env = "OPENROUTER_API_KEY"\n'
        '[[models]]\nid = "m-free"\nclass = "free"\n'
        "price_in_per_mtok = 0\nprice_out_per_mtok = 0\n"
        "context_window = 131072\n",
        encoding="utf-8",
    )
    (reg / "minimax.toml").write_text(
        'id = "minimax"\ndialect = "openai"\n'
        'base_url = "https://api.minimax.io/v1"\n'
        'request_path = "/chat/completions"\n'
        '[auth]\nkind = "bearer"\nkey_env = "MINIMAX_API_KEY"\n'
        '[billing]\nkind = "subscription"\n'
        '[[models]]\nid = "MiniMax-M3.1-Flash"\nclass = "paid"\n'
        "price_in_per_mtok = 0.15\nprice_out_per_mtok = 0.60\n"
        "context_window = 1000000\n",
        encoding="utf-8",
    )
    env = {"OPENROUTER_API_KEY": "or-k", "MINIMAX_API_KEY": "mm-k"}
    routes = mod.auto_candidates(reg, env)
    primary, backup, _ = mod.auto_select_with_backup(
        routes,
        env,
        probe_fn=lambda r, _e: {
            "provider": r["provider"],
            "model": r["model"],
            "verdict": "capacity",
        },
        failover=True,
    )
    monkeypatch.setattr(mod, "auto_candidates", lambda _d, _e: routes)
    monkeypatch.setattr(mod.subprocess, "check_output", lambda *a, **k: "abc123\n")
    tried = []

    class _Proc:
        returncode = 0

    def _run(argv, **kwargs):
        if list(argv[:2]) in (["git", "diff"], ["git", "ls-files"]):
            return subprocess.CompletedProcess(argv, 0, stdout=b"", stderr=b"")
        tried.append(argv[argv.index("--model") + 1])
        return _Proc()

    monkeypatch.setattr(mod.subprocess, "run", _run)
    runner_tmp = tmp_path / "rt"
    runner_tmp.mkdir()
    rec = {
        "decision": "ADMITTED",
        "base": "abc123",
        "paths": ["web/f1.txt"],
        "route": primary,
        "fallback_route": backup,
    }
    launch_env = {
        "RUNNER_TEMP": str(runner_tmp),
        "ADMITTED_KEY_ENV": primary["key_env"],
        "LEGION_SELECTED_KEY": "or-k",
        "ADMITTED_PROVIDER": primary["provider"],
        "ADMITTED_MODEL": primary["model"],
        "ADMITTED_FALLBACK_KEY_ENV": backup["key_env"],
        "ADMITTED_FALLBACK_PROVIDER": backup["provider"],
        "ADMITTED_FALLBACK_MODEL": backup["model"],
    }
    if with_fallback_key:
        launch_env["LEGION_FALLBACK_KEY"] = "mm-k"
    return mod, reg, rec, launch_env, primary, backup, tried


def _scope_verdicts(mod, monkeypatch, verdicts):
    """verify_agent_scope raises each queued refusal in turn; None means it passes."""
    queue = list(verdicts)

    def _verify(_paths):
        v = queue.pop(0)
        if v:
            raise ValueError(v)

    monkeypatch.setattr(mod, "verify_agent_scope", _verify)


def test_a_worker_that_exits_zero_with_an_empty_patch_fails_over(tmp_path, monkeypatch):
    """Run 47055835238 (#8283): the admitted worker ran 444 s, wrote nothing, and the launcher
    refused AGENT_EMPTY_PATCH; the clean tree was safe to retry but no second route was tried."""
    mod, reg, rec, env, primary, backup, tried = _two_route_launch(
        tmp_path, monkeypatch
    )
    _scope_verdicts(mod, monkeypatch, ["REFUSED: AGENT_EMPTY_PATCH", None])
    assert mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env) == 0
    assert tried == [primary["model"], backup["model"]]


def test_a_second_worker_that_is_also_empty_is_still_refused(tmp_path, monkeypatch):
    """Failover is one retry, not a loop: the honest verdict is still the refusal."""
    mod, reg, rec, env, primary, backup, tried = _two_route_launch(
        tmp_path, monkeypatch
    )
    _scope_verdicts(
        mod, monkeypatch, ["REFUSED: AGENT_EMPTY_PATCH", "REFUSED: AGENT_EMPTY_PATCH"]
    )
    with pytest.raises(ValueError, match="AGENT_EMPTY_PATCH"):
        mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env)
    assert tried == [primary["model"], backup["model"]]


def test_an_empty_patch_with_no_admitted_fallback_is_refused_as_before(
    tmp_path, monkeypatch
):
    mod, reg, rec, env, primary, _backup, tried = _two_route_launch(
        tmp_path, monkeypatch, with_fallback_key=False
    )
    _scope_verdicts(mod, monkeypatch, ["REFUSED: AGENT_EMPTY_PATCH"])
    with pytest.raises(ValueError, match="AGENT_EMPTY_PATCH"):
        mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env)
    assert tried == [primary["model"]]


def test_a_scope_escape_never_reaches_a_second_provider(tmp_path, monkeypatch):
    mod, reg, rec, env, primary, _backup, tried = _two_route_launch(
        tmp_path, monkeypatch
    )
    _scope_verdicts(mod, monkeypatch, ["REFUSED: AGENT_SCOPE_ESCAPE: 1 file(s)"])
    with pytest.raises(ValueError, match="AGENT_SCOPE_ESCAPE"):
        mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env)
    assert tried == [primary["model"]]


def test_an_empty_patch_on_a_dirty_tree_is_not_retried(tmp_path, monkeypatch):
    """A tree the first worker touched must never be inherited by the second."""
    mod, reg, rec, env, primary, _backup, tried = _two_route_launch(
        tmp_path, monkeypatch
    )
    _scope_verdicts(mod, monkeypatch, ["REFUSED: AGENT_EMPTY_PATCH"])
    monkeypatch.setattr(mod, "_working_tree_dirty", lambda: True)
    with pytest.raises(ValueError, match="AGENT_EMPTY_PATCH"):
        mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env)
    assert tried == [primary["model"]]


def test_a_named_provider_is_the_only_route_admitted(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "zai", cls="paid", price=1, billing="subscription")
    _registry(tmp_path, "north")
    env = {"ZAI_API_KEY": "z", "NORTH_API_KEY": "n"}
    routes = mod.select_named(mod.auto_candidates(tmp_path, env), "zai", "backup")
    assert [(r["provider"], r["model"]) for r in routes] == [("zai", "backup")]
    selected, _ = mod.auto_select(routes, env, lambda r, e: {"verdict": "capacity"})
    assert selected["provider"] == "zai"


def test_a_named_provider_cannot_widen_what_the_registry_admits(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "zai", cls="paid", price=1)
    env = {"ZAI_API_KEY": "z"}
    candidates = mod.auto_candidates(tmp_path, env)
    assert candidates == []
    assert mod.select_named(candidates, "zai") == []
    assert mod.select_named(candidates, "ghost") == []


def test_no_name_leaves_the_candidates_untouched(tmp_path):
    mod = _auto_module()
    _registry(tmp_path, "north")
    env = {"NORTH_API_KEY": "n"}
    routes = mod.auto_candidates(tmp_path, env)
    assert mod.select_named(routes, "") == routes


def test_agent_workflow_transports_only_the_admitted_fallback():
    """The auto launcher supports a backup; the workflow must deliver it."""
    workflow = (ROOT / ".github/workflows/agent-sandbox.yml").read_text()
    admit, agent = workflow.split("\n  agent:\n", 1)
    for field in ("provider", "model", "key_env", "key_secret"):
        expected = (
            "fallback_" + field + ": ${{ steps.admission.outputs.fallback_" + field + " }}"
        )
        assert expected in admit
    for field in ("PROVIDER", "MODEL", "KEY_ENV"):
        expected = (
            "ADMITTED_FALLBACK_" + field
            + ": ${{ needs.admit.outputs.fallback_" + field.lower() + " }}"
        )
        assert expected in agent
    assert "secrets[needs.admit.outputs.fallback_key_secret]" in agent
    assert "LEGION_FALLBACK_KEY:" in agent


def test_native_worker_without_oauth_is_refused_at_admission():
    workflow = (ROOT / ".github/workflows/agent-sandbox.yml").read_text()
    admit, _agent = workflow.split("\n  agent:\n", 1)
    assert "secrets.CLAUDE_CODE_OAUTH_TOKEN != ''" in admit
    assert '[ "$NATIVE_OAUTH_READY" != true ]' in admit
    assert "CLAUDE_NATIVE_OAUTH_UNPROVISIONED" in admit
    assert admit.index("CLAUDE_NATIVE_OAUTH_UNPROVISIONED") < admit.index(
        'python3 bin/legion-admit --out "$out"'
    )


def _optimus_empty_patch_failover() -> int:
    """optimus.legion.empty_patch_failover (idp#8283): 1 when a first worker that leaves an
    empty patch on a clean tree hands the mission to the second admitted route and the launch
    succeeds; 0 when the launch refuses on the first worker (main before this change). A module
    that cannot load is BLIND (exit 2), never a 0 that reads as a verdict."""
    import tempfile

    try:
        with tempfile.TemporaryDirectory() as tmp, pytest.MonkeyPatch.context() as mp:
            tmp_path = Path(tmp)
            mod, reg, rec, env, primary, backup, tried = _two_route_launch(tmp_path, mp)
            _scope_verdicts(mod, mp, ["REFUSED: AGENT_EMPTY_PATCH", None])
            try:
                rc = mod.auto_launch(reg, rec, "task", tmp_path / "sess", env)
            except ValueError:
                rc = 1
            ok = rc == 0 and tried == [primary["model"], backup["model"]]
    except Exception as exc:  # noqa: BLE001 - a broken measurement is BLIND, not 0
        print(f"BLIND: {type(exc).__name__}", file=sys.stderr)
        return 2
    print(f"optimus.legion.empty_patch_failover={1 if ok else 0}")
    return 0


if __name__ == "__main__":
    if "--optimus" in sys.argv[1:]:
        raise SystemExit(_optimus_empty_patch_failover())
    raise SystemExit(pytest.main([__file__, *sys.argv[1:]]))


def test_quarantine_is_rechecked_at_egress_and_uses_only_admitted_backup(tmp_path, monkeypatch):
    mod, reg, rec, env, primary, backup, tried = _two_route_launch(
        tmp_path, monkeypatch
    )
    monkeypatch.setattr(
        mod, "quarantined",
        lambda provider, model, _now: "AGENT_EMPTY_PATCH"
        if (provider, model) == (primary["provider"], primary["model"]) else None,
    )
    _scope_verdicts(mod, monkeypatch, [None])
    assert mod.auto_launch(reg, rec, "do task", tmp_path / "sess", env) == 0
    assert tried == [backup["model"]]
