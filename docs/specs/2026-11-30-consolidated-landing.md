# Consolidated landing: a model and an algorithm for moving every lane to main

Founder, 2026-11-30: "aggregation, consolidation and final resolution to move all lanes ...
coordinate intelligently with peers for maximum speed and efficient delivery ... a reusable
pattern ... mathematically and algorithmically grounded ... modelled precisely ... how to
distribute, coordinate and manage the work to yield efficiently and optimally."

The instance this is drawn from (measured 2026-11-30 03:40-04:05Z): main at `064bf0a04` for over
10 h; 48 refs (lanes, submits, queues) not on main since 2026-11-27; 6 lanes on one issue
(#8856); one agent (agy) out of quota with 97 founder prompts in its history; every Greenlane
candidate red on `security-scan`.

## 1. Objects

| Symbol | Meaning | Where the estate keeps it |
|---|---|---|
| `S_t` | main at time t | `origin/main` |
| `L` | lanes not on main: each `l` has paths `P(l)`, claim `c(l)`, agent `a(l)`, base `b(l)`, trailers `T(l)` | `refs/heads/lane/*`, `submit/*` |
| `I_t` | open incidents (components down) | issues titled `[lane] <id>: a lane is down` |
| `G(S,I,l)` | admission gate: admit or refuse | `bin/dof-gate` |
| `K` | required checks, verdict `V_k(S ⊕ B, τ)` on candidate `S ⊕ B` at time τ | Greenlane + `ci.yml` |
| `R` | founder requirements, each with source prompts | requirement ledger (sha256-pinned) |
| `μ : R → L ∪ {∅}` | which lane carries which requirement | the ledger's state column |

DoF admission, exactly as `bin/dof-gate evaluate()` decides one commit:

```
G admits l  ⇔  I = ∅
            ∨ (Genesis(l) = ∅ ∧ P(l) ⊆ Safe ∧ P(l) ∩ (Substrate ∪ Imm ∪ NeverSafe) = ∅)
            ∨ (Genesis(l) = g ∈ I ∧ P(l) ⊆ Repair(g) ∧ P(l) ∩ Imm = ∅)
```

## 2. Base health and the wait-for graph

Base health of check k: `h_k(S, τ) = V_k(S ⊕ ∅, τ)`. A check that is red on the base is red on
every candidate that does not repair it, so while `h_k = red` the only landable lanes are
`Rep(k) = { l : V_k(S ⊕ l, τ) = green }`.

Build the **wait-for graph** `W` on nodes `I ∪ {k : h_k = red}`:

- `i → k` when closing incident i needs a landing that check k currently fails.
- `k → i` when every lane in `Rep(k)` is refused by G because incident i is open.

**Deadlock ⇔ W has a cycle** (circular wait, the Coffman condition). The instance:

```
#8856 (estate-doors down) ──needs security-scan green──▶ security-scan (h = red: waivers expired τ = 2026-11-30)
       ▲                                                        │
       └──── Rep(security-scan) ⊄ Repair(estate-doors) ∪ Safe ◀─┘   (.trivyignore.yaml, platform/spire/**)
```

A cycle in W has no agent-side exit **by design**. G names its one exit: "an authentic
patch-bound trusted recovery permit". Closing the incident by hand, renewing an expired waiver
or answering a health probe with a stub would remove an edge by falsifying a node. That is the
cheat the founder forbade (P13: "don't give an agent any chance to cheat").

## 3. Invariants that keep W acyclic (the class fix)

| # | Invariant | Edge it removes | Origin in this instance |
|---|---|---|---|
| A1 | **Truth at declaration.** A change that marks a leg `active` carries a probe of that leg in the same lane; CI refuses an active leg that does not answer. | the false incident itself | #8853 armed three doors with no service behind them (`beast-runtime` DECLARED-NOT-FOUND) |
| A2 | **Lanes are judged on their delta.** For base-sensitive checks, `V_k(S ⊕ B) = red ⇔ findings(S ⊕ B) \ findings(S) ≠ ∅`. A base-only finding opens an owned issue; it does not red the lanes. | `k → every lane` | 6 HIGH trivy findings on paths a docs-only lane never touched (run 46348383877) |
| A3 | **Forecast time bombs.** Anything that expires at `τ_e` opens its repair claim at `τ_e − Δ`, with Δ ≥ p95(merge→main) + 24 h. | `h_k` flipping under traffic | waivers `expired_at: 2026-11-30`, no claim before expiry |
| A4 | **Repair closure.** For every component g: `Repair(g) ⊇ ⋃_{k ∈ K} paths that decide h_k`, so a repair lane can always also repair the checks that judge it. | `k → i` | `.trivyignore.yaml` outside every repairScope |
| A5 | **Registries commute.** An append-only registry (one entry per lane) is sharded into one file per entry, or merged by key. Two lanes that each add an entry must not conflict in C. | the near-clique in C | `catalog/optimus-metrics.json` is touched by 17 of the 48 lanes and `catalog/issue-classes.json` by 10, so those lanes land one at a time |

Any one of A2 or A4 breaks the instance cycle. A1 and A3 stop it from forming at all. A5 raises
the independence number of C, which bounds parallelism (section 6).

## 4. Duplicates and ownership

Equivalence on lanes: `l ~ m ⇔ c(l) = c(m) ∨ (J(P(l), P(m)) ≥ θ ∧ same intent)`, where J is
Jaccard overlap and θ = 0.5. One **representative** per class:
`argmax (gate-admissible, trailers valid, verdict green, agent alive, recency)`. The others are
**superseded**: the claim is dropped and the branch is kept as history (no wipe before a
verified cutover). The instance: `lane/8856-doors-test-safe` represents {`dof-doors-falsifier-8869`,
`dof-test-live-door-525`}; `lane/8856-doors-stage` represents {`dof-stage-edge-doors-8856`,
`dof-stage-edge-doors-only`}.

Invariant I2, one claim per path: `∀π : |{l active : π ∈ P(l)}| ≤ 1` unless stacked explicitly.

## 5. Scheduling: critical path first, then batches

1. **Dependency DAG D** (after section 2 has made W acyclic): `l → m` when m is admissible only
   after l lands (it needs an incident closed, or a base check green).
2. **Conflict graph C**: an edge when `P(l) ∩ P(m) ≠ ∅` (for example, two lanes appending to
   `catalog/optimus-metrics.json`). Lanes in one batch must be independent in C, or be merged
   by a keyed-catalog merge.
3. **Order**: critical-path method on D, weighting each node by its expected landing time. The
   lanes on the longest path go first; the others fill independent sets in parallel.
4. **Batch size** under recursive bisection. Each lane is red independently with probability q.
   The expected runs to land n lanes satisfy `E(n) = 1 + (1 − (1−q)^n)(E(⌊n/2⌋) + E(⌈n/2⌉))`,
   with `E(1) = 1`. Minimise `E(n) / (n(1−q))` (computed exactly, n ≤ 64):

| q (red rate) | n* | runs per landed lane at n* | at n = 1 |
|---|---|---|---|
| 0.01 | 64 | 0.042 | 1.010 |
| 0.05 | 28 | 0.202 | 1.053 |
| 0.10 | 12 | 0.430 | 1.111 |
| 0.20 | 6 | 0.924 | 1.250 |
| 0.50 | 1 | 2.000 | 2.000 |
| 0.90 | 1 | 10.000 | 10.000 |

   Consequence: at the red rate reported for 2026-11-28 (29 of 32 verdicts, q ≈ 0.9), batching
   buys nothing; with a red base, q = 1 and throughput is 0. **Drive q down before you batch.**
   The lanes in `Rep(k)` for a red base check outrank every feature lane.

## 6. Distribution across agents

- **One owner per equivalence class**, keyed on the claim (section 9, principle 3 of AGENTS.md).
  A second agent that finds a claimed class contributes to its lane; it never opens a sibling.
- **Assignment** is a minimum-cost matching of classes to live agents. Cost = context the agent
  must load + paths it does not already hold + 1/remaining quota. An agent near quota
  exhaustion gets nothing new. Its work is checkpointed into lanes, and its prompts are copied
  into the requirement ledger before it stops.
- **Parallelism** is bounded by the independence number of C restricted to the next antichain of
  D. More agents than that adds collisions, not speed (six lanes on #8856 for two paths).
- **Work conservation**: an agent off the critical path takes the next independent set; it never
  waits on a verdict in the foreground (AGENTS.md section 9, principle 9).

## 7. The algorithm (CONSOLIDATE)

```
CONSOLIDATE(scope):
  1  freeze    quarantine every session store, prompt history and dirty worktree; sha256 each
  2  extract   R ← requirements from prompts (dedup, each with source prompt ids)
  3  census    L ← lanes not on main with P, c, a, T, base, last verdict
  4  cluster   classes ← L / ~ ; representative per class; supersede the rest (claim dropped, branch kept)
  5  unlock    W ← wait-for graph; for each SCC of W (Tarjan):
                 if some l ∈ Rep is admissible: schedule it first
                 else: ONE patch-bound recovery permit for the smallest unlock set U,
                       with U ∪ {lanes enforcing A1-A4}, CI-proven green on every check but G
  6  schedule  D, C ← dependency DAG, conflict graph; CPM order; batches = independent sets, n* by measured q
  7  assign    min-cost matching classes → live agents; broadcast owner map to every peer
  8  drive     each owner carries its lane to a Greenlane pass line and a production log line
  9  close     coverage = |{r : μ(r) landed}| / |R|; every r ∉ landed has a named state; recurrence check
```

Proof that it terminates and moves every lane: step 5 leaves W acyclic, so D is a DAG; each
batch strictly shrinks L or marks a lane superseded or red with a cause; L is finite. Throughput
is maximal for the measured q (section 5). Step 9 makes "nothing missed" a checked number, not
a claim.

## 8. Where it runs

`work-audit` (`~/.estate/intents/work-audit.yaml`) already does part of step 3: unlanded work
classed LOST/PARTIAL/REMOVED/LANDED. CONSOLIDATE extends that one intent with steps 4-7 and a
falsifier: the instance above, as a fixture, must yield one recovery permit, four superseded
lanes, and an order in which `Rep(security-scan)` comes first. It does not become a second tool.
