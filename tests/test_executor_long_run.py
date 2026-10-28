"""The long run grant: a declaration is the permission, and the permission is bounded.

Founder, 2026-10-28: the 100s ceiling has been a recurring blocker across sessions and must not
be something a person has to unblock. So an intent may earn more time by declaring it, the grant
is written to the record, and nothing may exceed 600s.
"""

import importlib.util
import pathlib

PLUGIN = (
    pathlib.Path(__file__).resolve().parents[1]
    / "mcp"
    / "plugins"
    / "estate_executor.py"
)


def _plugin():
    spec = importlib.util.spec_from_file_location("estate_executor_plugin", PLUGIN)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _intent(tmp_path, name, body):
    directory = tmp_path / "intents"
    directory.mkdir(exist_ok=True)
    (directory / (name + ".yaml")).write_text(body)
    return str(directory)


def test_the_default_ceiling_does_not_move():
    module = _plugin()
    assert module.CEILING_SEC == 100
    assert module.LONG_CEILING_SEC == 600


def test_a_granted_intent_earns_its_declared_budget(tmp_path, monkeypatch):
    module = _plugin()
    directory = _intent(
        tmp_path,
        "slow",
        "name: slow\ndoor_s: 420\nlong_run: true\nlong_run_reason: because\n",
    )
    monkeypatch.setenv("ESTATE_INTENT_DIR", directory)
    assert module.granted_ceiling_sec("estate-execute slow") == 420


def test_an_intent_that_declares_nothing_earns_nothing(tmp_path, monkeypatch):
    module = _plugin()
    directory = _intent(tmp_path, "plain", "name: plain\ndoor_s: 30\n")
    monkeypatch.setenv("ESTATE_INTENT_DIR", directory)
    assert module.granted_ceiling_sec("estate-execute plain") == 0
    assert module.granted_ceiling_sec("ls -la") == 0


def test_a_grant_without_a_reason_earns_nothing(tmp_path, monkeypatch):
    module = _plugin()
    directory = _intent(
        tmp_path,
        "quiet",
        "name: quiet\ndoor_s: 420\nlong_run: true\nlong_run_reason: '  '\n",
    )
    monkeypatch.setenv("ESTATE_INTENT_DIR", directory)
    assert module.granted_ceiling_sec("estate-execute quiet") == 0


def test_a_grant_beyond_the_long_bound_earns_nothing(tmp_path, monkeypatch):
    module = _plugin()
    directory = _intent(
        tmp_path,
        "greedy",
        "name: greedy\ndoor_s: 900\nlong_run: true\nlong_run_reason: because\n",
    )
    monkeypatch.setenv("ESTATE_INTENT_DIR", directory)
    assert module.granted_ceiling_sec("estate-execute greedy") == 0
