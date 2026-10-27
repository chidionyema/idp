"""The laptop's road to the cluster temporal.

The estate's SessionWorkflow master is the cluster temporal
(docs/specs/2026-10-24-estate-cloud-migration-plan.md, phase 3). The laptop
cannot resolve in-cluster DNS and the mesh Service's EXTERNAL-IP is pending, so
the road is a port-forward job. These tests hold that road's shape: the script
exists and binds loopback only, the port it binds is declared in the estate's
port registry, and the launchd template passes the plist gate.
"""

from __future__ import annotations

import re
import stat
import subprocess
import sys
from pathlib import Path

import yaml

IDP = Path(__file__).resolve().parents[1]
SCRIPT = IDP / "bin" / "temporal-forward-launchd"
TEMPLATE = IDP / "launchd" / "ai.estate.temporal-forward.plist.tmpl"
PORT = 16223


def test_the_forward_script_is_there_and_runs():
    assert SCRIPT.is_file(), "bin/temporal-forward-launchd is missing"
    assert SCRIPT.stat().st_mode & stat.S_IXUSR, "the forward script is not executable"


def test_the_forward_binds_loopback_only_and_hardcodes_no_endpoint():
    text = SCRIPT.read_text()
    assert "--address 127.0.0.1" in text, "the forward must bind loopback only (R20)"
    assert "port-forward" in text
    # sovereign/CONTRACT.md: no host:port literal in code.
    assert not re.search(r"\b\d{1,3}(?:\.\d{1,3}){3}:\d+\b", text)


def test_the_port_the_forward_binds_is_declared_in_the_registry():
    reg = yaml.safe_load((IDP / "catalog" / "ports.yaml").read_text()) or {}
    rows = {int(e["port"]): e for e in reg.get("ports") or []}
    assert PORT in rows, f"{PORT} is not declared in catalog/ports.yaml"
    assert rows[PORT]["bind"] == "127.0.0.1"
    assert rows[PORT]["service"] == "temporal-frontend"


def test_the_plist_template_passes_the_plist_gate():
    assert TEMPLATE.is_file(), "the temporal forward has no launchd template"
    run = subprocess.run(
        [sys.executable, str(IDP / "bin" / "plist-gate"), str(TEMPLATE)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert run.returncode == 0, run.stdout + run.stderr
