# 0040 — The ceiling is a declared budget, not a wall

Status: accepted (founder, 2026-10-28)

## Context

The executor's 100 s ceiling has been a recurring blocker across sessions: the continuity rescue
is killed while it reads the estate's 27 worktrees; an OCI inventory dies half-way; a census
finishes only because it fits. The founder's ruling: this must not be a thing a person has to
unblock with special permission.

## Decision

The 100 s ceiling stays the default for every job. An intent may earn more time by declaring it:
`long_run: true`, a `long_run_reason`, and a `door_s` inside the long bound. The declaration is the
permission -- nobody is asked. The bound is 600 s; nothing may exceed it. Every granted run writes
one line to `~/.estate/logs/long-run.log` naming the intent, the agent, the budget asked for, the
budget granted and the reason. The grant is resolved from the intent's own file, so the record and
the permission are the same artefact.

Everything else is unchanged: the claim gate, the fast gate, the payload rules and the executor's
other refusals apply to a long run exactly as they apply to a short one.

## Consequences

- A job that needs ten minutes says why, in its own repository, where the next reader sees it.
- An exception nobody can explain is an exception nobody can review: the audit line is the price of
  the grant.
- The ceiling stays a bound. A declared 900 s is refused, not clamped into a silent lie.
