"""Every test file is executed by something CI runs, or it is named here and may only leave (idp#9130).

The class: a test exists, nothing runs it, it rots, and it reads as coverage. Measured 2026-12-03:
30 test files were reached by no workflow, no bin/idp-ci rung and no pytest wrapper, among them
forge/tests (2 guards had silently broken on main), bin/tests (5 of 14 failing on main),
platform/public-sites-edge/test and platform/prospector/test (the website and Mumchimp deploys).

"Reached" is read from the text CI actually runs: a file under a root pytest collects for the
main suite, or a path (the file, or a package directory of two or more segments that holds it)
named in a workflow, bin/idp-ci or a tests/ wrapper. KNOWN_UNBOUND is a ratchet: a new test file
that nothing reaches fails here, and a listed file that becomes reached must be deleted from the
list, so the list only shrinks.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COLLECTED_ROOTS = ("tests/", "sovereign/tests/", "factory/tests/")
TEST_FILE = re.compile(r"(^|/)(test_[^/]+\.(py|mjs|js|ts)|[^/]+\.test\.(mjs|js|ts))$")
IGNORED = re.compile(r"(^tests/(fixtures|browser)/|node_modules|/fixtures/)")

KNOWN_UNBOUND = frozenset(
    {
        "bin/tests/test_cloudflare_bootstrap_preflight.py",
        "bin/tests/test_cloudflare_r2_bootstrap.py",
        "experiments/model-evolution/evaluator.test.mjs",
        "forge/tests/test_collect_ci_runs.py",
        "forge/tests/test_export_gguf.py",
        "forge/tests/test_forge.py",
        "forge/tests/test_kaggle_app.py",
        "intake/deterministic-decision-memory-quarantine-v1/tests/test_deterministic_decision_and_memory_quarantine.py",
        "intake/geometry-topology-chronos-integration-v2/tests/test_geometry_topology_chronos.py",
        "intake/nasa-google-autonomy-proof-gate-v1/tests/test_nasa_google_fund_release_gate.py",
        "intake/root-cause-persistent-law-v1/tests/test_persistent_laws.py",
        "ops/aistudio/genesis-mycelium.test.mjs",
        "ops/aistudio/web_agent_direct_drop.test.mjs",
        "packages/method_selector/tests/test_method_selector_features.py",
        "packages/method_selector/tests/test_select.py",
        "packages/voice/test/conversation.test.ts",
        "sovereign/attach/test_attach.py",
        "sovereign/cockpit/test_auth.py",
        "sovereign/cockpit/test_config_keys.py",
        "sovereign/cockpit/test_server.py",
        "sovereign/intake/test_intake.py",
        "sovereign/presence/test_presence.py",
        "sovereign/shadow/test_branching_params.py",
        "sovereign/shadow/test_shadow.py",
        "sovereign/sidecar/test_consensus.py",
        "sovereign/sidecar/test_dualread.py",
        "sovereign/sidecar/test_sidecar.py",
        "sovereign/trust/test_trust.py",
    }
)


def _runner_text() -> str:
    paths = [
        *ROOT.glob(".github/workflows/*.yml"),
        ROOT / "bin" / "idp-ci",
        *ROOT.glob("tests/**/*.py"),
    ]
    # This file names every unbound test; reading it as a runner would bind them all.
    me = Path(__file__).resolve()
    return "\n".join(
        p.read_text(encoding="utf-8", errors="ignore")
        for p in paths
        if p.is_file() and p.resolve() != me
    )


def _reached(rel: str, text: str) -> bool:
    if rel.startswith(COLLECTED_ROOTS) or rel in text:
        return True
    parts = rel.split("/")
    for i in range(len(parts) - 1, 1, -1):
        d = "/".join(parts[:i])
        if any(d + end in text for end in ("/", '"', "'", "\n")):
            return True
    return False


def _unbound() -> set[str]:
    listed = subprocess.run(  # noqa: S603
        ["git", "ls-files"],  # noqa: S607
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    ).stdout.splitlines()
    text = _runner_text()
    return {
        f
        for f in listed
        if TEST_FILE.search(f) and not IGNORED.search(f) and not _reached(f, text)
    }


def test_no_new_test_file_is_left_without_a_runner() -> None:
    new = sorted(_unbound() - KNOWN_UNBOUND)
    assert not new, f"test files nothing in CI runs (bind them or they rot): {new}"


def test_the_known_list_only_shrinks() -> None:
    present = {f for f in KNOWN_UNBOUND if (ROOT / f).exists()}
    now_reached = sorted(present - _unbound())
    gone = sorted(KNOWN_UNBOUND - present)
    assert not now_reached, (
        f"now reached by CI, so remove them from KNOWN_UNBOUND: {now_reached}"
    )
    assert not gone, f"deleted files still listed in KNOWN_UNBOUND: {gone}"


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(f"optimus.tests.unbound_test_files {len(_unbound())}")
