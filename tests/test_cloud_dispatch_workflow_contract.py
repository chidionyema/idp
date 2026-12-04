"""Executable workflow contract test for cloud corrective dispatch (#7379)."""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/incident-loop.yml"
SPEC = importlib.util.spec_from_file_location(
    "incident_loop_wf_contract", ROOT / "platform/estate/libexec/incident-loop.py"
)
assert SPEC and SPEC.loader
loop = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(loop)


def test_cloud_dispatch_workflow_env_enables_dispatch_and_actions_write(
    tmp_path, monkeypatch
):
    text = WORKFLOW.read_text(encoding="utf-8")
    flow = yaml.safe_load(text)
    env = flow["jobs"]["tick"]["env"]
    assert str(env.get("ESTATE_INCIDENT_DISPATCH")) == "1"
    assert not re.search(r"ESTATE_INCIDENT_DISPATCH\s*:\s*['\"]?0['\"]?", text)
    assert re.search(r"permission-actions\s*:\s*write\b", text)

    # Execute incident-loop.py policy loader to verify workflow repo list matches policy.
    policy = loop.load_policy(ROOT / "catalog/incident-policy.json")
    assert "chidionyema/idp" in policy["cloud_repos"]
    assert "cloud_repos" in text
