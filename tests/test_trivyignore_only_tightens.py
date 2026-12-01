"""idp#7771: the accepted-risk register can only tighten, except by the renewal rule.

Path of least resistance: an agent whose lane fails security-scan adds an ignore entry, removes the
renewal counter, or pushes a date out a year. Compared with origin/main, a change may only remove
an entry, narrow its paths, or renew a lapsing waiver the way bin/estate-risk-renew does (+7 days,
counter +1, at most 4). A new entry, a permanent waiver or a reset counter needs a sealed change,
and fails here first.
"""

# tests-for: always

import datetime as dt
import os
import re
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
REG = ".trivyignore.yaml"
COUNT = re.compile(r"expired_at:\s*(\S+)(?:\s+#\s*renewed (\d+)/4)?")


def _entries(text):
    doc = yaml.safe_load(text) or {}
    out = {}
    for key, items in doc.items():
        for e in items or []:
            out[(key, e["id"], e.get("statement", "").strip()[:80])] = e
    counts = {}
    for m in re.finditer(
        r"-\s*id:\s*(\S+)(?:(?!\n\s*-\s*id:).)*?" + COUNT.pattern, text, re.S
    ):
        counts[m.group(1)] = int(m.group(3) or 0)
    return out, counts


def test_the_register_only_tightens_against_main():
    base = subprocess.run(
        ["git", "show", f"origin/main:{REG}"], cwd=ROOT, capture_output=True, text=True
    )
    if base.returncode != 0:
        # CI fetches origin/main, so there this is a failure, never a skip.
        (pytest.fail if os.environ.get("CI") else pytest.skip)(
            "origin/main is not fetched here"
        )
    old, old_n = _entries(base.stdout)
    new, new_n = _entries((ROOT / REG).read_text())
    added = sorted(k[1] for k in new.keys() - old.keys())
    sealed = (
        "X-Founder-Passkey-Seal: "
        in subprocess.run(
            ["git", "log", "origin/main..HEAD", "--format=%B"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        ).stdout
    )  # the seal itself is verified by the passkey gate (lane-preflight, pr-parity-checks)
    assert sealed or not added, (
        f"new accepted risks need a sealed change, not an agent edit: {added}"
    )
    for key, e in new.items():
        before = old[key]
        assert set(map(str, e.get("paths") or [])) <= set(
            map(str, before.get("paths") or [])
        ), f"{key[1]}: paths widened"
        if "expired_at" not in e:
            assert "expired_at" not in before, (
                f"{key[1]}: a dated waiver was made permanent"
            )
            continue
        assert "expired_at" in before, f"{key[1]}: a structural entry gained a date"
        b, a = (
            dt.date.fromisoformat(str(before["expired_at"])),
            dt.date.fromisoformat(str(e["expired_at"])),
        )
        if a > b:
            assert (a - b).days <= 7 + 7, (
                f"{key[1]}: renewed past the 7-day rule ({b} -> {a})"
            )
            assert new_n.get(key[1], 0) == old_n.get(key[1], 0) + 1 <= 4, (
                f"{key[1]}: renewal counter not +1 (max 4)"
            )
        assert new_n.get(key[1], 0) >= old_n.get(key[1], 0), (
            f"{key[1]}: renewal counter reset"
        )
