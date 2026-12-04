"""Estate-wide CI ratchet & falsifier for Cloudflare ephemeral token lifecycle (KARMA class).

Root cause (measured 2026-12-03, run 47157199090):
  Cloudflare enforces a 50-token account quota (error code 12144: "Quota limit exceeded.
  You can create no more than 50 tokens"). Any workflow that mints ephemeral tokens via
  POST /user/tokens without guaranteed `if: always()` revocation (and pre-mint reaping on
  high-frequency release workflows) exhausts the quota and deadlocks all edge deploys.

This gate scans EVERY `.github/workflows/*.yml` in the repository so the failure class
can never recur in any compliant or newly added workflow, while tightly ratcheting the
remaining legacy debt (2 workflows requiring Founder Passkey seal to patch).
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

WORKFLOWS_DIR = Path(__file__).resolve().parents[1] / ".github" / "workflows"

# Shrinking legacy allowlist for workflows still lacking `if: always()` token revocation.
# Patching `.github/workflows/` requires Founder Passkey seal (`control-primitive-freeze`).
# NEVER add new entries here; remove each entry as soon as its workflow is hardened.
LEGACY_MISSING_ALWAYS_REVOKE = frozenset(
    {
        "lightspeed-promoter-release.yml",
        "router-edge-release.yml",
        "router-recovery.yml",
    }
)


def audit_workflow_text(filename: str, text: str) -> list[str]:
    """Return list of Cloudflare token lifecycle violations for one workflow YAML."""
    violations: list[str] = []
    if "user/tokens" not in text or not re.search(r"-X\s+POST|method.*POST", text):
        return violations

    doc = yaml.safe_load(text)
    if not isinstance(doc, dict) or not isinstance(doc.get("jobs"), dict):
        return [f"{filename}: malformed workflow YAML"]

    has_always_revoke = False
    has_reaper = bool(
        re.search(r'status\s*==\s*"expired"', text)
        and re.search(r"DELETE[^\n]*user/tokens", text)
    )

    for job in doc["jobs"].values():
        if not isinstance(job, dict):
            continue
        for step in job.get("steps") or []:
            if not isinstance(step, dict):
                continue
            cond = str(step.get("if", ""))
            run = str(step.get("run", ""))
            if "always()" in cond and "DELETE" in run and "user/tokens" in run:
                has_always_revoke = True
            # The estate's one token controller (idp#9114, bin/idp-cf-token-lease.mjs) revokes with
            # DELETE /user/tokens/:id and then verifies absence; an always() release through it is
            # the same guarantee, and the stricter one. public-sites-edge.yml moved to it in #9132.
            if "always()" in cond and "idp-cf-token-lease.mjs release" in run:
                has_always_revoke = True
            # Scheduled cron jobs must not mint unused Workers tokens when deploy is skipped
            if (
                step.get("id") == "mint"
                and filename == "estate-live-state-release.yml"
                and "schedule" not in cond
            ):
                violations.append(
                    f"{filename}: mint step must be gated against schedule runs"
                )

    if not has_always_revoke:
        violations.append(
            f"{filename}: mints Cloudflare token via POST /user/tokens without an "
            f"`if: always()` DELETE /user/tokens revocation step (code 12144 leak class)"
        )

    if filename == "estate-live-state-release.yml" and not has_reaper:
        violations.append(
            f"{filename}: must retain pre-mint expired/stale token reaper"
        )

    return violations


def test_all_repo_workflows_enforce_cloudflare_token_lifecycle_ratchet() -> None:
    unexpected_violations: list[str] = []
    still_legacy: set[str] = set()

    for wf in sorted(WORKFLOWS_DIR.glob("*.yml")):
        errs = audit_workflow_text(wf.name, wf.read_text(encoding="utf-8"))
        if not errs:
            continue
        if wf.name in LEGACY_MISSING_ALWAYS_REVOKE:
            still_legacy.add(wf.name)
        else:
            unexpected_violations.extend(errs)

    assert unexpected_violations == [], (
        "Cloudflare 50-token leak class violation(s):\n"
        + "\n".join(unexpected_violations)
    )
    # Ratchet shrinks automatically: once a legacy workflow is fixed, remove it from allowlist
    stale_allowlist = LEGACY_MISSING_ALWAYS_REVOKE - still_legacy
    assert not stale_allowlist, (
        f"Legacy workflow(s) now hardened — remove from LEGACY_MISSING_ALWAYS_REVOKE: {sorted(stale_allowlist)}"
    )


def test_falsifier_rejects_leaking_workflow_and_accepts_hardened_workflow() -> None:
    # Known-bad fixture: mints token with POST /user/tokens and never revokes in if: always()
    bad_wf = """
name: leaking-edge-deploy
on: [push]
jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - name: Mint token
        run: |
          curl -sS -X POST "$API/user/tokens" -d '{}'
"""
    bad_errs = audit_workflow_text("new-edge-deploy.yml", bad_wf)
    assert bad_errs, "gate failed open: leaking workflow was accepted"
    assert any("always()" in e for e in bad_errs), bad_errs

    # Known-good fixture: reaps expired tokens, mints, and revokes in if: always()
    good_wf = """
name: hardened-edge-deploy
on: [push]
jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - name: Mint token
        id: mint
        run: |
          curl -sS "$API/user/tokens?per_page=100" | jq -r '.result[] | select(.status=="expired") | .id'
          curl -sS -X POST "$API/user/tokens" -d '{}'
      - name: Revoke token
        if: always() && steps.mint.outputs.id != ''
        run: |
          curl -sS -X DELETE "$API/user/tokens/${{ steps.mint.outputs.id }}"
"""
    good_errs = audit_workflow_text("new-edge-deploy.yml", good_wf)
    assert good_errs == [], f"known-good workflow rejected: {good_errs}"
