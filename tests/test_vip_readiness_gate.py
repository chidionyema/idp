"""Falsifiers for VIP Production-Readiness, Anti-Cheat, and Instruction-Level Gate."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOD_PATH = ROOT / "platform" / "estate" / "gates" / "vip_readiness_gate.py"

_spec = importlib.util.spec_from_file_location("vip_readiness_gate", MOD_PATH)
assert _spec and _spec.loader
gate = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = gate
_spec.loader.exec_module(gate)


def test_anti_cheat_rejects_assertion_drop_skip_tautology_and_mocked_integration():
    base_test = "def test_a():\n    assert 1 + 1 == 2\n    assert 2 + 2 == 4\n"
    weakened = "def test_a():\n    assert 1 + 1 == 2\n"
    f_drop = gate.check_anti_cheat_diff(
        path="tests/test_sample.py", base_text=base_test, head_text=weakened
    )
    assert any(f.rule == "CHEAT_ASSERTION_DROP" for f in f_drop)

    skipped = "@pytest.mark.skip\ndef test_a():\n    assert 1 + 1 == 2\n    assert 2 + 2 == 4\n"
    f_skip = gate.check_anti_cheat_diff(
        path="tests/test_sample.py", base_text=base_test, head_text=skipped
    )
    assert any(f.rule == "CHEAT_TEST_SKIP_ADDED" for f in f_skip)

    taut = "def test_a():\n    assert True\n    assert 2 + 2 == 4\n"
    f_taut = gate.check_anti_cheat_diff(
        path="tests/test_sample.py", base_text=base_test, head_text=taut
    )
    assert any(f.rule == "CHEAT_TAUTOLOGY_ASSERTION" for f in f_taut)

    mocked = "from unittest.mock import MagicMock\ndef test_live():\n    m = MagicMock()\n    assert m\n"
    f_mock = gate.check_anti_cheat_diff(
        path="tests/test_live_integration.py", base_text="", head_text=mocked
    )
    assert any(f.rule == "CHEAT_MOCK_IN_INTEGRATION_TEST" for f in f_mock)


def test_anti_cheat_rejects_placeholder_theatre_and_merdian_brand_typo():
    findings = gate.check_anti_cheat_diff(
        path="web/app/page.tsx",
        base_text="export default () => <h1>Meridian Intelligence</h1>",
        head_text="export default () => <h1>Merdian Intelligence -- Coming Soon</h1>",
    )
    assert any(f.rule == "VIP_PLACEHOLDER_OR_BRAND_REGRESSION" for f in findings)


def test_vip_founder_experience_rejects_toil_leaks_and_unproved_done():
    bad_surface = (
        "DONE! Please paste your API key into http://127.0.0.1:3000/setup "
        "and inspect /Users/roseonyema/tmp.log.\n"
        "Traceback (most recent call last):\n  RuntimeError: boom"
    )
    rules = {f.rule for f in gate.check_vip_founder_experience(bad_surface)}
    assert {
        "VIP_SECRET_ASK_FORBIDDEN",
        "VIP_LOOPBACK_SURFACE_LEAK",
        "VIP_LOCAL_PATH_LEAK",
        "VIP_RAW_TRACEBACK_LEAK",
        "VIP_UNPROVED_COMPLETION_CLAIM",
    }.issubset(rules)

    good_surface = (
        "OPERATING: Cloud executor admitted and verified on https://live.meridianlabs.cloud/health "
        "(commit 2b554fe9f, sha256: 7e77fb26695e6abc). Nothing requires founder action."
    )
    assert gate.check_vip_founder_experience(good_surface) == []


def test_instruction_contract_enforces_prompt_level_invariants_and_rejects_globs():
    vague = "Objective: make things better\nScope: platform/**\n"
    rules = {f.rule for f in gate.check_instruction_contract(vague)}
    assert {
        "PROMPT_MISSING_FUNCTIONAL_FALSIFIER",
        "PROMPT_MISSING_NONFUNCTIONAL_VIP",
        "PROMPT_MISSING_OPERATING_PROOF",
        "PROMPT_UNBOUNDED_SCOPE_GLOB",
    }.issubset(rules)

    strict_prompt = (
        "Objective: Register antigravity runtime in runtimes.json without breaking existing runtimes.\n"
        "Scope: platform/estate/memory/runtimes.json, tests/test_estate_memory_install.py\n"
        "Falsifier: pytest tests/test_estate_memory_install.py fails without entry and passes with it.\n"
        "VIP: Zero founder setup steps; antigravity boots with estate-memory MCP under 2s latency.\n"
        "Proof-of-operating: estate-memory MCP answers tools/list and Greenlane merges to main.\n"
    )
    assert gate.check_instruction_contract(strict_prompt) == []


def test_cli_returns_blind_exit_2_on_missing_input_and_exit_0_on_valid_prompt(
    tmp_path: Path,
):
    blind = subprocess.run(
        [
            sys.executable,
            str(MOD_PATH),
            "prompt",
            "--file",
            str(tmp_path / "absent.md"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert blind.returncode == 2
    assert json.loads(blind.stdout)["verdict"] == "BLIND"

    p = tmp_path / "mission.md"
    p.write_text(
        "Objective: Ship bridge\n"
        "Scope: platform/estate-live-state/scripts/nats-bridge.mjs\n"
        "Accept: node --test passes 5/5\n"
        "VIP: Zero loopback exposure, p95 < 500ms, BLIND on failure\n"
        "Operating-proof: GET https://live.meridianlabs.cloud/health returns 200\n",
        encoding="utf-8",
    )
    ok = subprocess.run(
        [sys.executable, str(MOD_PATH), "prompt", "--file", str(p)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok.returncode == 0
    assert json.loads(ok.stdout)["verdict"] == "PASS"
