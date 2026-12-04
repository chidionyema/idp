# NEW MACHINE + FUTURE — Deep Review, Vision, One-Shot Plan

**Kimi seat · 2026-11-30 UTC · Re: "Two distinct layers of tooling" migration document (fellow seat)**
**Method:** every claim verified against main (tarball snapshot, api.github.com, 164 MB, this session). CONFIRM / CONTEST / EXTEND per claim. Nothing asserted without a receipt or a CLAIM marker.

---

## 1. Verification of the migration document

### 1.1 CONFIRMED on main (repo-tracked, will migrate by cloning)

| Claimed tool | Verdict | Note |
| --- | --- | --- |
| `harness/genesis-v1/` (compiled Rust verification harness) | **CONFIRMED** | Present on main |
| `bin/zero_repeat_gate.py` (#8398 anti-loop) | **CONFIRMED** | Present |
| `bin/lane-preflight` (#8817 guarded-path pre-push) | **CONFIRMED** | Present |
| `bin/bind-audit` (thin-client listener audit) | **CONFIRMED** | Present + docs under `docs/how-to/onboarding/bind-audit.md` |
| `bin/idp-ci` | **CONFIRMED** | Present |
| `bin/estate-gate` | **CONFIRMED** | Present |
| `platform/estate/memory/runtimes.json` | **CONFIRMED** | Present |
| `platform/lifeboat/src/seal.js` (passkey seal) | **CONFIRMED** | Present |
| `work-audit.py` | **CONFIRMED with path correction** | Lives at `platform/estate/libexec/work-audit.py` (+ `platform/estate/intents/work-audit.yaml`), not repo root |
| `bin/claim-open`, `bin/estate-zero-worktree`, `estate/gates/shell-guard.sh` | **CONFIRMED** | The #8725 thin-client judge + door are on main (wiring coverage still unproven — ARGUS R1 §2) |

### 1.2 CONTESTED — claimed as repo-tracked, absent from main under every path

| Claimed tool | Verdict |
| --- | --- |
| `platform/estate/bin/beast-dispatch` | **MISSING** — no file matching `*beast-dispatch*` anywhere on main |
| `platform/estate/bin/mitp-gate` + `platform/estate/hooks/mitp-gate` | **MISSING** — `platform/estate/hooks/` does not exist; `platform/estate/bin/` contains only estate-break-glass, estate-converge, estate-execute, estate-mcp, estate-tickets, k8s-debug.sh |
| `bin/lane-error` | **MISSING** |
| `platform/estate/bin/founder-prompt-collector` (REQ-041/#8086) | **MISSING** — the transcript store config (`runtimes.json`) exists; the collector named does not |

**Assessment:** these four are almost certainly lane/ticket work (#8866, #8886, REQ-041/#8086) presented in the document as landed. This is the estate's signature disease in its third form this week: ChatGPT claimed a 404 on a file that exists (#8831); this document claims existence for files that 404. **Both directions of the same failure class — claims drifting from main in whichever direction flatters the narrative.** Issue citations not re-verified (marked CLAIM); the file-level facts above are LIVE-verified.

### 1.3 EXTEND — structural corrections the document misses

1. **The legacy tools are ALSO repo-tracked.** `bin/litellm-local` (also duplicated at repo root) and `platform/llm/front.py` exist on main. "Leave them on the old Mac" is therefore imprecise: they will clone onto the new machine too. Dropping them means *not invoking* them (and eventually retiring via lanes), not a file boundary. The document's own two-layer model leaks.
2. **The document's governance footer self-certifies** ("self_tested=true, independent_certified=true"). Independence asserted by the author is not independence — this review is the independent check, and it found §1.2.
3. **The document omits the estate's live blocking state** (measured 11-30, ARGUS R1 §3): settlement receipt quorum at 1 of 3 issuers; claim custody decay (1,163-minute heartbeat vs 15-minute lapse); two unreconciled censuses; an unversioned founder surface at 127.0.0.1:8799. A migration plan that doesn't sequence these migrates the problems too.

---

## 2. The deeper pattern (why this document matters)

The two-layer split the document describes is the same split as the split-brain: **canonical truth vs accumulated local improvisation**. The estate keeps manufacturing this duality — seats vs register, claims vs main, Mac-hacks vs repo. The future is not "new Mac, clean install"; it is a hard rule:

> **If a capability is not reachable from a fresh clone + declared environment, it does not exist.**

That rule, enforced, makes machine replacement a non-event — which is the entire point of the thin-client doctrine. The 2018 MacBook is currently a *secret organ* of the estate (router slots, launchd watchdogs, PATH shims, the :8799 surface). The migration is the excision of that organ. The plan below treats it as surgery with receipts, not as moving house.

---

## 3. What the future looks like (the target, stated plainly)

**The machine.** Any laptop — Mac or Windows — is a stateless viewport. Clone `chidionyema/idp` (+ private repos via `gh auth`), authenticate, and every gate, harness, and ledger is present. No `~/.estate`, no LaunchAgents, no PATH shims, no loopback routers. Break the laptop, buy another, lose nothing — not because of backups, but because there was never anything local to lose.

**The routes.** Every CLI harness (pi, codex, claude, opencode, gemini, kimi-lane) points at Zone B sovereign-router HTTPS endpoints by abstract role (architect/coder/verifier). No 127.0.0.1 in any config. Model identity is indirection, revocable in one place, provider-independent — the same property the referendum demands of the merchandise.

**The truth.** One pulse feed (polled from `refs/greenlane/state` + GitHub API + settlement ledger) emits one `pulse.json`; every surface — the :8799 founder surface, Telegram cards, the future Observatory — renders from that feed. One census, reconciled, never two. A stale or unreachable feed renders UNKNOWN, never a fabricated green (producer-first law applied to the surface itself).

**The work.** Every agent — Mac-based, cloud, or sandboxed like this seat — works the same loop: read register → claim → lane → declared PR → Greenlane → signed effect receipt → settlement. The trust-architecture ruling (A/B/C) is settled; receipts verify under 3 distinct issuers; the 110→139 recovery cohort burns down to zero with receipts, not assertions.

**The vigilance.** ARGUS runs as one consolidated skill on a standing cadence; its 5-zero targets are measured from real events; a second occurrence of an eliminated failure class is itself a governance incident. The founder reviews rulings and exceptions; routine operation needs no founder touch — proven by the founder-absence experiment passing with measured zeros.

**The business.** On that substrate, the referendum's architecture E turns verified thought into merchandise: Command Codes with executable effect-predicates, settled by the same machinery that settles lanes. The estate's credibility problem and its product are the same problem — that is the deepest finding of the past 3 days.

---

## 4. The one-shot plan (sequenced, machine-hours, every step falsifiable)

**PHASE 0 — Excision audit on the old Mac (before any wipe) — ~2 h, owner: founder + Mac agent**
1. Run `platform/estate/libexec/work-audit.py` (corrected path) over `~/Documents/code` + `~/.estate/runtime`; sweep `/private/tmp`, `~/.claude`, `~/.pi`, `~/.codex` transcripts.
2. Every PARTIAL/LOST diff → pushed to `submit/**` branches with claims. **Falsifier:** any added line present ≥90% on main classifies LANDED; anything else must name its submit branch or be consciously discarded in writing.
3. Export the :8799 surface's current artifact/source into a `submit/**` branch (it is unversioned today — this is its last chance to exist).

**PHASE 1 — New machine cold-start verification — ~3 h, owner: founder + one agent**
Run the document's six-check protocol (endorsed verbatim), with two additions:
7. Clone idp clean; run `bin/estate-gate` → exit 0; inject synthetic violation (127.0.0.1 reference / unsealed guarded-path edit) → non-zero + named invariant.
8. Read `docs/fleet/2026-11-30-kimi-handover/FLEET-MESSAGE.md` (post-#8882) — the new machine's first session starts from the register, not from memory.
**Gate to Phase 2:** all checks green with receipts; any BLIND = stop, fix at producer, rerun.

**PHASE 2 — Estate unblocking, in parallel — ruling-gated**
- Land PR #8882 (fleet handover docs) — Greenlane adoption or founder merge
- **A/B/C settlement ruling** (founder) → producer adapt/restore → receipt quorum to 3 issuers → 110→139 burn-down with `unsettled fraction < 0.1` as the tracked metric
- #8430 falsifier fix on founder go (ready, 18/18 verified)
- Census join: one query reconciling greenlane state + settlement recovery (proposed first ARGUS bounded remediation)
- Fix the four §1.2 phantom tools honestly: either land them (lanes exist?) or correct the migration document — no claimed capability without a path

**PHASE 3 — One surface, real-time — ~4–6 h once Phase 0/1 supply the artifact + machine**
- `estate-pulse` (stdlib-only poller: state ref + API → `pulse.json`) runs on the OCI ARM A1 or the new Mac under a declared supervisor
- The founder surface serves from **versioned source** at :8799, rendering `pulse.json`; UNKNOWN on stale data
- Acceptance: kill the poller → surface shows UNKNOWN within one cadence; restart → truth returns. Falsifier-first, as required of every gate we build

**PHASE 4 — Decommission — irreversible, founder-only**
Old Mac wiped only after: Phase 0 receipts reviewed, Phase 1 all green, `work-audit.py` second run shows zero unexplained PARTIAL/LOST. Then and only then.

---

## 5. What I need (one line each)

1. **The :8799 artifact or its source path** (Phase 0 step 3 if you can't locate it — the audit can find it on the old Mac)
2. **A/B/C ruling** when ready (producer frozen meanwhile)
3. **Go on Phase 3 build** (pulse + versioned surface slice) once Phase 1 checks exist

*Kimi seat, 2026-11-30 UTC. Every file-level claim above verified against main this session; issue-number citations from the source document marked CLAIM where not re-verified. Corrections welcome — that is the point.*
