"""Founder decision 2026-11-30 (idp#8331): only the Greenlane opens pull requests.

No agent identity the estate mints carries `pull_requests`, so an agent's token cannot open a
PR, whatever its harness. The one lane that keeps it is platform-engineer, the token the
Greenlane and the estate's own machine workflows (merge-when-green, image-update-pr) run with.
Measured before: 10 agent PRs in 24 h, each running CI red as the founder's account.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
LANES = json.loads((ROOT / "platform" / "github-app" / "lanes.json").read_text())
MACHINE_LANES = {"platform-engineer"}


def _generators():
    for path in sorted((ROOT / "platform").rglob("*.yaml")):
        text = path.read_text(errors="replace")
        if "kind: GithubAccessToken" not in text:
            continue
        for doc in yaml.safe_load_all(re.sub(r"\$\{[^}]+\}", "x", text)):
            if isinstance(doc, dict) and doc.get("kind") == "GithubAccessToken":
                yield path.relative_to(ROOT), doc


def agent_identities_that_open_prs() -> list[str]:
    found = [
        f"lane:{name}"
        for name, perms in LANES.items()
        if isinstance(perms, dict)
        and "pull_requests" in perms
        and name not in MACHINE_LANES
    ]
    found += [
        f"generator:{path}"
        for path, doc in _generators()
        if "pull_requests" in ((doc.get("spec") or {}).get("permissions") or {})
    ]
    boot = (ROOT / "bin" / "idp-workstation-bootstrap").read_text()
    if re.search(r"idp-github-app\" token (?!agent-session\b)\S+", boot):
        found.append("workstation:bin/idp-workstation-bootstrap")
    return found


def test_no_agent_identity_can_open_a_pull_request():
    assert agent_identities_that_open_prs() == []


def test_the_workstation_agent_lane_exists_and_cannot_open_a_pr():
    assert "agent-session" in LANES
    assert "pull_requests" not in LANES["agent-session"]
    assert LANES["agent-session"].get("contents") == "write"


def test_the_greenlane_keeps_the_only_pr_lane():
    assert LANES["platform-engineer"].get("pull_requests") == "write"


def test_the_measure_sees_generators():
    assert len(list(_generators())) >= 5


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(
            f"optimus.identity.agent_pr_openers={len(agent_identities_that_open_prs())}"
        )
    if "--list" in sys.argv:
        print("\n".join(agent_identities_that_open_prs()))
