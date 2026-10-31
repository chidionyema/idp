"""router-doctor must map each known upstream failure to its heal and its exact fix.

Each body below is the one the laptop router actually returned when that cause was live
(2026-09-28); an unknown body must never trigger a heal, because the watch runs every 120s
and a restart on every tick would cut every live session.
"""

from __future__ import annotations

import importlib.util
import os

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PATH = os.path.join(ROOT, "platform", "estate", "libexec", "router-doctor.py")


def _doctor():
    spec = importlib.util.spec_from_file_location("router_doctor", PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _cause(mod, body):
    mod.check_e2e.last = body
    return mod.e2e_cause()


def test_dropped_bearer_heals_by_restaging_the_patch():
    d = _doctor()
    heal, fix = _cause(d, '{"error":{"message":"x-api-key header is required"}}')
    assert heal is d.heal_patch
    assert "clean_headers" in fix


def test_revoked_login_tries_a_refresh_then_names_login():
    d = _doctor()
    heal, fix = _cause(d, '{"message":"OAuth access token has been revoked."}')
    assert heal is d.heal_token
    assert "/login" in fix


def test_rate_limit_is_never_healed_locally():
    d = _doctor()
    heal, _ = _cause(d, '{"type":"rate_limit_error"}')
    assert heal is None


def test_unknown_failure_is_never_healed():
    d = _doctor()
    heal, fix = _cause(d, '{"error":"something new"}')
    assert heal is None
    assert "E2E_CAUSES" in fix


def test_pinned_token_in_settings_fails_the_check(tmp_path, monkeypatch):
    d = _doctor()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "harness"))
    d.SETTINGS = tmp_path / "settings.json"
    d.SETTINGS.write_text(
        '{"env":{"ANTHROPIC_BASE_URL":"%s","ANTHROPIC_API_KEY":"x"}}' % d.BASE
    )
    ok, detail = d.check_settings()
    assert not ok and "ANTHROPIC_API_KEY" in detail
    d.heal_settings()
    assert d.check_settings()[0]


def test_a_changed_model_is_reverted_to_opusplan(tmp_path, monkeypatch):
    d = _doctor()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "harness"))
    d.SETTINGS = tmp_path / "settings.json"
    d.SETTINGS.write_text(
        '{"model":"opus[1m]","env":{"ANTHROPIC_BASE_URL":"%s","ANTHROPIC_MODEL":"opus"}}'
        % d.BASE
    )
    ok, detail = d.check_settings()
    assert not ok and "must be opusplan" in detail and "ANTHROPIC_MODEL" in detail
    d.heal_settings()
    assert d.check_settings()[0]
    assert '"model": "opusplan"' in d.SETTINGS.read_text()


def test_the_harness_settings_must_point_at_the_router(tmp_path, monkeypatch):
    """The estate harness runs estate traffic: its Claude Code must use the router and pin
    no token. Its model is its own business -- the doctor must not rewrite it."""
    d = _doctor()
    harness = tmp_path / "harness"
    harness.mkdir()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(harness))
    (harness / "settings.json").write_text(
        '{"model":"sonnet","env":{"ANTHROPIC_BASE_URL":"%s"}}' % d.BASE
    )
    ok, detail = d.check_settings()
    assert ok is True, detail
    (harness / "settings.json").write_text(
        '{"model":"sonnet","env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:9999",'
        '"ANTHROPIC_AUTH_TOKEN":"x"}}'
    )
    ok, detail = d.check_settings()
    assert ok is False
    assert "ANTHROPIC_BASE_URL" in detail and "ANTHROPIC_AUTH_TOKEN" in detail


def test_a_missing_settings_file_does_not_crash_the_heal(tmp_path, monkeypatch):
    """Measured 2026-10-31: ~/.claude does not exist on this machine and the old heal copied
    the file before rewriting it -- a crash, not a fix."""
    d = _doctor()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "harness"))
    d.SETTINGS = tmp_path / "absent" / "settings.json"
    with pytest.raises(d.Fix):
        d.heal_settings()


def test_the_claude_config_dir_comes_from_the_environment(tmp_path, monkeypatch):
    d = _doctor()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "cc"))
    assert d.claude_config_dir() == tmp_path / "cc"
    assert d.active_settings() == tmp_path / "cc" / "settings.json"


def test_the_claude_config_dir_falls_back_to_the_harness_export(tmp_path, monkeypatch):
    d = _doctor()
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    monkeypatch.setattr(d, "HOME", tmp_path)
    harness = tmp_path / ".estate" / "env"
    harness.mkdir(parents=True)
    (harness / "harness.sh").write_text(
        'export CLAUDE_CONFIG_DIR="$HOME/.estate/harness/cc"\n'
    )
    assert d.claude_config_dir() == tmp_path / ".estate" / "harness" / "cc"


def test_the_claude_config_dir_falls_back_to_the_default(tmp_path, monkeypatch):
    d = _doctor()
    monkeypatch.delenv("CLAUDE_CONFIG_DIR", raising=False)
    monkeypatch.setattr(d, "HOME", tmp_path)
    assert d.claude_config_dir() == tmp_path / ".claude"


def test_the_keychain_service_carries_the_config_dir_hash(tmp_path, monkeypatch):
    """Measured 2026-10-31: the live service is "Claude Code-credentials-9e3a8f0a" and the
    plain one is absent -- sha256 of ~/.estate/harness/cc, first 8 hex."""
    import hashlib

    d = _doctor()
    cfg = tmp_path / ".estate" / "harness" / "cc"
    cfg.mkdir(parents=True)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(cfg))
    suffix = hashlib.sha256(str(cfg).encode()).hexdigest()[:8]
    assert "Claude Code-credentials-" + suffix in d.keychain_services()
    assert d.keychain_services()[0] == "Claude Code-credentials"


def test_the_token_is_read_from_the_suffixed_service(tmp_path, monkeypatch):
    d = _doctor()
    cfg = tmp_path / "cc"
    cfg.mkdir()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(cfg))
    import hashlib

    suffix = hashlib.sha256(str(cfg).encode()).hexdigest()[:8]
    wanted = "Claude Code-credentials-" + suffix

    def fake_sh(argv, timeout=60, **kw):
        if wanted in argv:
            return 0, '{"claudeAiOauth": {"accessToken": "t", "expiresAt": 1}}'
        return 1, ""

    monkeypatch.setattr(d, "sh", fake_sh)
    oauth = d.keychain_token()
    assert oauth["accessToken"] == "t"


def test_the_heal_hands_the_config_dir_to_the_claude_cli(tmp_path, monkeypatch):
    """launchd gives the doctor only PATH, so the doctor resolves the config dir and injects
    it -- otherwise the refresh writes a login nobody reads."""
    d = _doctor()
    cfg = tmp_path / "cc"
    cfg.mkdir()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(cfg))
    seen = {}

    def fake_sh(argv, timeout=60, **kw):
        seen.update(kw)
        return 0, "ok"

    monkeypatch.setattr(d, "sh", fake_sh)
    d.heal_token()
    assert seen["env"]["CLAUDE_CONFIG_DIR"] == str(cfg)


def test_a_slow_but_listening_router_is_never_restarted(monkeypatch):
    # 2026-09-28: at load 115-175 liveliness took >3s; the doctor read that as dead and ran
    # kickstart -k then install -- 29 of 35 restarts that day, each cutting every live session.
    d = _doctor()
    monkeypatch.setattr(d, "http", lambda *a, **k: (0, "timed out"))
    monkeypatch.setattr(d, "listening", lambda: True)
    ok, detail = d.check_live()
    assert ok is True
    assert "slow" in detail


def test_a_refused_port_is_still_healed(monkeypatch):
    d = _doctor()
    monkeypatch.setattr(d, "http", lambda *a, **k: (0, "[Errno 61] Connection refused"))
    monkeypatch.setattr(d, "listening", lambda: False)
    ok, _ = d.check_live()
    assert ok is False


def test_with_slots_the_doctor_guards_the_front_and_the_active_slot(tmp_path):
    # 2026-10-02: :4000 became the front and the router a slot. A doctor that still looked for
    # the single router's agent would find it gone and reinstall on every 120s tick.
    d = _doctor()
    d.ACTIVE = tmp_path / "active"
    assert d.router_labels() == ["com.estate.litellm-local"]
    d.ACTIVE.write_text("4002\n")
    assert d.router_labels() == [
        "com.estate.litellm-front",
        "com.estate.litellm-local-4002",
    ]
