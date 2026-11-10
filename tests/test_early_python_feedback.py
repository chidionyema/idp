"""Editor and build feedback run before the commit boundary can be reached."""

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_vscode_fixes_and_formats_python_on_save():
    settings = json.loads((ROOT / ".vscode/settings.json").read_text())["[python]"]
    assert settings["editor.defaultFormatter"] == "charliermarsh.ruff"
    assert settings["editor.formatOnSave"] is True
    assert settings["editor.codeActionsOnSave"] == {
        "source.fixAll.ruff": "explicit",
        "source.organizeImports.ruff": "explicit",
    }


def test_vscode_default_build_uses_the_shared_strict_rung():
    tasks = json.loads((ROOT / ".vscode/tasks.json").read_text())["tasks"]
    build = next(t for t in tasks if t["group"]["isDefault"])
    assert build["group"]["kind"] == "build"
    assert build["command"].endswith("/bin/idp-python-strict")
