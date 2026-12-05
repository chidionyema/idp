"""One toolchain for every gate and proof (idp#8925, founder 2026-12-05 07:27: "address this ruff root cause").

Submit-gate run 47492735297 refused to promote a green commit: its promote job installed only pytest
and pyyaml, so the head's Proof-Command, which needed ruff, failed there while fast-gate passed the
same commit with its own hardcoded ruff. The pin lived in seven places and one had drifted to 0.6.9.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / ".github" / "requirements" / "proof.txt"
PIN = re.compile(r"ruff==([0-9][0-9.]*)")


def _pin() -> str:
    pins = PIN.findall(MANIFEST.read_text())
    assert len(pins) == 1, "proof.txt pins ruff exactly once"
    return pins[0]


def test_every_ruff_pin_the_gates_use_is_the_manifest_pin():
    pin = _pin()
    places = [
        *sorted((ROOT / ".github" / "workflows").glob("*.y*ml")),
        *sorted((ROOT / "bin").iterdir()),
    ]
    places += [ROOT / "sovereign" / "requirements-dev.txt"]
    drift = []
    for p in places:
        if not p.is_file():
            continue
        try:
            text = p.read_text()
        except UnicodeDecodeError:
            continue
        drift += [
            f"{p.relative_to(ROOT)}: ruff=={v}" for v in PIN.findall(text) if v != pin
        ]
    assert drift == [], f"ruff pins that differ from proof.txt ({pin}): {drift}"


def test_the_pre_push_pin_is_the_manifest_pin():
    m = re.search(
        r'^TRUSTED_RUFF_VERSION = "([0-9.]+)"',
        (ROOT / "greenlane" / "ferrari.py").read_text(),
        re.M,
    )
    assert m and m.group(1) == _pin()


def test_the_jobs_that_prove_a_head_install_the_manifest():
    fast = (ROOT / ".github" / "workflows" / "fast-gate.yml").read_text()
    submit = (ROOT / ".github" / "workflows" / "submit-gate.yml").read_text()
    assert "-r .github/requirements/proof.txt" in fast
    promote = submit[submit.index("\n  promote:") :]
    proof_step = promote[: promote.index("Decode the App key")]
    assert "-r .github/requirements/proof.txt" in proof_step, (
        "the promote job runs Proof-Commands with the gate's toolchain"
    )
