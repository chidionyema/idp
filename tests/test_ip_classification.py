"""Meridian's intellectual property stays out of this public repository (founder, 2026-12-01).

"Publish the philosophy. Protect the machinery. Commercialise the discoveries." chidionyema/idp is
public, so every research file here must be classified `public` in catalog/ip-classification.json.
Default deny: an unclassified research file fails, a file classified anything else fails, and the
two Biblius files already disclosed on a public branch (PR #8939) can never land on main.

    python3 tests/test_ip_classification.py --optimus   # optimus.ip.research_files_not_public=<n>
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "catalog" / "ip-classification.json"
RESEARCH = "docs/research/"


def _tracked() -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(ROOT), "ls-files", RESEARCH],
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    return [p for p in out.stdout.split() if p]


def not_public(paths: list[str], manifest: dict) -> list[str]:
    """Research paths this public repository must not carry, each with the reason."""
    files = manifest.get("files") or {}
    withheld = manifest.get("withheld") or {}
    out = []
    for p in sorted(paths):
        if p in withheld:
            out.append(
                f"{p}: {withheld[p]['class']}, withheld from this public repository"
            )
        elif p not in files:
            out.append(
                f"{p}: unclassified; add it to catalog/ip-classification.json as public or move it private"
            )
        elif files[p].get("class") != "public":
            out.append(
                f"{p}: classified {files[p].get('class')}, only public may live here"
            )
    return out


def _manifest() -> dict:
    return json.loads(MANIFEST.read_text())


def test_this_repository_is_declared_public():
    assert _manifest()["repository_visibility"] == "public"


def test_every_research_file_here_is_classified_public():
    assert not_public(_tracked(), _manifest()) == []


def test_an_unclassified_file_is_refused():
    found = not_public(["docs/research/new-method.md"], {"files": {}, "withheld": {}})
    assert found and "unclassified" in found[0]


def test_the_disclosed_biblius_files_can_never_land():
    m = _manifest()
    found = not_public(
        ["docs/research/ESSENCE_EXTRACTION.md", "docs/research/BIBLIUS_CORPUS.md"], m
    )
    assert len(found) == 2
    assert {m["withheld"][p]["class"] for p in m["withheld"]} == {
        "proprietary",
        "internal",
    }


def test_a_proprietary_class_is_refused_even_when_listed():
    m = {"files": {"docs/research/x.md": {"class": "confidential"}}, "withheld": {}}
    assert "only public" in not_public(["docs/research/x.md"], m)[0]


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        print(
            f"optimus.ip.research_files_not_public={len(not_public(_tracked(), _manifest()))}"
        )
    if "--list" in sys.argv:
        print("\n".join(not_public(_tracked(), _manifest())))
