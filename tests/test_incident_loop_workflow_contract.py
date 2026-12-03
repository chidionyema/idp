"""Contract falsifier for .github/workflows/incident-loop.yml (#7379)."""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/incident-loop.yml"


def test_cloud_incident_workflow_never_disables_corrective_dispatch():
    text = WORKFLOW.read_text(encoding="utf-8")
    assert not re.search(r"ESTATE_INCIDENT_DISPATCH\s*:\s*['\"]?0['\"]?", text), (
        "incident-loop.yml must not disable corrective dispatch (#7379)"
    )
    assert re.search(r"ESTATE_INCIDENT_DISPATCH\s*:\s*['\"]?1['\"]?", text), (
        "incident-loop.yml must explicitly enable corrective dispatch"
    )


def test_cloud_incident_workflow_grants_actions_write_for_sandbox_dispatch():
    text = WORKFLOW.read_text(encoding="utf-8")
    assert re.search(r"permission-actions\s*:\s*write\b", text), (
        "incident-loop.yml App token needs permission-actions: write to dispatch agent-sandbox.yml"
    )
