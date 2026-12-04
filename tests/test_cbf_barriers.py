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
check_cbf6_zero_spof_and_route_truth = _MOD.check_cbf6_zero_spof_and_route_truth
check_cbf7_dynamic_stability = _MOD.check_cbf7_dynamic_stability
evaluate_dynamic_cbf = _MOD.evaluate_dynamic_cbf
verify_lyapunov_progress = _MOD.verify_lyapunov_progress
check_queue_stability = _MOD.check_queue_stability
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


def test_cbf4_refuses_generic_health_without_needle() -> None:
    """Falsifier: check_cbf4_non_proxy_settlement refuses generic /health URLs
    without a contains needle (rule CBF_PROXY_GENERIC_HEALTH_REFUSED)."""
    targets = ROOT / "platform" / "deploy" / "targets.json"
    bad_generic = check_cbf4_non_proxy_settlement(
        ["platform/estate/gates/cbf_barriers.py"],
        "GET https://example.com/health expect 200 within 30m",
        targets,
    )
    assert bad_generic.status == "BREACH"
    assert any(
        v.rule == "CBF_PROXY_GENERIC_HEALTH_REFUSED" for v in bad_generic.violations
    )


def test_cbf5_refuses_hardcoded_literals_and_admits_policy_config() -> None:
    bad = check_cbf5_no_hardcoded_policy(
        {
            "platform/orchestrator/run.py": [
                'HOME = "/Users/alice/Documents/code/idp"',
                'MODEL = "deepseek-flash"',
                'URL = "http://127.0.0.1:4200/v1"',
            ]
        }
    )
    rules = {v.rule for v in bad.violations}
    assert bad.status == "BREACH"
    assert "CBF_HARDCODED_PERSONAL_PATH" in rules
    assert "CBF_HARDCODED_MODEL_LITERAL" in rules
    assert "CBF_HARDCODED_LOCAL_PORT" in rules

    good = check_cbf5_no_hardcoded_policy(
        {
            "platform/orchestrator/run.py": [
                'root = Path.home() / "Documents" / "code" / "idp"',
                'url = os.environ.get("ROUTER_URL", "http://127.0.0.1:4200")',
            ]
        }
    )
    assert good.status == "SAFE"


def test_cbf6_refuses_spof_unbound_525_door_and_dof_drift(tmp_path: Path) -> None:
    (tmp_path / "platform" / "ladder").mkdir(parents=True)
    (tmp_path / "platform" / "deploy").mkdir(parents=True)
    (tmp_path / "platform" / "estate-live-state").mkdir(parents=True)
    (tmp_path / "catalog").mkdir(parents=True)
    (tmp_path / "platform" / "estate-live-state" / "wrangler.toml").write_text(
        'name = "estate-live-state"\n[[routes]]\npattern = "live.example.test/*"\n',
        encoding="utf-8",
    )
    (tmp_path / "platform" / "deploy" / "targets.json").write_text(
        json.dumps(
            {
                "cloudflare_workers": [
                    {
                        "name": "estate-live-state",
                        "dir": "platform/estate-live-state",
                        "url": "https://live.example.test",
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "catalog" / "dof-registry.json").write_text(
        json.dumps(
            {"components": {"estate-doors": {"repairScope": ["bin/idp-oke-*"]}}}
        ),
        encoding="utf-8",
    )
    (tmp_path / "platform" / "ladder" / "critical-lanes.json").write_text(
        json.dumps(
            {
                "zone_default": "mumchimp.com",
                "services": [
                    {
                        "service": "estate-doors",
                        "legs": [
                            {
                                "name": "unbound",
                                "provider": "cloudflare",
                                "role": "primary",
                                "state": "active",
                                "url": "https://unbound.{zone}/health",
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    bad = check_cbf6_zero_spof_and_route_truth(tmp_path, strict_dof_scope=True)
    rules = {v.rule for v in bad.violations}
    assert bad.status == "BREACH"
    assert "CBF_ZERO_SPOF_RETIRED_ZONE" in rules
    assert "CBF_ZERO_SPOF_SINGLE_PROVIDER" in rules
    assert "CBF_ROUTE_TRUTH_UNBOUND_HOST" in rules
    assert "CBF_DOF_REPAIR_SCOPE_DRIFT" in rules


def test_cbf7_dynamic_forward_invariance_lyapunov_and_queue_stability() -> None:
    """CBF-7 matches canonical Rust meridian-control test vectors byte-for-byte."""
    # Preemptive trigger: h_disk = +500 > 0, but h_dot + gamma*h = -400 + 250 = -150 < 0.
    preemptive = evaluate_dynamic_cbf(
        disk_free_mb=2000.0,
        disk_delta_mb_per_min=-400.0,
        swap_used_mb=300.0,
        swap_delta_mb_per_min=0.0,
        load_1m=3.0,
        active_heavy_sessions=1,
    )
    assert preemptive["safe_for_local_heavy_work"] is False
    assert preemptive["h_disk"] == 500.0
    assert preemptive["cbf_disk_margin"] == -150.0
    assert preemptive["required_reflex"] == "PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI"

    # Non-finite input must fail closed as BLIND.
    blind = check_cbf7_dynamic_stability(
        host_state={"disk_free_mb": float("nan"), "disk_delta_mb_per_min": 0.0}
    )
    assert blind.status == "BLIND"

    # Lyapunov and queue stability RED + GREEN parity.
    assert verify_lyapunov_progress(10.0, 7.0, 1.0)[0] is True
    assert "ERR_LYAPUNOV_NON_CONVERGENT" in verify_lyapunov_progress(10.0, 9.5, 1.0)[2]
    assert check_queue_stability(4.0, 8.0) == (True, 0.5, "OK")
    assert "ERR_QUEUE_CERTIFIER_STALLED" in check_queue_stability(1.0, 0.0)[2]
    assert "ERR_QUEUE_UNSTABLE_BACKPRESSURE" in check_queue_stability(8.0, 8.0)[2]

    nominal = check_cbf7_dynamic_stability(
        host_state={
            "disk_free_mb": 5000.0,
            "disk_delta_mb_per_min": -50.0,
            "swap_used_mb": 200.0,
            "swap_delta_mb_per_min": 10.0,
            "load_1m": 2.5,
            "active_heavy_sessions": 1,
        },
        lyapunov=(10.0, 7.0, 1.0),
        queue_rates=(4.0, 8.0),
    )
    assert nominal.status == "SAFE"
    assert nominal.metrics["required_reflex"] == "NOMINAL_LOCAL_ALLOWED"
    assert nominal.metrics["cbf_disk_margin"] == 1700.0
    assert nominal.metrics["cbf_swap_margin"] == 640.0


def test_selftest_and_optimus_cli() -> None:
    ok, notes = run_selftest()
    assert ok is True, notes
    assert len(notes) == 14

    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--optimus"],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "optimus.cbf.barriers_enforced=1"
