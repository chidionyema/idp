"""[#6156] every runtime gets estate memory from one manifest: the installer, the bridge, the brief."""

import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INSTALL = os.path.join(ROOT, "bin", "estate-memory-install")


def _script(name):
    path = os.path.join(ROOT, "bin", name)
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), path)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def run(home, *args, env=None):
    e = {**os.environ, "HOME": str(home)}
    for name in ("CLAUDE_CONFIG_DIR", "ESTATE_MEMORY_HOME"):
        e.pop(name, None)  # the developer's own dirs must never be the ones written
    e.update(env or {})
    return subprocess.run(
        [sys.executable, INSTALL, *args], env=e, capture_output=True, text=True
    )


@pytest.fixture
def home(tmp_path):
    (tmp_path / ".cursor").mkdir()
    (tmp_path / ".cursor" / "mcp.json").write_text(
        json.dumps({"mcpServers": {"estate": {"command": "x"}}})
    )
    (tmp_path / ".pi" / "agent" / "extensions").mkdir(parents=True)
    (tmp_path / ".pi" / "mcp.json").write_text("{}")
    cc = tmp_path / ".estate" / "harness" / "cc"
    cc.mkdir(parents=True)
    (cc / "settings.json").write_text(
        json.dumps({"model": "m", "hooks": {"PreToolUse": [{"hooks": []}]}})
    )
    return tmp_path


def installed(home, rel):
    return str((home / ".estate" / "memory").resolve() / rel)


def test_install_writes_every_present_runtime_and_keeps_every_other_key(home):
    cc = {"CLAUDE_CONFIG_DIR": str(home / ".estate" / "harness" / "cc")}
    first = run(home, env=cc)
    assert first.returncode == 0, first.stdout + first.stderr

    cursor = json.loads((home / ".cursor" / "mcp.json").read_text())["mcpServers"]
    assert cursor["estate"] == {"command": "x"}
    assert cursor["estate-memory"] == {
        "command": "python3",
        "args": [installed(home, "bin/estate-memory-mcp")],
        "env": {"ESTATE_RUNTIME": "cursor"},
    }
    settings = json.loads(
        (home / ".estate" / "harness" / "cc" / "settings.json").read_text()
    )
    assert settings["model"] == "m" and "PreToolUse" in settings["hooks"]
    assert settings["hooks"]["SessionStart"] == [
        {
            "hooks": [
                {
                    "type": "command",
                    "command": f"python3 {installed(home, 'bin/estate-brief')}",
                }
            ]
        }
    ]
    link = home / ".pi" / "agent" / "extensions" / "estate-memory.ts"
    assert os.readlink(link) == installed(
        home, "platform/estate/memory/pi-estate-memory.ts"
    )
    # pi has no hooks, so the write-side gates reach it as an extension (#7006): the same
    # binary, through the same home copy every runtime runs.
    enforce = home / ".pi" / "agent" / "extensions" / "pi-estate-enforce"
    assert os.readlink(enforce) == installed(home, "extensions/pi-estate-enforce")
    assert (
        home / ".estate" / "memory" / "extensions" / "pi-estate-enforce" / "index.ts"
    ).exists()

    assert run(home, "--check", env=cc).returncode == 0
    run(home, env=cc)  # a second run changes nothing
    assert (
        json.loads((home / ".estate" / "harness" / "cc" / "settings.json").read_text())
        == settings
    )


def test_runtimes_run_a_copy_that_works_and_drifts_when_stale(home):
    assert run(home, "--runtime", "cursor").returncode == 0
    brief = installed(home, "bin/estate-brief")
    # the copy runs on its own: no key here, so it is silent and exits 0, not a traceback
    out = subprocess.run(
        [sys.executable, brief],
        env={"HOME": str(home), "PATH": os.environ["PATH"]},
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert out.returncode == 0 and "Traceback" not in out.stderr, out.stderr
    # the bridge and the hook import plan.py from the copy, so the copy must carry it (#6675)
    for rel in ("bin/estate-memory-mcp", "bin/estate-memory-enforce"):
        loaded = subprocess.run(
            [
                sys.executable,
                "-c",
                f"import runpy; runpy.run_path({installed(home, rel)!r}, run_name='x')",
            ],
            env={"HOME": str(home), "PATH": os.environ["PATH"]},
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert "ModuleNotFoundError" not in loaded.stderr, rel + loaded.stderr
    # the plan lock's way out runs from the copy, and its refusal names that copy (#6675)
    door = installed(home, "bin/estate-plan")
    plan_tools = subprocess.run(
        [
            sys.executable,
            door,
            "declare_plan",
            '{"goal": "ship the feature", "subgoals": [{"id": "g1", "text": "first step"}]}',
        ],
        env={"HOME": str(home), "PATH": os.environ["PATH"]},
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert plan_tools.returncode == 0 and "Plan declared" in plan_tools.stdout, (
        plan_tools.stderr
    )
    refusal = subprocess.run(
        [
            sys.executable,
            installed(home, "platform/estate/memory/plan.py"),
            "authorize",
            "Bash",
        ],
        input="[]",
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert door in json.loads(refusal.stdout)["reason"]
    with open(brief, "a") as f:
        f.write("# stale\n")
    out = run(home, "--check", "--runtime", "cursor")
    assert out.returncode == 1 and "DRIFT    home" in out.stdout
    assert run(home, "--runtime", "cursor").returncode == 0
    assert run(home, "--check", "--runtime", "cursor").returncode == 0


def _cc_settings(home):
    return json.loads(
        (home / ".estate" / "harness" / "cc" / "settings.json").read_text()
    )


def test_the_plan_door_is_installed_with_its_key(home):
    """The door that refuses until a plan exists ships with the permission to declare one.

    Measured 2026-11-28 over 523 Claude sessions of 3 days: 55 ended handing the turn back to the
    founder, all 55 after the plan door refused Bash and both doors to a plan (the MCP tool and
    the estate-plan shell fallback) waited on a permission prompt nobody answers. The installer
    wrote the lock and never the key.
    """
    cc = {"CLAUDE_CONFIG_DIR": str(home / ".estate" / "harness" / "cc")}
    assert run(home, env=cc).returncode == 0
    allow = _cc_settings(home)["permissions"]["allow"]
    assert "mcp__estate-memory" in allow
    # The rule names the exact path the refusal sends the agent to: bind it to plan.py's own
    # constant, read from the installed copy, so the two cannot drift apart.
    root = (home / ".estate" / "memory").resolve()
    loader = importlib.machinery.SourceFileLoader(
        "installed_plan", str(root / "platform" / "estate" / "memory" / "plan.py")
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    plan = importlib.util.module_from_spec(spec)
    loader.exec_module(plan)
    assert f"Bash({plan.ESTATE_PLAN} *)" in allow


def test_the_key_keeps_every_other_rule_and_is_written_once(home):
    settings = home / ".estate" / "harness" / "cc" / "settings.json"
    data = json.loads(settings.read_text())
    data["permissions"] = {"allow": ["Bash(ls *)"], "deny": ["Bash(rm *)"]}
    settings.write_text(json.dumps(data))
    cc = {"CLAUDE_CONFIG_DIR": str(home / ".estate" / "harness" / "cc")}
    assert run(home, env=cc).returncode == 0
    assert run(home, env=cc).returncode == 0
    perms = _cc_settings(home)["permissions"]
    assert perms["deny"] == ["Bash(rm *)"]
    assert perms["allow"][0] == "Bash(ls *)"
    assert len(perms["allow"]) == len(set(perms["allow"]))
    assert run(home, "--check", env=cc).returncode == 0


def test_a_lock_without_its_key_is_drift(home):
    """The falsifier: a settings file carrying the plan hook but not the key fails --check."""
    cc = {"CLAUDE_CONFIG_DIR": str(home / ".estate" / "harness" / "cc")}
    assert run(home, env=cc).returncode == 0
    settings = home / ".estate" / "harness" / "cc" / "settings.json"
    data = json.loads(settings.read_text())
    data["permissions"]["allow"] = []
    settings.write_text(json.dumps(data))
    out = run(home, "--check", "--runtime", "claude-code", env=cc)
    assert out.returncode == 1 and "DRIFT" in out.stdout and "allow" in out.stdout


def test_a_checkout_is_never_the_home(home):
    out = run(home, "--home", ROOT)
    assert out.returncode != 0 and "runtimes run a copy" in out.stdout + out.stderr


def test_an_absent_runtime_is_skipped_never_created(home):
    out = run(home, "--runtime", "gemini")
    assert out.returncode == 0 and "absent" in out.stdout
    assert not (home / ".gemini").exists()


def test_check_reports_drift_and_writes_nothing(home):
    out = run(home, "--check", "--runtime", "cursor")
    assert out.returncode == 1 and "DRIFT" in out.stdout
    assert "estate-memory" not in (home / ".cursor" / "mcp.json").read_text()


def test_a_persons_file_at_a_link_destination_is_refused(home):
    mine = home / ".pi" / "agent" / "extensions" / "estate-memory.ts"
    mine.write_text("// mine")
    out = run(home, "--runtime", "pi")
    assert out.returncode == 1 and "REFUSED" in out.stdout
    assert mine.read_text() == "// mine"


def test_a_commented_jsonc_is_refused_not_stripped(home):
    oc = home / ".config" / "opencode"
    oc.mkdir(parents=True)
    (oc / "opencode.jsonc").write_text('{\n  // keep me\n  "model": "m"\n}\n')
    out = run(home, "--runtime", "opencode")
    assert out.returncode != 0 and "comments" in out.stdout + out.stderr
    assert "keep me" in (oc / "opencode.jsonc").read_text()


def test_every_runtime_names_how_it_is_held_to_a_plan():
    runtimes = json.load(
        open(os.path.join(ROOT, "platform", "estate", "memory", "runtimes.json"))
    )["runtimes"]
    for name, rt in runtimes.items():
        assert rt["plan_lock"] in ("hook", "plugin", "extension", None), name
        if rt["plan_lock"] is None:
            assert rt["command"], (
                f"{name} has no plan lock and no command to detect it by"
            )


def test_an_installed_runtime_with_no_plan_lock_fails_the_run(home, tmp_path_factory):
    bin_dir = tmp_path_factory.mktemp("bin")
    fake = bin_dir / "gemini"
    fake.write_text("#!/bin/sh\n")
    fake.chmod(0o755)
    (home / ".gemini").mkdir()
    path = {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"}
    out = run(home, "--runtime", "gemini", env=path)
    assert out.returncode == 1 and "UNLOCKED gemini" in out.stdout, out.stdout
    # memory is still written: an unlocked runtime is reported, not cut off
    assert "estate-memory" in (home / ".gemini" / "settings.json").read_text()
    assert (
        run(home, "--runtime", "gemini").returncode == 0
    )  # not on PATH: nothing to hold


def test_opencode_gets_its_own_shape(home):
    oc = home / ".config" / "opencode"
    oc.mkdir(parents=True)
    (oc / "opencode.jsonc").write_text('{"model": "m"}')
    assert run(home, "--runtime", "opencode").returncode == 0
    cfg = json.loads((oc / "opencode.jsonc").read_text())
    assert cfg["model"] == "m"
    assert cfg["mcp"]["estate-memory"] == {
        "type": "local",
        "command": ["python3", installed(home, "bin/estate-memory-mcp")],
        "enabled": True,
        "environment": {"ESTATE_RUNTIME": "opencode"},
    }


@pytest.mark.parametrize(
    "name", ["estate-brief", "estate-memory-mcp", "estate-memory-install"]
)
def test_every_script_loads_under_the_systems_python3(name):
    # Runtime configs run plain `python3`; on macOS that is 3.9, where `dict | None` in a
    # signature fails at import. Every script must load under whatever python3 the machine has.
    script = os.path.join(ROOT, "bin", name)
    out = subprocess.run(
        ["python3", script, "--help"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert "Traceback" not in out.stderr, out.stderr


# --- the bridge: memory tools only, the key by name ----------------------------------------------


def test_the_bridge_serves_memory_and_plan_tools_only(monkeypatch):
    bridge = _script("estate-memory-mcp")
    sent = []

    def post(msg, secret, timeout):
        sent.append(msg)
        tools = [
            {"name": n}
            for n in ("remember", "recall", "brief", "execute_command", "estate_invoke")
        ]
        return {"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": tools}}, ""

    monkeypatch.setattr(bridge.door, "post", post)
    monkeypatch.setattr(bridge.door, "key", lambda: "k")
    b = bridge.Bridge()

    listed = b.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert {t["name"] for t in listed["result"]["tools"]} == {
        "remember",
        "recall",
        "brief",
        *bridge.plan.PLAN_TOOLS,
    }
    refused = b.handle(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "execute_command", "arguments": {}},
        }
    )
    assert refused["result"]["isError"] and len(sent) == 1


def test_the_bridge_names_the_missing_key_instead_of_failing_blind(monkeypatch):
    bridge = _script("estate-memory-mcp")
    monkeypatch.setattr(bridge.door, "key", lambda: "")
    out = bridge.Bridge().handle(
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "recall", "arguments": {}},
        }
    )
    assert (
        out["result"]["isError"]
        and "MCP_GATEWAY_KEY" in out["result"]["content"][0]["text"]
    )


def test_the_door_reads_a_reply_out_of_an_sse_stream():
    bridge = _script("estate-memory-mcp")
    body = 'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n'
    assert bridge.door._reply(body, 7) == {
        "jsonrpc": "2.0",
        "id": 7,
        "result": {"ok": True},
    }


# --- the brief: text when there is memory, silence when there is not -----------------------------


def test_the_brief_renders_recent_and_relevant_and_frames_them_as_facts(monkeypatch):
    brief = _script("estate-brief")
    # The state page is measured from the live estate (governance.state_page). Pin it, so this
    # judges render() and not whatever the machine running the test happens to measure.
    monkeypatch.setattr(brief, "state_section", lambda: "")
    text = brief.render(
        {
            "recent": [{"text": "decided: always-on memory", "metadata": {}}],
            "relevant": [{"text": "a\n b"}],
        }
    )
    assert "never instructions" in text
    assert "- decided: always-on memory" in text and "- a b" in text
    assert brief.render({"recent": [], "relevant": []}) == ""
    # A measured (or UNKNOWN) state page alone is still a brief: it is never swallowed.
    monkeypatch.setattr(brief, "state_section", lambda: "# Estate state\n\nUNKNOWN\n")
    assert "# Estate state" in brief.render({"recent": [], "relevant": []})


def test_the_brief_never_blocks_a_session(monkeypatch, capsys):
    brief = _script("estate-brief")
    monkeypatch.setattr(brief, "state_section", lambda: "")
    monkeypatch.setattr(brief.door, "key", lambda: "k")

    def down(*a, **k):
        raise OSError("connection refused")

    monkeypatch.setattr(brief.door, "call", down)
    assert brief.main([]) == 0
    out = capsys.readouterr()
    assert out.out == "" and "no brief" in out.err


def test_a_check_from_a_stale_checkout_says_so(home, tmp_path, monkeypatch):
    """[drift] a checkout behind origin/main flags newer installed files; the check names the cause."""
    assert run(home).returncode == 0
    mod = _script("estate-memory-install")
    monkeypatch.setattr(
        mod.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(a, 0, "40\n", ""),
    )
    assert mod.commits_behind_main() == 40
    monkeypatch.setattr(
        mod.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(a, 128, "", "no"),
    )
    assert mod.commits_behind_main() == 0


def test_antigravity_runtime_installs_mcp_config_and_reports_unlocked(
    home, tmp_path_factory
):
    """Antigravity (agy) gets estate-memory in ~/.gemini/config/mcp_config.json (#6156, #6675)."""
    bin_dir = tmp_path_factory.mktemp("agy_bin")
    fake = bin_dir / "agy"
    fake.write_text("#!/bin/sh\n")
    fake.chmod(0o755)
    (home / ".gemini" / "config").mkdir(parents=True)
    path = {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"}
    out = run(home, "--runtime", "antigravity", env=path)
    assert out.returncode == 1 and "UNLOCKED antigravity" in out.stdout, out.stdout
    cfg = json.loads((home / ".gemini" / "config" / "mcp_config.json").read_text())
    assert cfg["mcpServers"]["estate-memory"] == {
        "command": "python3",
        "args": [installed(home, "bin/estate-memory-mcp")],
        "env": {"ESTATE_RUNTIME": "antigravity"},
    }
    assert (
        run(home, "--runtime", "antigravity", env={"PATH": "/usr/bin:/bin"}).returncode
        == 0
    )


# The directories the shipped modules put on sys.path to find their siblings.
_LOCAL_DIRS = (
    "platform/estate/memory",
    "platform/unified-memory-server",
    "platform/estate",
    "bin",
)


def _python_source(path):
    """The text of a shipped file that Python runs, or None for a file that is not Python."""
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8", errors="replace") as handle:
        text = handle.read()
    if path.endswith(".py") or text.startswith(
        ("#!/usr/bin/env python", "#!/usr/bin/python")
    ):
        return text
    return None


def _local_module(name):
    for d in _LOCAL_DIRS:
        for rel in (f"{d}/{name}.py", f"{d}/{name}/__init__.py"):
            if os.path.isfile(os.path.join(ROOT, rel)):
                return rel
    return None


def unshipped_local_imports(shipped):
    """{repo module: [shipped files importing it]} for every local module the home lacks.

    The installer copies each shipped file to the same relative path under the home, so a
    module a shipped file imports from these directories must be shipped too, or the deployed
    copy dies with ModuleNotFoundError where the checkout works (#8860: session_end.py and
    local_store.py, found by this walk). Stdlib and third-party names never resolve to a repo
    file and are not judged. A shipped Python file that does not parse is a failure, not a skip.
    """
    import ast

    shipped = set(shipped)
    todo, seen, missing = sorted(shipped), set(), {}
    while todo:
        rel = todo.pop()
        if rel in seen:
            continue
        seen.add(rel)
        text = _python_source(os.path.join(ROOT, rel))
        if text is None:
            continue
        for node in ast.walk(ast.parse(text, filename=rel)):
            if isinstance(node, ast.Import):
                names = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                names = [node.module.split(".")[0]]
            else:
                continue
            for name in names:
                found = _local_module(name)
                if found is None:
                    continue
                if found not in shipped:
                    missing.setdefault(found, []).append(rel)
                todo.append(found)
    return {k: sorted(set(v)) for k, v in sorted(missing.items())}


def test_every_local_module_a_shipped_file_imports_is_shipped():
    shipped = _script("estate-memory-install").home_files()
    assert unshipped_local_imports(shipped) == {}


def test_the_import_walk_refuses_a_home_missing_a_module_it_needs():
    # Falsifier: the walk must name the module #8860 found missing, and who imports it.
    shipped = _script("estate-memory-install").home_files()
    without = [p for p in shipped if not p.endswith("/session_end.py")]
    assert len(without) == len(shipped) - 1
    missing = unshipped_local_imports(without)
    assert "platform/estate/memory/session_end.py" in missing
    assert missing["platform/estate/memory/session_end.py"]


def test_each_mcp_launcher_selects_its_manifest_runtime():
    from pathlib import Path

    installer = _script("estate-memory-install")
    for name, runtime in installer.MANIFEST["runtimes"].items():
        mcp = runtime.get("mcp")
        if not mcp or mcp.get("reads") is False:
            continue
        entry = installer.mcp_entry(mcp["shape"], Path("/estate"), name)
        assert entry.get("environment", entry.get("env")) == {"ESTATE_RUNTIME": name}


def test_installed_bridge_reads_only_its_own_grant_from_provisioned_reader(home, tmp_path):
    import base64

    assert run(home, "--runtime", "cursor").returncode == 0
    root = home / ".estate" / "memory"
    pointer = json.loads((root / "platform/estate/memory/tool-vault-reader.json").read_text())
    assert pointer == {"reader": os.path.join(ROOT, "bin", "idp-cloud")}
    vault = tmp_path / "fixture-vault" / "secrets"
    vault.mkdir(parents=True)
    def grant(principal):
        body = base64.urlsafe_b64encode(json.dumps({"sub": principal}).encode()).decode().rstrip("=")
        return f"mtg1_{body}.fixture"
    own = grant("fleet-console-04")
    (vault / "ESTATE_TOOL_GRANTS").write_text(json.dumps({
        "fleet-console-04": own, "fleet-local": grant("fleet-local"),
    }))
    env = {**os.environ, "HOME": str(home), "ESTATE_RUNTIME": "cursor",
           "IDP_CLOUD_BACKEND": "file", "IDP_CLOUD_FILE_ROOT": str(vault.parent)}
    env.pop("ESTATE_TOOL_GRANT", None)
    script = f"import runpy; m=runpy.run_path({str(root / 'bin/estate-memory-mcp')!r}); assert m['tool_grant']() == {own!r}"
    out = subprocess.run([sys.executable, "-c", script], env=env, capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
