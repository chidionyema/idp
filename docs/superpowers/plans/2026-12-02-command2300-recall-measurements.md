# Truthful recall measurements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent unavailable Git observations and recent commits from hiding stranded historical work.

**Architecture:** Extend `bin/estate-stranded` with typed measurement failures and explicit error rows. Keep existing recovery, JSON consumers and exit statuses. This is the first bounded prerequisite of the existing Command Architecture 2300 mandate.

**Tech Stack:** Existing Python standard library and Git; no additional dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-command2300-recall-measurements.md`

## Global Constraints

- No new census, ledger, scheduler, authority mechanism or recovery engine.
- The command remains read-only and performs no recovery effects.
- Preserve existing exit meanings: 0 measured clear, 1 measured stranded, 2 incomplete measurement.
- No direct protected-main write or hand-created PR; existing governed lane delivery only.
- Git failures and malformed measurements must never become an affirmative empty result.

## Review Focus

- Missing or unreadable checkout must retain an error and its path.
- Healthy observations must survive a neighboring failed worktree.
- Proved unborn repository must remain clear rather than become a false incident.
- A recent commit must not hide an older unpushed commit.
- Malformed Git output must not silently reduce the observed inventory.

### Task 1: Preserve measurement uncertainty

**Files:**
- Modify: `bin/estate-stranded`
- Create: `tests/test_estate_stranded_unknown.py`
- Existing regression: `tests/test_estate_stranded.py`

**Interfaces:**
- Consumes: existing Git observations, `worktrees(root)`, `measure(wt, now)`, `main(argv)` and CLI JSON.
- Produces: explicit error rows consumed by the existing `errors` array; preserves measured rows and existing exit meanings.

- [x] Write standard-library behavioral regressions with targeted Git observation fault injection; keep real temporary-repository coverage in the existing cloud integration suite.
- [x] Run `python3 tests/test_estate_stranded_unknown.py`; observe failures caused by lost uncertainty and incorrect oldest age.
- [x] Extend existing Git observation and CLI error handling; select the earliest commit timestamp.
- [ ] Run the new regressions and the existing observer suite; inspect every failure.
- [ ] Run the canonical lane preflight and submit the exact four-file change with `Claim: chidionyema/idp#8415` and `Agent: codex-command2300-20261202`.
- [ ] Verify the cloud result and retain exact source, test and operational evidence before advancing the broader mandate.
