"""idp#7771 rule 6: the senders refuse what the founder gate refuses, before any network call."""

import importlib.machinery
import importlib.util
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load(rel, name):
    loader = importlib.machinery.SourceFileLoader(name, str(ROOT / rel))
    module = importlib.util.module_from_spec(
        importlib.util.spec_from_loader(name, loader)
    )
    sys.modules[name] = module
    loader.exec_module(module)
    return module


def _no_network(*a, **k):
    raise AssertionError("a refused message must never reach the network")


def test_an_agent_page_with_no_one_tap_link_is_refused(monkeypatch):
    pin = _load("bin/pin-open", "pin_open_gate_test")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "1:x")
    monkeypatch.setenv("TELEGRAM_HOME_CHANNEL", "1")
    monkeypatch.setattr(pin.urllib.request, "urlopen", _no_network)
    out = pin._page_founder({"id": "p1", "do": "approve the thing", "error": "boom"})
    assert out.startswith("not sent: REFUSED by bin/estate-founder-gate"), out


def test_an_agent_page_with_its_issue_link_is_admitted(monkeypatch):
    pin = _load("bin/pin-open", "pin_open_gate_test2")
    admitted, reasons = pin._founder_gate_admits(
        "ACTION",
        "An agent needs you: approve\nDo: https://github.com/chidionyema/idp/issues/1\nboom",
        ROOT / "bin" / "estate-founder-gate",
    )
    assert admitted, reasons


def test_a_digest_over_the_founder_limit_is_refused(monkeypatch):
    digest = _load("infra/recovery/telegram-digest.py", "telegram_digest_gate_test")
    monkeypatch.setattr(digest.urllib.request, "urlopen", _no_network)
    assert digest.send("1:x", "1", "\n".join(f"line {i}" for i in range(40))) is False


def test_the_state_page_is_refused_when_it_breaks_the_founder_standard(monkeypatch):
    sys.path.insert(0, str(ROOT / "platform" / "estate"))
    from governance import state_page as page  # noqa: PLC0415 - the package estate-brief imports

    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "1:x")
    monkeypatch.setenv("TELEGRAM_HOME_CHANNEL", "1")
    out = page.telegram("\n".join(f"row {i}" for i in range(60)))
    assert out["ok"] is False and "REFUSED" in out["reason"], out
