"""DARWIN_THIN_CLIENT (idp#9193): no new code may make the founder's Mac a home for estate machinery.

Founder direction 2026-12-04: the Mac runs a browser, Telegram and a thin shell, nothing else. Agents
had built host-side estate machinery there instead (/Library/Estate/solomon, launchd agents, local
cache trimming), and it drove 10 GB of swap, the S4 disk floor and a deadlock loop that handed
shell chores to the founder. catalog/darwin-host-paths.json holds every tracked file that still
references a host-side Mac agent path. That list may only shrink.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEDGER = ROOT / "catalog" / "darwin-host-paths.json"
PATTERN = r"/Library/Estate|LaunchAgents|launchctl"
EXCLUDE = (
    ":!*.md",
    ":!docs/**",
    f":!{LEDGER.relative_to(ROOT)}",
    f":!{Path(__file__).relative_to(ROOT)}",
)


def _referencing() -> set[str]:
    out = subprocess.run(  # noqa: S603
        ["git", "grep", "-l", "-E", PATTERN, "--", *EXCLUDE],  # noqa: S607
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    return {line.strip() for line in out.stdout.splitlines() if line.strip()}


def _known() -> set[str]:
    return set(json.loads(LEDGER.read_text(encoding="utf-8"))["files"])


def test_no_new_file_makes_the_mac_a_home():
    new = sorted(_referencing() - _known())
    assert not new, (
        "these files add host-side Mac agent paths (/Library/Estate, LaunchAgents, launchctl); "
        f"estate functions live on the edge or in GitHub Actions, never on the Mac: {new}"
    )


def test_the_ratchet_only_shrinks():
    retired = sorted(_known() - _referencing())
    assert not retired, (
        f"these no longer touch the Mac; remove them from {LEDGER.name}: {retired}"
    )
