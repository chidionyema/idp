"""Contract falsifier for .github/workflows/estate-live-state-release.yml.

Prevents recurrence of Cloudflare 50-token quota exhaustion (code 12144,
measured 2026-12-03 run 47157199090):
  1. Ephemeral Workers token minting MUST NOT run on the 15-minute schedule cron.
  2. Before minting, expired/stale ephemeral tokens MUST be reaped.
  3. Minted token id MUST be exported and revoked in an `if: always()` step.
"""

from __future__ import annotations

from pathlib import Path

import yaml

WORKFLOW = (
    Path(__file__).resolve().parents[1]
    / ".github"
    / "workflows"
    / "estate-live-state-release.yml"
)


def _release_steps() -> list[dict]:
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    return doc["jobs"]["release"]["steps"]


def test_workers_token_mint_skips_schedule_reaps_expired_and_exports_id() -> None:
    steps = _release_steps()
    mint = next(s for s in steps if s.get("id") == "mint")
    assert mint.get("if") == "github.event_name != 'schedule'"
    run = mint["run"]
    assert '.status == "expired"' in run
    assert 'startswith("estate-live-state-release ")' in run
    assert 'echo "id=$tid" >> "$GITHUB_OUTPUT"' in run


def test_ephemeral_workers_token_is_always_revoked_after_deploy() -> None:
    steps = _release_steps()
    revokers = [
        s
        for s in steps
        if "always()" in str(s.get("if", ""))
        and "steps.mint.outputs.id" in str(s.get("if", ""))
        and "DELETE" in str(s.get("run", ""))
        and "steps.mint.outputs.id" in str(s.get("run", ""))
    ]
    assert revokers, (
        "estate-live-state-release.yml must revoke its minted token in an if: always() step"
    )
