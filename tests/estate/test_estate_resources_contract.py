"""Contract falsifier for catalog/estate-resources.json (Greater Beast universal topology R_t, #8746)."""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess

LEDGER_PATH = (
    pathlib.Path(__file__).resolve().parents[2] / "catalog" / "estate-resources.json"
)


def test_estate_resources_ledger_covers_all_greater_beast_classes() -> None:
    ledger = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
    assert ledger["schema_version"] >= 2
    resources = ledger["resources"]
    assert len(resources) >= 18
    ids = [r["id"] for r in resources]
    assert len(ids) == len(set(ids)), "duplicate resource ids"

    required_classes = {
        "legion",
        "web-agents",
        "desktop-agents",
        "browsers",
        "cloud-workers",
        "models",
        "infrastructure",
        "research",
        "future-platforms",
    }
    classes = {r["resource_class"] for r in resources}
    assert required_classes.issubset(classes), required_classes - classes


def test_estate_resources_ledger_enforces_scoped_contracts_and_blocks_opaque_sessions() -> (
    None
):
    ledger = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
    by_id = {r["id"]: r for r in ledger["resources"]}

    assert by_id["opaque-web-sessions"]["status"] == "UNCONTROLLABLE"
    assert by_id["opaque-web-sessions"]["mobilisable"] is False
    assert by_id["oke-cluster"]["status"] == "RETIRED"
    assert by_id["oke-cluster"]["mobilisable"] is False
    assert by_id["live-state-edge"]["status"] == "OPERATIONAL"
    assert by_id["beast-runtime"]["status"] == "OPERATIONAL"

    for r in ledger["resources"]:
        assert isinstance(r["mobilisable"], bool), r["id"]
        assert isinstance(r["authority_scope"], str) and r["authority_scope"], r["id"]
        assert isinstance(r["actuator"], str) and r["actuator"], r["id"]
        if r["status"] in ("UNCONTROLLABLE", "RETIRED"):
            assert r["mobilisable"] is False, f"{r['id']} must not be mobilisable"


def test_the_phone_run_proves_the_portal_the_ledger_retired() -> None:
    """idp#9231: the mobile suite drives the deployed portal; while the ledger says its origin is
    retired the run proves the host has no origin instead of failing every backstage change on a
    525, and the phone suite runs again once the portal is re-homed. deployed-portal.check.mjs is the falsifier (6 cases)."""
    ledger = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
    portal = {r["id"]: r for r in ledger["resources"]}["backstage-portal"]
    assert portal["status"] == "RETIRED" and portal["mobilisable"] is False
    node = shutil.which("node")
    assert node, "node is required to run the phone suite's ledger check"
    check = (
        LEDGER_PATH.parents[1]
        / "backstage/packages/app/e2e-tests/deployed-portal.check.mjs"
    )
    out = subprocess.run(  # noqa: S603 - fixed argv
        [node, "--experimental-strip-types", "--no-warnings", str(check)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert out.returncode == 0 and "# fail 0" in out.stdout, out.stdout + out.stderr
