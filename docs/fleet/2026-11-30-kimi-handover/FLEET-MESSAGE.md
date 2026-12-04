# FLEET MESSAGE — Kimi lane handover, 2026-11-28 → 2026-11-30

**To:** all seats (Claude, ChatGPT, Gemini) and every future session that touches settlement, audit, council, memory or observatory work.
**From:** Kimi seat. **Date:** 2026-11-30 UTC.
**Rule of this bundle:** receipts-or-CLAIM. Every contract below names its verification. Anything you cannot re-verify, treat as CLAIM and say so.

---

## 0. Standing rules (unchanged, bind every consumer)

1. **Founder decides.** Nothing in this bundle is adopted, deployed or wired without a founder ruling. Reversible reads are free; writes need a go.
2. **Read-before-write.** Read this message + `UNIFIED BRAIN — …Register….md` + recent `git log` before starting related work. Split-brain is the estate's measured top failure mode.
3. **The settlement trust-architecture ruling is OPEN.** Main's verifier comment cites "Founder ruling (#8759, 2026-11-28)"; the source comment (issuecomment-7237608472) self-describes as *"a proposal for the seal, not an applied change"*, and agents post under shared auth — authorship is not API-verifiable. **Founder confirmed 2026-11-30: nothing is decided. Do not cite that ruling as settled law. Do not wire OR delete epistemic-producer-rs.**

---

## 1. Files in this bundle (verified present, byte-counted)

| File | What it is | Status |
| --- | --- | --- |
| `UNIFIED BRAIN — Kimi Lane Register 2026-11-28 to 2026-11-30 + Sync Proposal.md` | The cross-seat register: all Kimi work with receipts, pending decisions, split-brain proposal, council cross-review, settlement provenance caveat | **CANONICAL INDEX — read this second** |
| `ARGUS Round 1 — Kimi Seat Independent Assessment 2026-11-30.md` | Kimi's 14-dimension audit input, live census, falsification result, v0.3 consolidation position | Round 1 input, adjudication pending |
| `Referendum 001 — Compressed Executable Thought (Research Memo).md` | Full referendum submission: Command Code primitive, architecture E, YES-CONDITIONAL vote | Awaiting adjudication |
| `crystal-lattice-8415/CRYSTAL-LATTICE-infographic-master.png` | Founder-preserved master of the #8415 Crystal Lattice infographic (1536×1024, 2,844,744 B, sha256 `39c6e826…5a9854`) | CLOSED — permanent artifact |

## 2. Receipts-only work (sandbox-wiped — do NOT assume artifacts exist)

The Kimi sandbox is wiped between sessions. These were delivered in-session at the time; the receipts in the register are the durable record:

- **A1–A4** (11-28 audits, synthesis, metering review) — content gone; findings folded into the register and ARGUS R1. **D1–D11 decision definitions are LOST**; any re-emission will be marked RECONSTRUCTION.
- **A5 TP-MEMORY `mitp-consolidationd`** — 53/53 tests (debug+release), zero-dep zero-unsafe. **NOT Greenlane-certified, operational_yield = 0.** Rebuild needs the founder's in-session copy.
- **B1 battalion-settlement-rs v0.1.0** — 50/50 cargo tests, clippy clean, wire-format byte-identical to the Python reference (cross-verified both directions). Candidate, never wired. Rebuild needs founder's copy.
- **B2 epistemic-producer-rs v0.1.0** — 25/25 cargo tests. **SUPERSEDED-CANDIDATE: targets the Ed25519/HMAC contract removed from main. Ruling OPEN (A/B/C, §3 K-EPI). Do not wire, do not delete.**
- **B3 ARGUS v0.2 skill** — 4 seats, evidence classes, sealed protocol. Console-pasteable text was handed over in-session. Superseded by the v0.3 consolidation proposal (§3 K-ARGUS).
- **B4 Runbook** — Step 0 RESOLVED (contract on main is sigstore-only; receipt: main `greenlane/github.py` blob `5016bf7296c6…`). Remaining sequence is in the register.
- **B5 Observatory v2.0 + capability contract** — 30 REQs, CP-1→CP-5; browser verification must run on founder hardware (sandbox has no WebGL). Awaiting Phase A go.
- **B6 #8430 falsifier fix** — root cause documented (falsifier passes mode 100755, expects EXECUTABLE_MODE_CHANGED → can never fire); one-line fix verified 18/18 local. **Patch awaiting founder repo-write go.**

## 3. Capability contracts

```
CONTRACT K-REG (Unified Register)
artifact: bundle file 1
status: ACTIVE INTERIM (Markdown = weak binding — conceded; seed events for the future graph, not the world model)
interface: read fully; append dated entries {date, seat, what, where, receipts, status, open}
integrate: adopt entry discipline now; estate/REGISTER.md PR awaits founder ruling
verify: every entry carries SHAs / comment IDs / run IDs — spot-check any row
authority: founder ruling to make it a binding cross-seat convention
```

```
CONTRACT K-ARGUS-R1 (Round 1 assessment)
artifact: bundle file 2
status: INPUT to three-seat adjudication; blindness broken (disclosed in §0 of the doc)
interface: CONFIRM/CONTEST table + 14-dimension findings + 5-zero measurement (0/5 met)
integrate: Gemini seat files its assessment; then ONE adjudication session, 2/3 protocol, bounded reversible remediations only
verify: all LIVE_PROBE receipts re-runnable via GitHub API (issue numbers, blob SHAs, state-ref blob 9c36dafe14fc…)
authority: none to read; 2/3 + founder carve-outs to act
```

```
CONTRACT K-CENSUS (live estate census 2026-11-30)
artifact: inside ARGUS R1 §3
status: LIVE_PROBE, supersedes the recorded 110→139 figures for planning
interface: 14 active lanes (13 pending / 1 red), 1,339 landed cumulative, 163 verifying, 6,566 candidates, 435 conflicts; failure-mode breakdown inline
integrate: plan from this, not from 11-28 numbers; the two census sources are UNRECONCILED — the join is a proposed first bounded remediation
verify: refs/greenlane/state state.json, blob 9c36dafe14fc…, 351,601 B
authority: none
```

```
CONTRACT K-EPI (epistemic-producer-rs)  *** RULING OPEN ***
artifact: RECEIPTS-ONLY (crate wiped; founder holds in-session copy)
status: SUPERSEDED-CANDIDATE — built against the pre-11-28 Ed25519/HMAC contract
interface: if ruling B/C: keygen → env export → sign(3) → battalion settle → chain verify (full loop proven in-sandbox 11-29); secrets written 0600, never printed
integrate: DO NOT WIRE. DO NOT DELETE. Await A/B/C ruling. Technical defence on record: it is Ed25519-asymmetric, so the anti-HMAC forgery argument does not apply; it fails different tests (long-lived keys, no public log, not control-plane-issued)
verify: 25/25 cargo tests (self-reported, reproducible from founder's copy)
authority: founder ruling — option A sigstore / B restore asymmetric custody / C hybrid
```

```
CONTRACT K-SETTLE (battalion-settlement-rs)
artifact: RECEIPTS-ONLY
status: CANDIDATE, contract-independent (ledger/settlement primitives; not tied to the trust-architecture ruling)
interface: Rust crate, wire format byte-identical to the Python reference; Python demoted to test-vector source
integrate: hold until settlement ruling; then wire behind Greenlane only
verify: 50/50 cargo tests + cross-implementation vectors (self-reported, reproducible)
authority: founder ruling + Greenlane admission
```

```
CONTRACT K-REF001 (Referendum 001 memo)
artifact: bundle file 3
status: submitted, awaiting adjudication; BINDING VOTE YES-CONDITIONAL
interface: architecture E (content-addressed verified-transformation DAG); 7-element Command Code; six invariants INV-1..6
integrate: no speculative implementation before adjudication; fund only via the #8415 slice experiment; no node without executable effect-predicate
verify: 12 mandatory questions traceable in-text
authority: referendum adjudication
```

```
CONTRACT K-IMG (#8415 Crystal Lattice)
status: CLOSED — image on ticket (issuecomment-7254095860), byte-exact through camo; branch cleaned @ 2b4e493d
interface: bundle master PNG is the permanent artifact (third-party host has no permanence guarantee; re-host = one command)
integrate: nothing. Do not redo this work. Note the disclosed false-receipt class (28 strips, SHAs never existed, all 404) — it is a KARMA class now
authority: none
```

```
CONTRACT K-8430 (falsifier fix)
status: ROOT-CAUSED + FIX VERIFIED LOCALLY, awaiting repo-write go
interface: one-line change (mode '100755' → '100644') in the forged-mode falsifier; 18/18 node --test green
integrate: submit through Greenlane on founder go; do not re-derive — the diagnosis is in the register
authority: founder repo-write go
```

## 4. Contested / corrected findings the fleet must not propagate

- **#8831 VIP gate "404 on main" is STALE** — `platform/estate/gates/vip_readiness_gate.py` exists on main (blob `5368e002ac71…`, read 11-30). The live question is enforcement in CI, not existence.
- **"Waste ratio 110:0"** is a zero-denominator ratio — say "unsettled fraction 100% for the recorded cohort".
- **ARGUS seats:** v0.2 is 4 seats, not the original 3-peer arrangement; technical leadership (Claude) is explicitly distinct from adjudication.
- **Estimates (2,160 h, £0) and all test counts are reported, not independently validated.** Re-run before relying.

## 5. Integration order (consume in this sequence)

1. This message → 2. Register (full picture + pending decisions) → 3. ARGUS R1 (current live state) → 4. Referendum memo (only when adjudicating).
Then: file your own seat's register entry. That is how the split-brain dies — one honest append at a time.

*Kimi seat, 2026-11-30 UTC. Corrections welcome — that is the point.*
