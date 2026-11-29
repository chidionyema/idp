"""Falsifiers: CBF-1/CBF-4 wiring into bin/claim-gate and bin/idp-production-readiness."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _load_script(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    loader.exec_module(mod)
    return mod


def test_claim_gate_refuses_proxy_green_url_for_untouched_worker() -> None:
    """CBF-4: bin/claim-gate must refuse live.meridianlabs.cloud/health for unrelated bin/ files."""
    cg = _load_script("claim_gate_cbf_test", ROOT / "bin" / "claim-gate")
    proxy_contract = (
        "SHIP-CONTRACT\n"
        "accept: GET https://live.meridianlabs.cloud/health expect 200 within 30m\n"
        "optimus: claims.ship_contract_enforced baseline=1 target=1\n"
        "failure-classes: landed-reported-as-operational\n"
        "debug-pack: DBG-022\n"
    )
    bad = cg.contract_problems(
        "chidionyema/idp#9999",
        [proxy_contract],
        head="",
        files=["bin/claim-gate"],
    )
    assert any("CBF_PROXY_GREEN_URL_REFUSED" in p for p in bad), bad

    good_worker = cg.contract_problems(
        "chidionyema/idp#9999",
        [proxy_contract],
        head="",
        files=["platform/estate-live-state/src/index.mjs"],
    )
    assert good_worker == [], good_worker

    direct_contract = (
        "SHIP-CONTRACT\n"
        "accept: GET https://raw.githubusercontent.com/chidionyema/idp/main/bin/claim-gate "
        'expect 200 contains "CBF_PROXY_GREEN_URL_REFUSED" within 30m\n'
        "optimus: claims.ship_contract_enforced baseline=1 target=1\n"
        "failure-classes: landed-reported-as-operational\n"
        "debug-pack: DBG-022\n"
    )
    good_direct = cg.contract_problems(
        "chidionyema/idp#9999",
        [direct_contract],
        head="",
        files=["bin/claim-gate"],
    )
    assert good_direct == [], good_direct


def test_production_readiness_refuses_billing_class_collision(tmp_path: Path) -> None:
    """CBF-1: bin/idp-production-readiness must refuse cross-class provider fallbacks."""
    repo = tmp_path / "repo"
    (repo / "bin").mkdir(parents=True)
    (repo / "platform" / "estate" / "gates").mkdir(parents=True)
    (repo / "platform" / "llm" / "pennyd" / "providers").mkdir(parents=True)
    (repo / "tests").mkdir(parents=True)

    shutil.copy2(
        ROOT / "bin" / "idp-production-readiness",
        repo / "bin" / "idp-production-readiness",
    )
    (repo / "bin" / "idp-production-readiness").chmod(0o755)
    shutil.copy2(
        ROOT / "platform" / "estate" / "gates" / "vip_readiness_gate.py",
        repo / "platform" / "estate" / "gates" / "vip_readiness_gate.py",
    )
    shutil.copy2(
        ROOT / "platform" / "estate" / "gates" / "cbf_barriers.py",
        repo / "platform" / "estate" / "gates" / "cbf_barriers.py",
    )

    (repo / "platform" / "llm" / "pennyd" / "providers" / "deepseek.toml").write_text(
        'id = "deepseek"\nbase_url = "https://api.deepseek.com"\n'
        '[billing]\nkind = "metered"\n'
        '[[models]]\nid = "deepseek-flash"\nclass = "paid"\n'
        'fallbacks = ["zai/glm-5.3-flash"]\n',
        encoding="utf-8",
    )
    (repo / "platform" / "llm" / "pennyd" / "providers" / "zai.toml").write_text(
        'id = "zai"\nbase_url = "https://api.z.ai/api/coding/paas/v4"\n'
        '[billing]\nkind = "subscription"\n'
        '[[models]]\nid = "glm-5.3-flash"\nclass = "paid"\n',
        encoding="utf-8",
    )

    res = subprocess.run(
        ["bash", str(repo / "bin" / "idp-production-readiness")],
        cwd=repo,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert res.returncode == 1, res.stdout + res.stderr
    assert "CBF_BILLING_CROSS_CLASS_COLLISION" in (res.stderr + res.stdout)
