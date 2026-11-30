#!/usr/bin/env python3
"""Optimus measure: defects left in the effect-receipt route (idp#8759). Lower is better.

The route has three parts, and a lane becomes OPERATIONAL only if all three hold:
  1. the Greenlane requests a receipt (dispatches effect-receipt.yml) for a lane that has none;
  2. the issuer writes a sigstore bundle with a dsseEnvelope, over the canonical predicate;
  3. `gh attestation verify` is given --repo and the effect predicate type.
Each part that is missing counts 1. Baseline measured 2026-11-30 on main 064bf0a04: 3.
A load failure prints BLIND and exits 2, never a 0 (DBG-039).
"""

from __future__ import annotations

import sys
from pathlib import Path

NAME = "optimus.greenlane.effect_receipt_route_defects"
ROOT = Path(__file__).resolve().parents[1]
WF = ROOT / ".github" / "workflows" / "effect-receipt.yml"
IDENTITY = "https://github.com/chidionyema/idp/.github/workflows/effect-receipt.yml@refs/heads/main"


def reading() -> int:
    sys.path.insert(0, str(ROOT))
    from greenlane import github as G

    defects = 0
    backend = getattr(G, "GitHubBackend", None)
    if not (
        backend is not None
        and callable(getattr(backend, "_request_effect_receipt", None))
        and getattr(backend, "EFFECT_RECEIPT_WORKFLOW", "") == "effect-receipt.yml"
    ):
        defects += 1
    script = WF.read_text(encoding="utf-8")
    attest = [ln for ln in script.splitlines() if "--bundle effect.bundle.json" in ln]
    if not (
        "--new-bundle-format" in script
        and "jq -cS . predicate.json" in script
        and attest
        and attest[0].strip().endswith("subject.json")
    ):
        defects += 1
    argv = G.effect_verify_argv(
        "b.json", "a", IDENTITY, "https://token.actions.githubusercontent.com"
    )
    if not ("--predicate-type" in argv and "--repo" in argv):
        defects += 1
    return defects


def main() -> int:
    try:
        count = reading()
    except Exception as exc:  # noqa: BLE001 -- any load failure is BLIND, never a 0
        print(f"BLIND {NAME}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 2
    print(f"{NAME}={count}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
