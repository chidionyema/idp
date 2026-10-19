# Active Memory and Active Focus: the estate against Meta Muse

Date: 2026-10-19. Follows idp#6543 (the gap analysis; its sources are Meta's Muse Spark Open
release, the Muse Glimmer-30B architecture writeup, and huzjie/museforge, the Apache-2.0
reference implementation). This file records what changed, what is measured, and what is still
behind. It claims "superior" only where a check below can fail.

## Root cause of the stale focus

`ACTIVE FOCUS claim idp6525 ...` was an ordinary memory fact: hand-typed, no lifecycle, nothing
flipped it when the claim closed. idp#6543 added a filter, but only in `bin/estate-brief`, the
session-start hook. The `brief` and `recall` tools an agent calls during a session go
`bin/estate-memory-mcp` -> gateway -> server and never touched that filter. Measured 2026-10-19:
both tools returned two dead idp6525 facts while the hook dropped them. A fix in one of two doors
is a half fix, and the tools are the door agents use most.

## What changed

| Layer | Before | Now |
|---|---|---|
| Where ghosts are retired | the session-start hook only | `platform/estate/memory/focus.py`, called by the hook **and** the bridge every runtime passes |
| What "focus" is | a typed fact | read from the claim ledger (open issues with a CLAIM comment); closing a claim removes it, with nothing to remember to retire |
| Staleness window | 3600s cache: a ghost outlived its issue by an hour | 300s |
| Liveness | none | the heartbeat rule of AGENTS.md section 5.4: under 2h is LIVE; older is counted as free to take |
| Agent must read memory | advice in CLAUDE.md | `bin/estate-memory-enforce pre` refuses the first durable edit of a session that was never briefed |
| Agent must declare focus | claim-gate at merge time | the same hook refuses an edit to an idp file no live claim covers (and, with ESTATE_AGENT set, one that is not that agent's own) |
| Agent must write back | nothing | `bin/estate-memory-enforce stop` refuses once per turn when files changed and nothing was remembered |

Every enforcement decision is appended to `~/.estate/memory/enforce-ledger.jsonl` (pass, refuse,
unknown, optout). Every check fails open on an unreadable ledger, so memory trouble cannot take a
session down.

## Against Muse

| Capability | Muse Wonder (per the #6543 sources) | Estate | Verdict |
|---|---|---|---|
| Budgeted retrieval | top-k plus token budget | `limit` plus a per-item character cap on brief; top-k on recall | even |
| Retrieval score | relevance, recency, importance, frequency | cosine times MAPLE-Guard (relevance rho, truthfulness tau, harm, taint, scope risk), gate 0.35, in `_ranked` | **different**: ours scores trust and safety, Muse scores usefulness; ours has no recency, importance or frequency |
| Retrieval reinforcement | `access_count += 1` | none | **behind** |
| Consolidation | episodic buffer distilled to semantic facts | `/harness/memory/consolidate` exists, nothing schedules it; `bin/memory-dream` has no engine | **behind** |
| Stale-fact retirement | recency decay | a focus fact is retired the moment its claim closes; other facts are not decayed | ahead for focus, behind for the rest |
| Focus signal | scalar from progress, persistence, adaptivity | the claim ledger: owner, paths, heartbeat age, open or closed | different: ours is observed from outside the agent, Muse's is computed from its own attempt log |
| Overlap protection | not in the sources | a live claim covers the file or the edit is refused, at edit time and again in claim-gate at merge | **ahead** |
| Stuck detection | consecutive no-progress ticks | `ActiveFocusController` (strategy lock, circuit breaker) is code with no process; nothing watches claims | **behind** |
| Agents are made to use it | a library you call | hooks refuse the edit and the stop | **ahead** |
| Trust boundary on recalled text | not in the sources | recalled text is data, never instruction (memory-gate checks it) | **ahead** |

Reading: ahead on enforcement, on a focus signal an agent cannot misreport, and on trust. Behind on
scoring and consolidation, which is most of what makes Muse's memory "active". The estate is not
superior overall until the three follow-ons below land; saying otherwise would be a claim with no
check behind it.

## Not yet operating

Built is not operating (AGENTS.md section 3). This lane is built and tested. It is operating when
the installed bridge and hooks are the new ones and `enforce-ledger.jsonl` shows real refusals and
passes; it is visible to the founder when /fleet shows them. Neither is true at the time of
writing.

## Follow-ons

1. Server-side scoring: add recency (exp decay on `updated_at`) and frequency (an `access_count`
   column bumped on retrieval) to `_ranked`, behind the existing MAPLE gate.
2. Schedule consolidation: GitHub Actions or a laptop job calling `/harness/memory/consolidate`
   (the section 8 ladder), or write the engine `bin/memory-dream` promises.
3. Stuck detection from the ledger: a claim whose heartbeat is fresh but whose branch has had no
   new commit for N hours is flagged on /fleet, using the claims the register already reads.
