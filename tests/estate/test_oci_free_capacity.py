"""Falsifier for platform/estate/libexec/oci-free-capacity.sh, the read-only placement door.

The door turns twelve OCI compute-capacity-report reads into one exit code that agents act on
instead of asking the founder where something can run (idp#8903). A wrong exit code sends an
agent to build on capacity that is not there, or hides capacity that is. Each case below runs
the real script against a fake `oci` on PATH that answers from a table, so no OCI account is
touched.

    pytest tests/estate/test_oci_free_capacity.py
    python3 tests/estate/test_oci_free_capacity.py --optimus   # prints the wrong-verdict count
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DOOR = ROOT / "platform/estate/libexec/oci-free-capacity.sh"

FAKE_OCI = """#!/usr/bin/env python3
import json, os, re, sys
a = sys.argv[1:]
spec = json.loads(a[a.index("--shape-availabilities") + 1])[0]
ad = a[a.index("--availability-domain") + 1][-1]
shape = spec["instanceShape"].split(".", 2)[-1]
cfg = spec.get("instanceShapeConfig")
key = f"{shape}:{cfg['ocpus']}:AD-{ad}" if cfg else f"{shape}:AD-{ad}"
table = json.loads(os.environ["FAKE_OCI_TABLE"])
print(table.get(key, os.environ["FAKE_OCI_DEFAULT"]))
"""

OUT = "OUT_OF_HOST_CAPACITY"

# (name, table, default, tenancy present, expected exit)
CASES = [
    ("everything full", {}, OUT, True, 3),
    (
        "micro AD-2 only (measured 2026-11-30)",
        {"E2.1.Micro:AD-2": "AVAILABLE", "E2.1.Micro:AD-3": "HARDWARE_NOT_SUPPORTED"},
        OUT,
        True,
        4,
    ),
    (
        "smallest A1 in AD-1 beats the micro",
        {"A1.Flex:1:AD-1": "AVAILABLE", "E2.1.Micro:AD-2": "AVAILABLE"},
        OUT,
        True,
        0,
    ),
    (
        "HARDWARE_NOT_SUPPORTED is a known answer, not blind",
        {"E2.1.Micro:AD-3": "HARDWARE_NOT_SUPPORTED"},
        OUT,
        True,
        3,
    ),
    (
        "an unparseable read with nothing placeable is BLIND",
        {"A1.Flex:4:AD-2": "ServiceError: NotAuthenticated"},
        OUT,
        True,
        2,
    ),
    ("no tenancy in ~/.oci/config is BLIND", {}, OUT, False, 2),
]


def run_case(table: dict, default: str, tenancy: bool) -> int:
    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        (t / "bin").mkdir()
        fake = t / "bin/oci"
        fake.write_text(FAKE_OCI)
        fake.chmod(0o755)
        (t / ".oci").mkdir()
        (t / ".oci/config").write_text(
            "[DEFAULT]\ntenancy=ocid1.tenancy.oc1..fake\n" if tenancy else "[DEFAULT]\n"
        )
        env = {
            "HOME": str(t),
            "PATH": f"{t / 'bin'}:{os.environ.get('PATH', '/usr/bin:/bin')}",
            "FAKE_OCI_TABLE": json.dumps(table),
            "FAKE_OCI_DEFAULT": default,
        }
        return subprocess.run(
            ["bash", str(DOOR)], env=env, capture_output=True, text=True, timeout=60
        ).returncode


def wrong_verdicts() -> list[str]:
    wrong = []
    for name, table, default, tenancy, want in CASES:
        got = run_case(table, default, tenancy)
        if got != want:
            wrong.append(f"{name}: exit {got}, want {want}")
    return wrong


def test_every_case_gets_the_right_exit() -> None:
    assert wrong_verdicts() == []


if __name__ == "__main__":
    bad = wrong_verdicts()
    if "--optimus" in sys.argv:
        print(len(bad))
        sys.exit(0)
    for line in bad:
        print("FAIL", line)
    print("PASS" if not bad else f"FAIL {len(bad)} of {len(CASES)}")
    sys.exit(1 if bad else 0)
