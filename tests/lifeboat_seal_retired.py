"""Optimus measure: how many paths still let an agent-reachable bearer mint a founder seal.

    python3 tests/lifeboat_seal_retired.py
        -> optimus.lifeboat.agent_reachable_founder_seal_paths=<n>   (main 064bf0a0: 4, idp#8025: 0)

Founder, 2026-11-30: "the fact you have ability to is a security issue and should be closed now".
Read from the files, so it needs no network and no secret. Three kinds of path are counted:
  1. a lifeboat src file that reads env.FOUNDER_SEAL_* (the signer's key and the bearer that unlocked it)
  2. a lifeboat src file that imports the signer (handleSeal / signSeal / SEAL_OPTIONS)
  3. a FOUNDER_SEAL_* name in bin/idp-otto-homes' SECRETS, which pushes it from a vault entry every
     agent on the founder's login can read
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
READS = re.compile(r"\benv\.FOUNDER_SEAL_")
IMPORTS = re.compile(r"\b(handleSeal|signSeal|SEAL_OPTIONS)\b")


def count(root: Path = ROOT) -> int:
    n = 0
    for js in sorted((root / "platform" / "lifeboat" / "src").glob("*.js")):
        text = js.read_text(encoding="utf-8")
        if READS.search(text):
            n += 1
        if js.name != "seal.js" and IMPORTS.search(text):
            n += 1
    homes = ast.parse((root / "bin" / "idp-otto-homes").read_text(encoding="utf-8"))
    for node in homes.body:
        if (
            isinstance(node, ast.Assign)
            and any(getattr(t, "id", "") == "SECRETS" for t in node.targets)
            and isinstance(node.value, (ast.List, ast.Tuple))
        ):
            for item in node.value.elts:
                first = (
                    item.elts[0] if isinstance(item, ast.Tuple) and item.elts else None
                )
                if isinstance(first, ast.Constant) and str(first.value).startswith(
                    "FOUNDER_SEAL_"
                ):
                    n += 1
    return n


if __name__ == "__main__":
    print(f"optimus.lifeboat.agent_reachable_founder_seal_paths={count()}")
