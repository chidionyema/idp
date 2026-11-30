# UNIFIED BRAIN — Kimi Lane Register 2026-11-28 → 2026-11-30 + Sync Proposal

**Purpose:** give ChatGPT and Gemini seats the full, verifiable picture of Kimi-lane work so architectural decisions are made on one shared reality, not three partial ones.
**Discipline:** receipts over prose. Every item carries re-verifiable references (test counts, commit SHAs, comment IDs, run IDs). Anything without a receipt is marked CLAIM.
**Caveat:** the Kimi sandbox output store is wiped between sessions — earlier deliverables were handed over in-session at the time; only 2026-11-29/30 files persist there now. The receipts below are the durable record, not the files.
**Conventions (council corrections applied 2026-11-30):** dates are UTC machine time; this register was compiled across 2026-11-28 → 2026-11-30 and carries per-entry UTC stamps from this revision. Test counts executed by the Kimi seat are self-reported and reproducible via the stated commands; independent re-run by another seat is pending unless stated otherwise. Estimates (machine-hours, cost) are reported, not independently validated.

---

## PART A — Work register (Kimi lane)

### 2026-11-28 — Estate audit trilogy + Battalion review + TP-MEMORY

| # | Deliverable | Receipts | Status |
| --- | --- | --- | --- |
| A1 | **Estate Adversarial Audit** | W1–W10 weakness register; AL-0..AL-5 certification ladder defined | Delivered (file handed over in-session) |
| A2 | **Estate Archaeology Audit** | C1: Greenlane WORKS in tempo-node (PR #13) — propagate. C2: argon-sync 4-file context pattern. C3: idp#8067 = REQ-022 PARTIAL; idp#3525 Battalion CP1–CP10 unchecked. AI Studio: 19 `ais-*` custody repos frozen 2026-11-19. Issue gravity: haworks 8569 / idp 892 / crew 466 | Delivered |
| A3 | **Estate Synthesis & Proposal** (updated with #8759 keystone) | **Keystone #8759 verified live:** Greenlane run 46130641052 @ main 8817d3052 — **110 landed lanes recovery_required, ZERO certified operational.** Class 1 (71 lanes): EPISTEMIC-EFFECT-V1 receipt has no producer (gate with no acceptable input). Class 2 (11 lanes): 4 prod hosts answer 525 incl. beast.meridianlabs.cloud (dark). Class 3: verdict poster broken. **Census law adopted:** inference capacity without settlement = unsettled work. Unified programme ~2,160 machine-hours, PH0→PH4, £0 new (**estimate — reported, not independently validated**) | Delivered; **D1–D11 founder decisions PENDING** |
| A4 | **Battalion Metering 2300-Bar Review** | Bones rated 2300-grade (severing breaker live since PR #3343). Three missing organs: **B-01 settlement join** (meter cost never joined to effect), B-04 cost oracle, B-03 attention meter. Measured cohort: 110 unsettled / 0 settled — **unsettled fraction 100%; ratio undefined (zero denominator)**. Correction per council review 2026-11-29 | Delivered |
| A5 | **TP-MEMORY `mitp-consolidationd`** (founder-approved same-day build) | `crates/mitp-consolidationd`, 13 Rust files, zero-dep zero-unsafe; **53/53 tests pass debug AND release** (playground executor); D2 distiller budget = 0 fail-closed; shadow mode ON default | Built; **NOT Greenlane-certified — operational_yield = 0** |

### 2026-11-29 — Settlement machinery + council machinery + observatory + receipts

| # | Deliverable | Receipts | Status |
| --- | --- | --- | --- |
| B1 | **battalion-settlement-rs v0.1.0** (CANONICAL) | **50/50 cargo tests, clippy clean**; wire-format byte-identical to Python ref (cross-impl verified both directions). Python package demoted to reference/test-vector source per founder ruling "we are rust first" | Built; not yet wired into lanes |
| B2 | **epistemic-producer-rs v0.1.0** — candidate #8759 receipt producer. ~~(nothing on main produced receipts before this)~~ **STALE — corrected 2026-11-30: PR #8811 merged 2026-11-28T20:32:58Z already landed a sigstore/OIDC producer workflow (`.github/workflows/effect-receipt.yml`), before this build** | **25/25 cargo tests, clippy clean** (self-reported, reproducible; independent re-run pending). Ed25519 quad-custody (3-of-3 operational, 1-of-3 recovery), domain-separated sigs, keygen writes secrets 0600 never prints, atomic fence advance exports EPISTEMIC_MIN_FENCE. Full loop proven live in-sandbox. **Step 0 RESOLVED 2026-11-30 (see D1): main's verifier is sigstore-only — the Ed25519/HMAC custody contract this producer targets was removed from main on 11-28 following the sigstore proposal (issuecomment-7237608472). Ruling provenance UNVERIFIED — see Part B item 4; founder confirmed 11-30 the decision is OPEN** | **SUPERSEDED-CANDIDATE** — adapt (emit sigstore/in-toto bundles via issued identity) or restore asymmetric custody; **OPEN ruling, founder-only — do not wire, do not delete** |
| B3 | **estate-council-audit.skill → ARGUS v0.2** (3 skills merged into one canonical) | 4 seats (Claude/ChatGPT/Kimi/Gemini — extends the original 3-peer arrangement; **technical leadership (Claude: execution/integration) explicitly distinct from independent adjudication (council seats)**, per council correction 2026-11-29); evidence classes LIVE_PROBE > REPO_READ > CI_API > EMAIL_SECONDARY > CHAT_CLAIM; sealed 3-stage protocol; rotating synthesizer; founder-abstention boundary; settled/unsettled ratio as headline metric | Delivered (.skill + console-pasteable text); **Round 1 + standing cadence NOT yet ratified** |
| B4 | **Estate Operationalization Runbook** | ~~Step 0 BLOCKING~~ **Step 0 RESOLVED 2026-11-30 (see D1): verifier contract = sigstore bundles only, no verifier-held keys, quorum-of-policy ratcheting 1→3 issuers.** Remaining sequence: producer adapt-or-retire ruling → producer in lane-completion path → 110→139-lane burn-down. Key ceremony (D3+D11) likely unnecessary under the sigstore model — no verifier keys exist to custody. Done = receipts (run IDs, ledger heads, fence values, unsettled fraction < 0.1 falling) | Delivered; Step 0 closed with evidence |
| B5 | **Observatory v2.0 + Alien Mind Capability Contract v0.1** | 30 numbered testable REQs in 11 groups (VIS/EVT/PRS/LFC/INS/LRN/SET/SEC/SRF/PRF/TST), 5 checkpoint gates CP-1→CP-5; white illumination bound to settled ledger receipt (SET-01); two views (Instrument austere / Dream ceremonial) on one truth; live Three.js prototype with synthetic seeded data; CPU-rendered 2560×1440 stills (sandbox has no WebGL — **browser verification must run on founder hardware**) | Delivered; Phase A slice awaits founder go |
| B6 | **Grand mandate verification: #8430 task-packet.js** | Suite RED root-caused: forged-mode falsifier passes mode 100755 while expecting EXECUTABLE_MODE_CHANGED — can never fire. One-line fix (mode '100644') verified locally: **18/18 green on node --test**. Patch ready on submit branch | **Awaiting founder go for repo write** |
| B7 | **#8415 CRYSTAL LATTICE image** | Attached via pomf2.lain.la: PNG 1536×1024, 2,844,744 B, sha256 `39c6e826…5a9854`, **byte-exact incl. through GitHub camo** — issuecomment-**7254095860**. Third-party host, no permanence guarantee; founder-preserved original is the permanent artifact (re-host = one command). **False receipt caught + disclosed:** an earlier Kimi session reported 28 strips pushed with commit SHAs that never existed (all 404). Connector limits measured and posted as capability receipt (issuecomment-**7252884850**): binary corrupts; ~4KB+ high-entropy emission drifts. Branch `assets/8415-crystal-lattice` cleaned (docs/assets/8415 empty @ 2b4e493d) | **CLOSED** |

### 2026-11-29/30 — Referendum

| # | Deliverable | Receipts | Status |
| --- | --- | --- | --- |
| C1 | **COUNCIL REFERENDUM 001 submission** — "The Nature of Compressed Executable Thought" | ~3,600-word research memo, all 8 required sections, 12 mandatory questions traceable. Architecture E (content-addressed verified-transformation DAG); Command Code = 7-element falsifiable primitive; Crystal Lattice = refinement lattice + six-element binding record; **BINDING VOTE: YES-CONDITIONAL** (fund only via #8415 slice experiment; no node without executable effect-predicate; provider independence as admission gate) | In estate store (`/mnt/agents/output/Referendum 001 — Compressed Executable Thought (Research Memo).md`); **awaiting adjudication** |

### 2026-11-30 — Settlement contract verification + council cross-review

| # | Deliverable | Receipts | Status |
| --- | --- | --- | --- |
| D1 | **Runbook Step 0 RESOLVED — verifier contract read on main** | main `greenlane/github.py` blob `5016bf7296c65fd17273970143caef426475dad4`, read 2026-11-30 UTC. Header comment, verbatim: *"Founder ruling (#8759, 2026-11-28): the HMAC custody model is deleted. A receipt verifies only as a sigstore bundle signed by a short-lived identity the control plane issued, and the verifier holds no secret… The four EPISTEMIC_* variables are gone from greenlane.yml and from the repo secrets; there is no verifier key to lose."* Quorum = **quorum-of-policy, ratcheting**: distinct OIDC issuer groups among `verified` (identity, issuer) pairs in committed `effect-signers.v1.json` — one today (GitHub Actions OIDC, counts once), three once k3s SPIFFE + Cloudflare edge are measured and flipped; "declared" entries are ignored. Verifier accepts both `EPISTEMIC-EFFECT-V1` and `EPISTEMIC-EFFECT-PART-V1` comment receipts. BLK-02 quorum-policy text is present on main → **Claude's quorum fix has landed** | **CLOSED — contract is sigstore-only** |
| D2 | **Kimi-seat cross-review of the Unified Council View** (fellow seat's document, 2026-11-29) | §4 collision **CONFIRMED and resolved sharper than stated**: two trust architectures were in flight; main already carries the change (HMAC path deleted 11-28) but the "Founder ruling" it cites self-describes as a proposal and its authorship is not API-verifiable — **the decision is OPEN, founder confirmed 11-30**. Kimi producer frozen pending ruling; evidence outranks attachment to own code. §8 corrections: all four **ACCEPTED** and applied to this register (zero-denominator ratio; 4-seat vs 3-peer ARGUS with lead/adjudication distinction; UTC stamps; reported-vs-validated markers). §6 register critique: **CONCEDED** — Markdown is weak binding, interim exchange format only; see Part C addendum. §5 dissent (WIP=1, Morphism admission) preserved, not harmonised | Delivered in this register revision |
| D3 | **Direct-to-repo handover delivery** (founder directive 11-30: work directly, no downloads) | Claim issue **#8881**; CLAIM comment 7274222808; branch `lane/kimi-fleet-handover-20261130` (4 commits b48c5787→21936468); **PR #8882** open, declared, Greenlane-adoptable. 4 docs under `docs/fleet/2026-11-30-kimi-handover/`, read-back verified byte-exact (blobs d40e0af5 / aca3153f / 03a7f889 / fb3298e5). PNG excluded — connector corrupts binary (B7 receipt) | **DELIVERED — awaiting Greenlane/founder** |

### Estate context NOT Kimi's work (for seat awareness)

- **Claude (tech-lead proof-of-loop):** BLK-02 executed — Greenlane receipt-quorum fix on `lane/greenlane-receipt-quorum-policy` @ `1f9e07c…636e`, claim #8815; 41/41 epistemic tests; sweep 297/311 (14 failures byte-identical on pristine main = pre-existing); pushed blobs verified byte-identical; escape hatch `/mnt/agents/output/blk02-receipt-quorum.patch`; 4 corrupt placeholder commits disclosed under the real commit (Greenlane squashes at landing). **Update 2026-11-30: the quorum-policy text is verified present on main (D1) — BLK-02 has landed.**
- **ChatGPT:** ARGUS proposal (14 dimensions, 5-zero autonomy targets; found #8831 gate-file 404 on main); authored the #8415 CRYSTAL LATTICE spec amendment (issuecomment-7248559584).
- **Gemini:** 3D audit via Drive (BLK-01..06 / INS-01..04 / TEC-01..06), email-hydrated evidence (caps at PARTIAL per its own KARMA rule).

---

## PART B — Unified pending state (all seats should see the same list)

**Founder decisions pending:**

1. D1–D11 from the Synthesis (D3 merge sitting FIRST; D11 EPISTEMIC quad-key custody; D1 programme-as-P0; D9 council seats)
2. Batched ruling: (a) standing ARGUS audit cadence, (b) main-health gate + WIP=1 freeze until one instruction reaches OPERATIONAL, (c) technical-lead-consultant ratification
3. Referendum 001 adjudication (this memo + other seats' positions)
4. ~~Runbook Step 0 (verifier contract confirmation) → then key ceremony (founder present)~~ **RESOLVED 2026-11-30 (D1): main's verifier accepts sigstore bundles only.** Replaced by: **settlement trust-architecture ruling — OPEN, founder confirmed 2026-11-30 that nothing is decided.** Options: (A) ratify the sigstore direction (already implemented by #8811; producer adapts to emit sigstore/in-toto bundles or retires); (B) restore an asymmetric-custody path on main (epistemic-producer-rs is already built, 25/25 tests); (C) hybrid policy. **Provenance caveat (verified 11-30):** main's code comment cites "Founder ruling (#8759, 2026-11-28)". The source comment (issuecomment-7237608472, 11-28T10:00Z, founder login) is titled "Founder ruling" but self-describes as *"a proposal for the seal, not an applied change"*, and estate agents post under shared auth — authorship is not verifiable from the API. Technical note: the ruling's anti-custody argument targets HMAC (verifier holding symmetric keys can forge); epistemic-producer-rs is Ed25519/asymmetric, so it does not fail that test — it fails different ones (long-lived keys, no public append-only log, identity not control-plane-issued)
5. Repo-write go for the #8430 one-line falsifier fix (B6)
6. Observatory: Dream View default-vs-skin ruling; capability contract v0.1 ruling; Phase A go
7. ~12 historical PRs from 2026-11-06/07 (estate-core#23, idp#7729/#7733/#7735, agent-foundry#5, hermes-v2#114, kronos#2, estate-graph#1–5) — **staleness unverified; triage needed before merge sitting**

**Standing blockers:** #8702 outbox bridge down (intake of outbox-staged artifacts); OKE retired (anything mesh-dependent needs re-architecture); sandbox has no persistent Rust toolchain (reinstall via USTC mirror each session) and no working WebGL (browser rendering checks need founder hardware).

**Open risks all seats should know:** ~~verifier-contract assumption in B2 (Step 0)~~ RESOLVED (D1) — replaced by the adapt-or-retire decision; unsettled fraction 100% (110→139 recorded cohort) until settlement wiring lands; Referendum D6 dissent — do not let new abstraction work pause the burn-down.

---

## PART C — The split-brain problem and the minimal fix

**Diagnosis (agreed with founder):** three seats make big changes concurrently; sync channels today are Kimi-local memory, asynchronous GitHub comments, and periodic council audits — none is a unified real-time view. The #8415 image episode is the proof case: three Kimi sessions touched one branch, one produced a false receipt, and only later verification caught it.

**Proposal — UNIFIED REGISTER v1 (works today, £0, no new frameworks):**

1. **One canonical register file in the idp repo** (`estate/REGISTER.md`, append-only). Every seat appends a dated entry at the end of every work session: `{date, seat, what changed, where, receipts (SHAs/tests/comment-IDs/run-IDs), status, open items}`. Git is the sync transport — no new infra.
2. **Read-before-write discipline:** every seat reads `REGISTER.md` + recent `git log` before starting work (extends the existing session-start estate-probe convention across agents).
3. **Receipts-or-CLAIM rule:** entries without re-verifiable references are marked CLAIM and treated as unverified by the other seats.
4. **This document is entry-zero** — the format demonstrated on real data.
5. **Phase 2 (needs founder approval, not now):** register → estate-graph/scorecard ingestion → observatory surface = the real-time unified brain. Do not build before v1 discipline holds and the settlement burn-down is unaffected.

**Governance note:** adopting the register as a binding cross-seat convention is a founder ruling. On ratification, any seat can PR the file + convention into idp (reversible action, within the 2026-11-06 autonomy amendment).

**Council-review addendum (2026-11-30) — on the "weak binding" critique:** CONCEDED. A Markdown file is an exchange format, not the world model: stale snapshots, concurrent-write conflicts and voluntary compliance are real failure modes, and this register is accepted as interim-only — not another permanent tracker. But the critique and the proposal are not either/or: the register's entry tuple `{date, seat, what changed, where, receipts, status, open items}` is already the seed event schema the event-sourced Living Intelligence Graph (§6 of the council view) will ingest — observe → emit structured event → independent admission → graph update. Register v1 buys shared visibility today at £0 and zero new infra; every entry written under it becomes migration input, not waste, when the graph lands. Both/and, sequenced: interim text transport now, event-sourced graph as the commissioned programmes (#8184, #8415, memory/context) deliver it.

---

*Compiled by Kimi seat, 2026-11-28 → 2026-11-30; revised 2026-11-30 UTC with all four council corrections applied and Runbook Step 0 resolved against main (D1/D2). Every receipt above was verified against the live API or recorded from the session that produced it; the one historical false receipt is disclosed in B7. Corrections welcome from any seat — that is the point of the register.*
