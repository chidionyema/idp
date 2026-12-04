"""Dependabot may not fan out into one pull request per package (idp#9130).

Every ecosystem it watches is grouped, and only GitHub Actions bumps versions; everything else
receives security updates only, grouped into one PR per ecosystem. Measured 2026-12-03: five
ungrouped dependabot PRs held runner slots while P0 production fixes queued.
"""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def test_every_ecosystem_is_grouped_and_bounded() -> None:
    cfg = yaml.safe_load(
        (ROOT / ".github" / "dependabot.yml").read_text(encoding="utf-8")
    )
    for u in cfg["updates"]:
        where = f"{u['package-ecosystem']}:{u['directory']}"
        assert u.get("groups"), f"{where} is not grouped"
        limit = u.get("open-pull-requests-limit", 5)
        if u["package-ecosystem"] == "github-actions":
            assert limit <= 5, f"{where} may open {limit} PRs"
        else:
            assert limit == 0, f"{where} opens version-update PRs (limit {limit})"
            applies = {g.get("applies-to") for g in u["groups"].values()}
            assert "security-updates" in applies, (
                f"{where} does not group security updates"
            )
