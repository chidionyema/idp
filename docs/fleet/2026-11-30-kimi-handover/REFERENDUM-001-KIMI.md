# COUNCIL — REFERENDUM 001
## The Nature of Compressed Executable Thought
**Seat submission: Kimi (web lane) · 2026-11-29 · Stage: research memo (build order phase 1 — no implementation proposed or authorised)**

Methodology declaration: All-Ways — maximal-dimensional exploration (§1–2), topology (§2), combinatorial analysis (§3), explicit invariants (§3.4), feasibility (§4–5), economics (§6.3), falsification (§5, §7). Grounding rule honoured throughout: every mechanism is stated in pure systems terms; Meridian vocabulary is used only as a naming layer. The original intellectual objective is rederived before any existing implementation is assessed; the obsolete handwritten intent catalogue is treated as *seed data*, not as the objective.

**Mandatory-question traceability:** Q1→§1.2 · Q2→§2.1 · Q3→§1.3 · Q4→§3.1–3.2 · Q5→§3.3 · Q6→§3.5 · Q7→§2.3 · Q8→§2.4 · Q9→§6 · Q10→§4.3, §6.4 · Q11→§6.5 · Q12→§5, §7.

---

## 1. First-principles problem definition

### 1.1 The recovered original intent
Strip away every existing artefact. What would a "thought-merchandising enterprise" actually own?

A model vendor sells *reasoning capacity* — compute that derives answers. That market is commoditising toward zero margin. What does not commoditise is the **result of reasoning already performed, verified, and made reusable**: the buyer never pays for the derivation again. Meridian's merchandise is therefore not text, not prompts, not workflows, not models. It is:

> **A verified transformation from intent-space to effect-space, packaged so that any compliant executor can realise it without repeating its derivation, with its validity conditions and verification apparatus attached, falsifiable when the world changes.**

That is the original purpose of the Intent Library, restated in systems terms: **a cache of proven thought, indexed by the conditions under which it holds.** The handwritten intent catalogue confused the *inventory of instances* (a list of things once wanted) with the *machinery* (the system that makes validated thought reusable). The catalogue is seed data. The machinery is the objective.

### 1.2 The smallest meaningful unit of reusable thought (Q1)
Candidates, eliminated in turn:

- **A token / sentence / prompt** — carries no validity conditions and no verification; cannot be falsified; not an asset.
- **A document / runbook** — human-executable only; effect not machine-verifiable; rots silently.
- **A workflow** — executable, but binds no verification; a workflow that ran is indistinguishable from a workflow that *worked* (the estate's own #8759 wound: 110 landed lanes, zero certified effects).
- **A fact** — reusable *knowledge*, but static; it does not transform anything.

The smallest unit that survives all four eliminations is the **thought primitive**: a grounded conditional transformation with its verification apparatus —

> **cc = (intent-pattern ι, precondition π, transformation τ, effect-predicate φ, invariants ν, authority-requirement α, evidence-schema ε)**, content-addressed, with provenance and measured fidelity.

It is meaningful because it is falsifiable: if π holds and τ executes but φ fails on independently gathered evidence, the primitive is *wrong*, not merely "done". Reusability lives entirely in ι and π (when does this apply?); value lives in τ (what does it do?); trust lives in φ, ν, ε (how do we know, every single time?). Remove any leg and the unit collapses back into narration.

### 1.3 What compresses without losing essential meaning (Q3)
Compression here means: replacing **re-derivation** with **retrieval + admission + verification**. Lossless under that definition:

| Compressible | Into | Why lossless |
|---|---|---|
| Derivation paths (reasoning traces) | Proof sketch + references | Once φ has held under validation, the *path* is no longer load-bearing; the verified result is |
| Repeated decisions | Parameterised policy/code | Identical sub-intents collapse into one parameterised primitive |
| Context | Precondition signatures | Only the predicates that gate validity are retained; raw context is discarded |
| Multi-step workflows | Composed primitives (§3.5) | Composition validity is checkable mechanically (Hoare-style) |

**Must never be compressed:** authority (checked live at every application), evidence (fresh per execution — receipts attest *this* run, not a class of runs), invariants (evaluated at every transition), uncertainty (a primitive that hides its confidence interval is fraud by omission). Compressing any of these converts the library from an asset register into a liability register.

---

## 2. Formal domain model

### 2.1 The six distinguished entities (Q2)
| Entity | Definition (systems terms) | Lifetime | Reused? |
|---|---|---|---|
| **Intent** | Desired end-state + constraints + principal + immutable ID and revision | Per objective | Indexes reuse; never itself the asset |
| **Knowledge** | Statement about the world with provenance, confidence, validity window | Decays | Yes, as precondition input |
| **Reasoning** | Search/derivation process over transformations | Ephemeral | **No — this is the cost being amortised** |
| **Transformation** | The reusable mapping τ: context → effect | Persistent | **Yes — the merchandise** |
| **Capability** | Authorised, embodied ability to execute a class of τ (executor + grant + resources) | Leased | Rented, never owned (models, runners, humans) |
| **Execution** | One enacted instance: identity, timestamp, causation, fencing | Immutable event | Never — only its *receipt* is reused |

The estate's recurring defect is conflating these: prompts treated as transformations, workflows treated as verified thought, green CI treated as effect, model endpoints treated as capability-with-authority. The #8415 doctrine (prose ≠ tests ≠ merge ≠ deployment ≠ live effect) is exactly this distinction enforced at runtime; the same distinction enforced at *design* time is this domain model.

### 2.2 Topology
Entities form a **content-addressed Merkle DAG**. Nodes are immutable; identity = hash of canonical body. Typed edges:

- `derivesFrom` — T or cc was derived using these knowledge/intent nodes (lineage)
- `refines` (≤) — specialisation/generalisation order over primitives (see §3.2)
- `supersedes` — version succession with reason code
- `authorizes` — capability grant → primitive class
- `verifies` — evidence → execution, signed by an independent verifier principal
- `contradicts` — recorded falsification (kills a node forward, never deletes it)
- `settles` — settlement event → originating obligation

Immutability + addressing gives three properties for free: deduplication (identical thought stored once), tamper-evidence (any mutation is a new node), and provenance (every node traces to founders' intents and validating evidence). A **write is cheap; admission is expensive** — the DAG is the ledger of intellectual capital, and admission gates are its auditors.

### 2.3 How BEAST inherits and applies; how Otto preserves continuity (Q7)
In systems terms, this is a **producer/consumer split over the DAG**:

- **BEAST (consumer + producer):** given derived intent, compute its intent-pattern and query the DAG. *Hit:* bind, admit (§2.4), execute — marginal cost ≈ verification only; the avoided derivation is the profit. *Miss:* derive cold (expensive reasoning), propose the result as a candidate primitive, subject it to adversarial validation, and only then admit it. BEAST's economics = **hit-rate × cold-derivation cost**. This makes BEAST progressively cheaper to run — the definitional property of the enterprise.
- **Otto (custody):** owns DAG integrity, identity continuity across sessions/surfaces/hosts, supersession reconciliation, and re-derivation of any primitive whose evidence base is challenged. Sessions are stateless viewports over the DAG; the capital never lives in a context window (this directly answers the estate's P13 session-death-custody problem). Otto is why the library *persists*; BEAST is why it *pays*.

### 2.4 How the Crystal Lattice enforces validity, authority and invariants (Q8)
The infographic's six structural elements are, in systems terms, the **mandatory binding record** for every application of a primitive:

| Lattice element | Systems primitive |
|---|---|
| Intent | Immutable intent record + revision |
| Authority | Capability grant + ACL scope check |
| Lifecycle | Obligation state machine (ACCEPTED→…→SETTLED, #8415 canonical states) |
| Obligation | Durable queue entry surviving crash/restart |
| Invariants | Predicates evaluated at admission **and** at every state transition |
| Evidence | Signed receipts from an independent verifier principal |

Enforcement is a **two-point check**: admission control before execution (static: π, α, ν — type-checking) and effect-boundary verification after (dynamic: φ over fresh evidence — runtime assertion). The lattice is also a *refinement lattice* over primitive versions (§3.2) — this is what earns the name in systems terms rather than poetry. Recursive enforcement ("the cage governs itself") = lattice rules are themselves primitives in the DAG, subject to the same binding record; a change to the rules is an execution requiring its own six-element binding.

---

## 3. Data structures and algebra of composition

### 3.1 The Command Code (Q4)
Canonical record (CBOR/JSON, hash-addressed):

```
command-code := {
  id:        hash(body)                    # immutable identity
  intent:    intent-pattern                # typed slot-schema over intent-space (indexes retrieval)
  pre:       predicate(context)            # admission gate
  transform: WASM-module | typed-pipeline | model-contract {prompt-schema, io-schema, behaviour-envelope}
  post:      effect-predicate(effect, evidence)   # the falsifiable core
  invariants:[predicate]                   # must hold pre/during/post
  authority: required-scope                # never amplifiable by the primitive itself
  evidence:  evidence-schema               # what an independent verifier must produce
  provenance:{derivesFrom[], derivedBy, derivation-cost, validated-contexts[]}
  metrics:   {fidelity, tier, hit-count, avoided-cost-Σ}
}
```

Three transform embodiments, in ascending portability risk: **WASM module** (deterministic, fuel-metered — strongest merchandise form), **typed pipeline** (composition of other codes/services), **model contract** (prompt+schema with a pinned *behaviour envelope* and conformance suite — weakest form, drift-exposed, must carry continuous re-validation). A primitive is merchandise-grade only when its conformance suite is part of the node.

### 3.2 The refinement lattice (Q4)
Define **B refines A (B ≤ A)** iff `pre(A) ⊨ pre(B)` and on B's (narrower or equal) context domain, `post(B) ⊨ post(A)`. This is a partial order; with generalisation (join) and specialisation (meet) it forms a lattice — the *Crystal Lattice* in load-bearing form: retrieval finds the most general applicable primitive; KARMA's learning moves nodes downward (specialise after falsification) or upward (generalise after repeated success across contexts).

### 3.3 Preserving the transformation itself as an asset (Q5)
The failure mode of every "prompt library" is that the artefact stored is the *invocation*, not the *transformation*. Preservation requires four things stored as first-class nodes: (1) the executable τ itself (hash-pinned artifact in escrowed storage, not inline text); (2) the conformance suite = φ executable (without it τ is unfalsifiable); (3) the derivation record (compressed proof sketch: which intents/knowledge forced this τ — needed for re-derivation when τ is falsified); (4) lineage edges (supersedes/contradicts) so the asset's *history* is part of its value. Full reasoning traces are archived cold; they are evidence of derivation cost, not load-bearing for validity.

### 3.4 Explicit invariants
- **INV-1 Non-amplification:** no composition of primitives may require authority exceeding the union of granted scopes; the binding record cannot be weakened by composition.
- **INV-2 Exactly-once logical effect:** at-least-once delivery + idempotency keys + fencing; physical exactly-once is never claimed.
- **INV-3 Fresh evidence:** φ is evaluated only on evidence gathered for *this* execution; receipt reuse across executions is a `contradicts` event.
- **INV-4 Obligation survival:** crash/timeout/worker-loss cannot lose or settle an obligation (only verified effect or authorised termination settles).
- **INV-5 Falsifiability:** no node is admitted without an executable φ; no φ, no merchandise.
- **INV-6 Immutable history:** contradiction and supersession append; nothing is deleted.

### 3.5 Composition algebra (Q6)
| Operator | Meaning | Validity condition |
|---|---|---|
| `A · B` (sequence) | run A then B | `post(A) ⊨ pre(B)`; invariants of both hold across the seam |
| `A ⊗ B` (parallel product) | fork-join | non-interference (no shared mutable obligation/resource) or explicit join code |
| `A ⊕ B` (alternative) | fallback | ordered by expected utility; INV-2 fencing shared across branches |
| `[p] → A` (guard) | conditional | p decidable at admission |
| `μ` (bounded fixpoint) | iterate-to-fixpoint | termination budget + progress predicate required |
| `≤` (refinement) | specialise/generalise | §3.2 order-theoretic check |

Higher-order intellectual operations emerge because primitives can operate *on the DAG itself*: `derive(intent)→candidate`, `validate(candidate)→verdict`, `compose(A,B)→candidate`, `generalise(A,B)→join`. A formation of such meta-primitives *is* the compression-of-compression layer (dream cycles / KARMA consolidation in estate vocabulary). The algebra's closure property — compositions of valid primitives are themselves candidates for admission — is what turns a library into an economy.

---

## 4. Competing architectures and trade-offs

### 4.1 The field
| # | Architecture | What it really sells | Verification | Model independence | Build cost | Defensibility (diligence view) |
|---|---|---|---|---|---|---|
| A | Prompt library + RAG | Invocation text | None | High | ~0 | None — replicable in an afternoon |
| B | Workflow/DAG automation (Temporal/n8n class) | Execution machinery | Run-status only (not effect) | Medium | Low | Weak — commodity tooling |
| C | Skill/tool marketplaces (MCP servers) | *Capability* rental | Weak/none | Medium | Low | Distribution-dependent |
| D | Learned compression (distillation, fine-tunes) | Reasoning compressed into weights | Opaque; unfalsifiable per context | **None — model-bound** | High per task | Decays with each model generation |
| **E** | **Content-addressed verified-transformation DAG** | **Verified thought primitives** | **Strong (φ + independent verifier)** | **High (IR + router)** | **Highest** | **A ledger of proven intellectual capital with receipts — auditable, insurable, acquirable** |

### 4.2 Why E despite its cost
A, B and C confuse adjacent concepts with the merchandise (Q2): A stores invocations, B stores executions, C stores capabilities. D genuinely compresses reasoning but fails the two constraints the referendum itself imposes: falsifiability (§5) and provider independence (§4.3) — distilled thought is welded to the model that holds it. E is the only architecture under which "compression fidelity, avoided reasoning, economic value and cumulative intelligence" are *measurable* (§6), because every node carries its verification apparatus. E's cost is the admission machinery — most of which the estate has already built for other reasons (§5.2).

### 4.3 Merchandising independent of model and infrastructure (Q10)
Four portability layers, all already estate doctrine: transformation IR is model-agnostic (the Legion precedent — doctrine packs compile to one canonical IR); model access via the LiteLLM router with fallback chains (model-agnostic routing is non-negotiable crew policy); capability contracts via MCP; execution substrate via single-binary/OCI/static-artifact portability with provider-neutral state APIs (intercloud portability contract); evidence via third-party-verifiable signed receipts (the epistemic producer's entire purpose), artifacts escrowed GitHub+R2 with 3-2-1 replication. The merchandise contains **no provider-specific substance** — models and hosts appear only as leased capability behind the router.

---

## 5. Minimum falsifiable operational experiment

### 5.1 The experiment (Q12)
Do **not** build library machinery. Piggyback the #8415 vertical slice — one low-risk preauthorised research mission, already specified with fault injection and independent verification — and encode it as **3–5 Command Codes** (e.g. gather-sources, check-provenance, synthesise, verify-effect, settle), persisted as DAG nodes.

- **Run 1 (cold):** intent admits no cache hit → BEAST derives → candidate primitives proposed → validated → admitted. Measure derivation cost (tokens, latency, £).
- **Run 2 (warm, same intent class):** retrieval hit → bind → admit → execute. Measure again.
- **Fault injection:** kill worker mid-task on the warm run; duplicate an event; revoke a lease.

**PASS (all four required):** (i) warm-run reasoning-token cost ≤ 50% of cold at equal-or-better φ score; (ii) obligation survives kill/duplicate with exactly-once logical effect; (iii) independent verifier (Optimus-class, separate principal) signs the effect receipts; (iv) settlement consumes the exact obligation — settled/unsettled ratio moves.
**FAIL:** no measurable avoided reasoning, or fidelity loss on the warm path, or any self-certified step → the compression thesis is wounded; publish BLIND with evidence and return to §1. **Evidence outranks model consensus — including this memo's.**

### 5.2 Why this is cheap
Every enforcement component already exists for other reasons: obligation state machine (#8415), admission gates (Greenlane), independent signed receipts (epistemic-producer-rs), settlement (battalion-settlement-rs), metering (Battalion), observability (Langfuse-class), routing (LiteLLM). The experiment adds only: a DAG node store (content-addressed KV — Turso/Postgres class, free tier), the retrieval index over intent-patterns, and the conformance-suite harness. Estimated 20–30 machine-hours beyond the existing #8415 slice.

---

## 6. Measurement, economics, and tiered requirements

### 6.1 Compression fidelity (Q9a)
- **Semantic fidelity:** fraction of sampled contexts (including held-out and adversarial contexts) where φ passes. Stored per node; decayed by drift monitors for model-contract transforms.
- **Behavioural equivalence:** warm-path effect distribution vs cold-path reference on matched intents; divergence beyond tolerance ⇒ fidelity event ⇒ refinement or quarantine.

### 6.2 Avoided reasoning (Q9b)
Per execution: `Δ = cost_cold − cost_warm` in tokens, latency, and £, metered by joining run-cost records to effect receipts (the Battalion B-01 settlement join — metering joined to effect, not to narration). Headline estate metrics: hit-rate `h`, `ΣΔ`, and waste ratio (settled/unsettled).

### 6.3 Economic value (Q9c)
`V(cc) = ΣΔ + Σ(price realised per execution) − cost_derivation − cost_validation − cost_revalidation`. Honest note: V is negative for most young primitives (validation dominates); the enterprise thesis requires hit-rate and generalisation (§3.2 upward moves) to compound. This is the referendum's biggest economic uncertainty (§7-D2).

### 6.4 Cumulative intelligence (Q9d)
Not node count (Goodhart-bait) but: validated-DAG mass × intent-space coverage (measured against a versioned intent taxonomy) × hit-rate trend × falling mean-time-to-effect × falling waste ratio. If the DAG grows but h does not, we are hoarding, not compounding.

### 6.5 Requirements evolution per validated tier (Q11)
Reuse the AL ladder; a primitive carries a tier field and promotion is receipted:

| Tier | Gate (all receipted) |
|---|---|
| T0 Experimental | Executable φ exists; passes on ≥1 validated context |
| T1 Validated | The §5 experiment passes; fault-injection clean |
| T2 Production | Multi-context fidelity ≥ threshold; adversarial suite; drift monitors live; authority scopes audited |
| T3 Merchandise | Tenant isolation, metering join, tri-register terms, third-party-verifiable receipts, SLA backing |

Each tier **ratchets invariants upward** — nothing required at tier n may be relaxed at tier n+1.

---

## 7. Existing asset reconciliation (Q12)

- **RETAIN (load-bearing):** FLOW/Temporal spine; Greenlane admission gates; Optimus verification; KARMA settlement; Legion canonical IR (precedent for the transformation IR); LiteLLM router; Langfuse-class observability; MCP contracts; battalion-settlement-rs; epistemic-producer-rs; lane registry; intercloud portability/escrow machinery.
- **TRANSFORM:** the handwritten intent catalogue → *seed corpus* — each entry re-derivable into a candidate primitive (it is data about past wants, not the machinery); AGENTS.md/doctrine files → invariant packs (ν sets) attached to primitive classes; scorecard/dual-ranking → authority-tier input to α.
- **CONSOLIDATE:** the six launchers' divergent claim/dispatch paths → one admission path (the lattice's); duplicated context-sync patterns (argon 4-file, gemini-sync) → one Otto custody plane over the DAG.
- **RETIRE:** narrative-only completion receipts and self-certified statuses (census law: inference capacity without settlement = unsettled work); the catalogue as any form of authority; any component whose effect cannot be expressed as a φ.

---

## 8. Explicit dissent, uncertainties and failure modes

- **D1 — Compression hull limits.** Retrieval economics hold only within the convex hull of validated contexts; genuinely novel intent classes are always cold. The library may stay thin for a long time. *Mitigation: generalisation operators (join moves); honest coverage metrics (§6.4).*
- **D2 — Economic model unproven.** Validation cost may chronically exceed avoided reasoning for low-frequency intents; merchandise revenue is speculative until T3. The estate's £200/mo ceiling means this must be proven on the #8415 slice before any library machinery is built (§5).
- **D3 — Effect predicates are the hard core.** Verifying LLM-produced effects mechanically is solved-in-design only for verifiable domains (code with tests, infra with probes) and OPEN for general tasks — the library's coverage ceiling is exactly this problem's solution frontier.
- **D4 — Model drift.** Model-contract transforms decay silently; continuous re-validation could eat the margin. WASM/pipeline forms preferred wherever the thought is expressible deterministically.
- **D5 — Composition attack surface.** Composed codes multiply injection paths and confused-deputy risks (authority binding through A·B chains); INV-1 is necessary, not sufficient — adversarial composition testing required at T2.
- **D6 — Premature-abstraction risk (strongest internal dissent).** The estate currently has 110 unsettled lanes and a settlement layer only just wired. Building a thought-economy abstraction before the settlement join (B-01) lands risks repeating the generation-without-metabolism failure at a higher level of grandeur. **The referendum must not become a reason to pause the burn-down.**
- **D7 — Metric Goodharting.** Hit-rate, node-count and coverage are all gameable; dual-metric min-policies and inquisitor-class review required (estate P8 precedent).
- **D8 — Diligence language.** "Executable thought" must never appear in acquisition materials without the receipt machinery behind it; the honesty register applies.

## 9. Binding vote and justification

**VOTE: YES — CONDITIONAL.**

Adopt architecture **E** (content-addressed verified-transformation DAG, §3) as the canonical form of the Intent Library and the definition of Command Codes, subject to three binding conditions:

1. **Sequencing:** the only funded path is through the §5 experiment on the #8415 vertical slice. No library machinery, no merchandise surface, no new abstraction layer before T1 proof. (D2, D6.)
2. **Falsifiability supremacy:** INV-5 is constitutional — no node without an executable effect-predicate, no execution without fresh evidence, no receipt without an independent verifier. Where this memo conflicts with measured evidence, the memo dies. (Q9, §5.)
3. **Model and provider independence as an admission gate:** any primitive whose τ or φ is welded to a specific model or host is inadmissible above T0. (§4.3.)

**Justification:** the referendum asks what Meridian owns that a model vendor does not. Only architecture E converts performed reasoning into a persistent, verifiable, composable, alienable asset with an auditable ledger of provenance and effect — the only form in which "compressed executable thought" survives technical diligence. Every alternative sells something adjacent to thought (invocations, executions, capabilities, or opaque weights) and forfeits either falsifiability or independence. The conditional structure of the vote exists because the estate's own history (110 landed lanes, zero certified effects) is precisely what this architecture is designed to make impossible — and precisely what it must not be allowed to reproduce at the abstraction layer.

*Submitted for adjudication. Evidence outranks model consensus — including mine.*

— Kimi seat, Council Referendum 001
