from __future__ import annotations

import importlib.machinery
import types
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
BRIDGE = REPO / "bin" / "estate-memory-mcp"


def _load_bridge():
    loader = importlib.machinery.SourceFileLoader("bridge_without_key", str(BRIDGE))
    module = types.ModuleType(loader.name)
    module.__file__ = str(BRIDGE)
    loader.exec_module(module)
    return module


def test_local_memory_answers_without_a_cloud_key(monkeypatch):
    module = _load_bridge()
    calls = []

    class LocalDoor:
        def post(self, message, secret, timeout):
            calls.append((message["params"]["name"], secret, timeout))
            structured = {
                "memories": [{"text": "local recovery proof"}],
                "count": 1,
            }
            return (
                {
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "result": {
                        "content": [
                            {"type": "text", "text": '{"memories":[],"count":0}'}
                        ],
                        "structuredContent": structured,
                        "isError": False,
                    },
                },
                "",
            )

    monkeypatch.setattr(module.door, "key", lambda: "")
    monkeypatch.setattr(module, "_fresh_door", lambda: LocalDoor())

    out = module.Bridge().handle(
        {
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {"name": "recall", "arguments": {"query": "recovery"}},
        }
    )

    assert not out["result"]["isError"]
    assert out["result"]["structuredContent"]["count"] == 1
    assert calls == [("recall", "", 30)]


def test_remote_only_call_without_key_fails_before_network(monkeypatch):
    module = _load_bridge()
    opened = []
    monkeypatch.setattr(module.door, "_local_memory", lambda _message: None)
    monkeypatch.setattr(
        module.door.urllib.request,
        "urlopen",
        lambda *args, **kwargs: opened.append((args, kwargs)),
    )

    with pytest.raises(ValueError, match="MCP_GATEWAY_KEY"):
        module.door._remote_post({"id": 1, "method": "tools/list"}, "")

    assert opened == []
