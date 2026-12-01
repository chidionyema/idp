# One admission predicate for every door, and a machine re-drive for refused lanes

Status: proposed (control primitive: applies only by founder seal).
Date: 2026-11-30. Claim: chidionyema/idp#7771. Agent: claude-opus-argus.

## Protocol

`delivery.admission` -- what any push, lane or PR must satisfy, on any node, through any door.

## Failure trace (measured 2026-11-30, idp 064bf0a)

- Three doors judge a change: `.githooks/pre-push` (via `bin/lane-preflight`), `bin/lane-push-api`
  (API pushes run no hook) and Greenlane. The client doors restate the rules; 29 of 32 verdicts
  were red on 2026-11-28 (lane-push-api docstring).
- Refused lanes are not re-driven: #8725 claim lapsed 167 and 196 min, #7838 126 min, against the
  15-minute lapse. PR #7850 (revive stranded lanes) open since 2026-11-10. Ledger classes
  `lane-lapses-in-the-queue` and `session-death-invisible-to-next-session` have no owner.

## Predicate

Change c = (head h, main m, paths P, agent a). Every door evaluates the same file against m's bytes.

```
ADMIT(c) <=> I1 AND I2 AND I3 AND I4 AND I5 AND I6 AND I7
I1 identity  a in Agents AND a != repo owner AND author(h) = a
I2 claim     open issue carries CLAIM(a, G, hb) AND P subset of G AND now - hb <= 15m AND no other live claim & P
I3 merge     h merges cleanly onto current m
I4 rules     language-gate AND pinned ruff AND guarded paths, read from m
I5 tests     CI's own command on h+m is green
I6 contract  each capability touched has a registry record with SLA, failure modes, falsifier, metric
I7 server    Greenlane re-evaluates ADMIT; no client flag changes the verdict
ACCEPT(c) <=> landed AND signed effect receipt before deadline AND beneficiary readback
NOT ACCEPT at deadline OR claim lapsed on a red lane => machine re-drive (re-stamp + re-arm), never a wait
```

## Falsifiers

1. One fixture change judged through all three doors gives the same verdict, and the doors load
   a predicate file with the same sha256.
2. A red lane whose claim lapses gets a new claimed head, or a terminal refusal recorded in the
   class ledger, within 15 minutes and with zero agent turns.
3. A commit authored as the repo owner is refused at I1 by every door.

## Diff

Not applied. Sealing it means: extract the rules in `bin/lane-preflight` and `bin/lane-push-api`
into one module both import and Greenlane runs; add I1 and I6 to it; land the #7850 re-drive with
an owner on the two orphan ledger classes.
