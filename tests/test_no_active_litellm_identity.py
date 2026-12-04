"""Regression falsifier gate: reject active LiteLLM identity contamination (#8373, #8196).

Pennyd (PENNYD_API_KEY) and Meridian Router Edge (https://llm.meridianlabs.cloud/v1,
MERIDIAN_CLIENT_KEY) are the sole active routing identities. Any reintroduction of active
LiteLLM workloads, secrets, provider names, or legacy llm.mumchimp.com URLs in active
routing/deploy/client configs fails this gate immediately.
"""

from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]

ACTIVE_ROUTER_FILES = [
    "platform/llm/kustomization.yaml",
    "platform/llm/httproute.yaml",
    "platform/llm/pennyd/deploy/local/estate-cloud.toml",
    "platform/llm/pennyd/deploy/local/configure_clients.py",
    "platform/llm/pennyd/deploy/launchd/install.sh",
    "platform/router-edge/src/types.ts",
]

BANNED_PATTERNS = [
    (re.compile(r"\blitellm\.yaml\b"), "retired LiteLLM workload manifest"),
    (re.compile(r"\blitellm-cache\b"), "retired LiteLLM cache deployment"),
    (
        re.compile(r"\bLITELLM_API_KEY\b"),
        "deprecated LiteLLM secret env var (use PENNYD_API_KEY)",
    ),
    (
        re.compile(r"secrets/litellm/"),
        "deprecated LiteLLM secrets directory (use secrets/pennyd/)",
    ),
    (re.compile(r"litellm/glm"), "deprecated LiteLLM model prefix (use pennyd/glm)"),
    (
        re.compile(r'setdefault\("litellm"'),
        "deprecated LiteLLM provider identity (use pennyd)",
    ),
    (
        re.compile(r"llm\.mumchimp\.com"),
        "legacy OKE router hostname (use llm.meridianlabs.cloud)",
    ),
    (
        re.compile(r"name:\s*litellm\b"),
        "HTTPRoute/manifest targeting retired litellm service",
    ),
]


def scan_text(rel_path: str, text: str) -> list[str]:
    violations: list[str] = []
    for pat, why in BANNED_PATTERNS:
        if pat.search(text):
            violations.append(f"{rel_path}: {why} (matched {pat.pattern!r})")
    return violations


def test_active_router_sources_contain_zero_litellm_identity():
    violations: list[str] = []
    for rel in ACTIVE_ROUTER_FILES:
        path = REPO / rel
        assert path.is_file(), f"expected active router file missing: {rel}"
        violations.extend(scan_text(rel, path.read_text(encoding="utf-8")))
    assert violations == [], "Active LiteLLM contamination detected:\n" + "\n".join(
        violations
    )


def test_canonical_pennyd_and_router_edge_identities_present():
    toml_text = (REPO / "platform/llm/pennyd/deploy/local/estate-cloud.toml").read_text(
        encoding="utf-8"
    )
    assert "https://llm.meridianlabs.cloud/v1" in toml_text
    assert 'key_env = "PENNYD_API_KEY"' in toml_text

    kustom = (REPO / "platform/llm/kustomization.yaml").read_text(encoding="utf-8")
    assert "- pennyd" in kustom

    route = (REPO / "platform/llm/httproute.yaml").read_text(encoding="utf-8")
    assert "name: pennyd" in route

    types_ts = (REPO / "platform/router-edge/src/types.ts").read_text(encoding="utf-8")
    assert "MERIDIAN_CLIENT_KEY" in types_ts


def test_configure_clients_migrates_away_from_litellm_to_pennyd(tmp_path):
    mod_path = REPO / "platform/llm/pennyd/deploy/local/configure_clients.py"
    spec = importlib.util.spec_from_file_location(
        "configure_clients_under_test", mod_path
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    oc = tmp_path / "opencode.jsonc"
    oc.write_text(
        json.dumps(
            {
                "provider": {
                    "litellm": {"options": {"baseURL": "https://llm.mumchimp.com/v1"}}
                },
                "model": "litellm/glm",
            }
        ),
        encoding="utf-8",
    )
    assert mod.configure_opencode(oc, "https://llm.meridianlabs.cloud") is True
    oc_out = json.loads(oc.read_text(encoding="utf-8"))
    assert "litellm" not in oc_out["provider"]
    assert (
        oc_out["provider"]["pennyd"]["options"]["baseURL"]
        == "https://llm.meridianlabs.cloud/v1"
    )
    assert oc_out["provider"]["pennyd"]["options"]["apiKey"] == "{env:PENNYD_API_KEY}"
    assert oc_out["model"] == "pennyd/glm"

    dsh = tmp_path / "cordis.patch.yml"
    dsh.write_text(
        json.dumps(
            [
                {
                    "id": "llm-pi-ai",
                    "config": {
                        "providers": {
                            "estate": {
                                "apiKeyEnv": "LITELLM_API_KEY",
                                "baseURL": "https://llm.mumchimp.com/v1",
                            }
                        }
                    },
                },
                {
                    "id": "agent-default-model",
                    "config": {"provider": "estate", "model": "old"},
                },
            ]
        ),
        encoding="utf-8",
    )
    assert mod.configure_dsh(dsh, "https://llm.meridianlabs.cloud") is True
    dsh_out = json.loads(dsh.read_text(encoding="utf-8"))
    assert dsh_out[0]["config"]["providers"]["estate"]["apiKeyEnv"] == "PENNYD_API_KEY"
    assert (
        dsh_out[0]["config"]["providers"]["estate"]["baseURL"]
        == "https://llm.meridianlabs.cloud/v1"
    )


@pytest.mark.parametrize(
    "mutant",
    [
        'key_env = "LITELLM_API_KEY"\n',
        "resources:\n  - litellm.yaml\n",
        'data["model"] = "litellm/glm"\n',
        'base_url = "https://llm.mumchimp.com/v1"\n',
        "backendRefs:\n  - name: litellm\n",
    ],
)
def test_gate_refuses_reintroduced_litellm_mutant(mutant):
    """Falsifier (AGENTS.md §9 Law 1): a gate that cannot fail is not a gate."""
    hits = scan_text("platform/llm/mutant.yaml", mutant)
    assert hits, f"Gate failed to reject LiteLLM mutant: {mutant!r}"
