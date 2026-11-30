"""Falsifiers for the 4-Barrier Estate Control Barrier Function (CBF) gate."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "platform" / "estate" / "gates" / "cbf_barriers.py"

_SPEC = importlib.util.spec_from_file_location("estate_cbf_barriers", SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = _MOD
_SPEC.loader.exec_module(_MOD)

check_cbf1_billing_isolation = _MOD.check_cbf1_billing_isolation
check_cbf2_cockpit_bulkhead = _MOD.check_cbf2_cockpit_bulkhead
check_cbf3_disk_quota = _MOD.check_cbf3_disk_quota
check_cbf4_non_proxy_settlement = _MOD.check_cbf4_non_proxy_settlement
check_cbf5_no_hardcoded_policy = _MOD.check_cbf5_no_hardcoded_policy
load_founder_config = _MOD.load_founder_config
enforce_ring_buffer = _MOD.enforce_ring_buffer
run_selftest = _MOD.run_selftest


def test_repo_providers_satisfy_cbf1_billing_isolation() -> None:
    """Live tree invariant: platform/llm/pennyd/providers must have 0 cross-class collisions."""
    report = check_cbf1_billing_isolation(
        ROOT / "platform" / "llm" / "pennyd" / "providers"
    )
    assert report.status == "SAFE", [v.to_dict() for v in report.violations]
    assert report.margin == 0.0
    assert report.metrics["cross_class_edges"] == 0


def test_cbf1_refuses_cross_class_fallback_and_harness_leak(tmp_path: Path) -> None:
    providers = tmp_path / "providers"
    providers.mkdir()
    (providers / "deepseek.toml").write_text(
        'id = "deepseek"\nbase_url = "https://api.deepseek.com"\n'
        '[billing]\nkind = "metered"\n'
        '[[models]]\nid = "deepseek-flash"\nclass = "paid"\n'
        'fallbacks = ["zai/glm-5.3-flash"]\n',
        encoding="utf-8",
    )
    (providers / "zai.toml").write_text(
        'id = "zai"\nbase_url = "https://api.z.ai/api/coding/paas/v4"\n'
        '[[models]]\nid = "glm-5.3-flash"\nclass = "paid"\n'
        'fallbacks = ["deepseek/deepseek-flash"]\n',
        encoding="utf-8",
    )

    home = tmp_path / "home"
    (home / ".claude").mkdir(parents=True)
    (home / ".claude" / "settings.json").write_text(
        json.dumps({"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:4200"}}),
        encoding="utf-8",
    )
    (home / ".codex").mkdir(parents=True)
    (home / ".codex" / "config.toml").write_text(
        'model_provider = "estate_litellm"\n', encoding="utf-8"
    )

    report = check_cbf1_billing_isolation(providers, home=home)
    rules = {v.rule for v in report.violations}
    assert report.status == "BREACH"
    assert report.margin < 0
    assert "CBF_BILLING_UNDECLARED_SUBSCRIPTION" in rules
    assert "CBF_BILLING_CROSS_CLASS_COLLISION" in rules
    assert "CBF_BILLING_HARNESS_LEAK" in rules


def test_cbf2_refuses_shared_fate_router_and_duplicate_launchagent(
    tmp_path: Path,
) -> None:
    bad_surface = tmp_path / "recover.sh"
    bad_surface.write_text(
        "#!/usr/bin/env bash\nset -euo pipefail\ncurl http://127.0.0.1:4200/health\n",
        encoding="utf-8",
    )
    agents = tmp_path / "LaunchAgents"
    daemons = tmp_path / "LaunchDaemons"
    agents.mkdir()
    daemons.mkdir()
    (daemons / "ai.estate.dsh-web.plist").write_text("<plist/>", encoding="utf-8")
    (agents / "com.estate.dsh-web.plist").write_text("<plist/>", encoding="utf-8")

    bad_report = check_cbf2_cockpit_bulkhead(
        [bad_surface], launch_agents_dir=agents, launch_daemons_dir=daemons
    )
    rules = {v.rule for v in bad_report.violations}
    assert bad_report.status == "BREACH"
    assert "CBF_BULKHEAD_SHARED_FATE_ROUTER" in rules
    assert "CBF_BULKHEAD_DUPLICATE_SUPERVISOR" in rules

    good_surface = tmp_path / "recover_safe.sh"
    good_surface.write_text(
        "#!/usr/bin/env bash\n# degraded BLIND fallback if 127.0.0.1:4200 is down\n"
        "curl -fsS http://127.0.0.1:4200/health || echo BLIND\n",
        encoding="utf-8",
    )
    (agents / "com.estate.dsh-web.plist").unlink()
    good_report = check_cbf2_cockpit_bulkhead(
        [good_surface], launch_agents_dir=agents, launch_daemons_dir=daemons
    )
    assert good_report.status == "SAFE"
    assert good_report.margin == 0.0


def test_cbf3_disk_quota_refuses_breach_and_ring_buffer_sheds_to_safe(
    tmp_path: Path,
) -> None:
    logs = tmp_path / "dsh-logs"
    logs.mkdir()
    (logs / "web.err.log").write_bytes(b"E" * 4096)
    for idx in range(15):
        (logs / f"startup-2026-11-29T00-{idx:02d}.log").write_bytes(b"S" * 512)

    bad = check_cbf3_disk_quota(
        tmp_path,
        ceiling_pct=80.0,
        min_free_mb=4096,
        subsystem_caps={logs: 2048},
        fs_override=(100000, 3000),
    )
    rules = {v.rule for v in bad.violations}
    assert bad.status == "BREACH"
    assert bad.margin == -17.0
    assert "CBF_DISK_UTILISATION_BREACH" in rules
    assert "CBF_DISK_HEADROOM_FLOOR_BREACH" in rules
    assert "CBF_DISK_SUBSYSTEM_CEILING_BREACH" in rules

    shed = enforce_ring_buffer(logs, max_file_bytes=256, keep_startup=2)
    assert shed["truncated_files"] == 1
    assert shed["pruned_files"] == 13
    assert shed["bytes_reclaimed"] > 9000

    good = check_cbf3_disk_quota(
        tmp_path,
        ceiling_pct=80.0,
        min_free_mb=4096,
        subsystem_caps={logs: 2048},
        fs_override=(100000, 30000),
    )
    assert good.status == "SAFE"
    assert good.margin == 10.0


def test_cbf4_refuses_proxy_green_and_admits_direct_target() -> None:
    targets = ROOT / "platform" / "deploy" / "targets.json"
    bad_proxy = check_cbf4_non_proxy_settlement(
        ["platform/estate/gates/cbf_barriers.py"],
        "GET https://live.meridianlabs.cloud/health expect 200 within 30m",
        targets,
    )
    assert bad_proxy.status == "BREACH"
    assert any(v.rule == "CBF_PROXY_GREEN_URL_REFUSED" for v in bad_proxy.violations)

    bad_loopback = check_cbf4_non_proxy_settlement(
        ["platform/estate/gates/cbf_barriers.py"],
        "GET http://127.0.0.1:3080/health expect 200 within 30m",
        targets,
    )
    assert bad_loopback.status == "BREACH"
    assert any(
        v.rule == "CBF_PROXY_INSECURE_OR_LOOPBACK" for v in bad_loopback.violations
    )

    good_worker = check_cbf4_non_proxy_settlement(
        ["platform/estate-live-state/src/index.ts"],
        "GET https://live.meridianlabs.cloud/health expect 200 within 30m",
        targets,
    )
    assert good_worker.status == "SAFE"

    good_direct = check_cbf4_non_proxy_settlement(
        ["platform/estate/gates/cbf_barriers.py"],
        "GET https://raw.githubusercontent.com/chidionyema/idp/main/"
        'platform/estate/gates/cbf_barriers.py expect 200 contains "CBF_BILLING_CROSS_CLASS_COLLISION" within 30m',
        targets,
    )
    assert good_direct.status == "SAFE"


def test_cbf5_refuses_hardcoded_paths_ports_models_and_reads_founder_config(
    tmp_path: Path,
) -> None:
    bad = check_cbf5_no_hardcoded_policy(
        {
            "platform/orchestrator/worker.py": [
                'REPO = "/Users/founder/Documents/code/idp"',
                'ROUTER = "http://127.0.0.1:4200/v1/chat"',
                'MODEL = "MiniMax-M3"',
            ]
        }
    )
    rules = {v.rule for v in bad.violations}
    assert bad.status == "BREACH"
    assert bad.margin == -3.0
    assert "CBF_HARDCODED_PERSONAL_PATH" in rules
    assert "CBF_HARDCODED_LOCAL_PORT" in rules
    assert "CBF_HARDCODED_MODEL_LITERAL" in rules

    good = check_cbf5_no_hardcoded_policy(
        {
            "platform/orchestrator/worker.py": [
                'router = os.environ.get("ESTATE_ROUTER_URL", "http://127.0.0.1:4200")',
                'model = os.environ.get("ESTATE_MODEL", cfg["model"])',
            ],
            "tests/test_demo.py": ['REPO = "/Users/founder/demo"'],
        }
    )
    assert good.status == "SAFE"
    assert good.margin == 0.0

    (tmp_path / "policy").mkdir()
    (tmp_path / "policy" / "founder-config.v1.json").write_text(
        json.dumps(
            {"schema": "founder_config_v1", "disk_barrier": {"ceiling_pct": 75.0}}
        ),
        encoding="utf-8",
    )
    loaded = load_founder_config(tmp_path)
    assert loaded["disk_barrier"]["ceiling_pct"] == 75.0


def test_selftest_and_optimus_cli() -> None:
    ok, notes = run_selftest()
    assert ok is True, notes
    assert len(notes) == 10

    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--optimus"],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "optimus.cbf.barriers_enforced=1"
