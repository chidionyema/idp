"""No deploy resolves a Cloudflare zone with the root token (idp#9143).

SEED_CLOUDFLARE_ROOT_TOKEN is pinned to a zone set that predates the meridianlabs.cloud cutover, so
`GET /zones?name=meridianlabs.cloud` on the root returns nothing. estate-live-state-release.yml
learned this on 2026-11-18 and resolves the zone through a short-lived zone-read child;
founder-passkey-deploy.yml did not, and was red on every main run from 2026-11-19. This test finds
every `zones?name=` in the deploy workflows and refuses one made with the root token.

    python3 tests/test_zone_is_never_resolved_with_the_root_token.py --optimus
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = sorted(
    [*ROOT.glob(".github/workflows/*.yml"), *ROOT.glob("platform/*/workflow/*.yml")]
)
LOOKUP = re.compile(r"zones\?name=")
# Measured 2026-12-03: zone-bind (dispatch-only, last run 2026-11-18, failed) still looks the zone
# up with the root and writes DNS with it too, so its fix is a scoped DNS child. May only shrink.
KNOWN = {".github/workflows/zone-bind.yml"}


def root_lookups() -> list[str]:
    found = []
    for path in FILES:
        text = path.read_text(encoding="utf-8")
        rel = str(path.relative_to(ROOT))
        root_cf = re.search(r"cf\(\)\s*\{[^}]*Bearer \$ROOT", text) is not None
        for n, line in enumerate(text.splitlines(), 1):
            if line.lstrip().startswith("#") or not LOOKUP.search(line):
                continue
            direct = "Bearer $ROOT" in line or '"$ROOT"' in line
            via_root_cf = (
                root_cf and re.search(r'\bcf\s+"\$API/zones', line) is not None
            )
            if direct or via_root_cf:
                found.append(f"{rel}:{n}")
    return found


def test_the_scan_finds_the_estates_zone_lookups():
    hits = sum(
        1 for p in FILES for ln in p.read_text().splitlines() if LOOKUP.search(ln)
    )
    assert hits >= 5, "discovery broke: this would pass by grading nothing"


def test_no_deploy_resolves_a_zone_with_the_root_token():
    bad = [h for h in root_lookups() if h.split(":")[0] not in KNOWN]
    assert not bad, (
        "resolve the zone through a zone-read child token instead: " + ", ".join(bad)
    )


def test_the_known_list_only_shrinks():
    still = {h.split(":")[0] for h in root_lookups()}
    assert KNOWN <= still, f"remove fixed entries from KNOWN: {sorted(KNOWN - still)}"


if __name__ == "__main__" and "--optimus" in sys.argv:
    print(f"optimus.cloudflare.root_zone_lookups {len(root_lookups())}")
