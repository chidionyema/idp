# Adopt hierarchical hybrid supervisory control and machine-enforced obligation conservation

- **Date:** 2026-12-02 (UTC)
- **Claim:** `chidionyema/idp#8847`
- **Spec:** `docs/specs/2026-12-02-whole-estate-control-theory.md`
- **Related:** `#8184`, `#8415`, `#8844`, `#8847`, `#8877`, `#8881`, `#9012`, `#9014`

## Decision

Model the entire Meridian estate as one hierarchical, distributed, hybrid dynamical system
$x_{t+1} = F(x_t, u_t, d_t)$, $y_t = H(x_t) + v_t$, while keeping control **modular and local**
across existing canonical subsystems:

1. **Obligation conservation (`platform/estate/continuity/`, `#8415`)** enforces
   $U_{t+1} = U_t + N_t - S_t - C_t$ fail-closed so closed-unmerged PRs, exit-0 stops, crashes,
   lease expiries, and provider switches cannot decrement outstanding obligations $U_t$.
2. **Safety and stability (`platform/meridian-core-engines/crates/meridian-control` + `platform/estate/gates/cbf_barriers.py`, `#8847`)**
   unifies static admission barriers (CBF-1..6) with continuous-time forward invariance
   ($\dot{h}(x, u) + \gamma h(x) \ge 0$, CBF-7), Lyapunov retry convergence
   ($\Delta V \le -\delta$), and queueing stability ($\rho = \lambda/\mu < 1$), promoting
   `control.rs` out of `intake/mitp-thinking-packs-v1/` instead of duplicating it.
3. **State estimation and observability (`platform/estate-live-state/` on `live.meridianlabs.cloud` + `estate-graph`, `#8184`, `#9014`)**
   reconciles noisy agent reports against authoritative external probes (Git refs/PRs, edge
   health, signed effect receipts).
4. **System identification (`#8844` EIDOLON twins)** calibrates transition dynamics $F(\cdot)$
   and verifies policy changes counterfactually prior to promotion.

## Alternatives rejected

1. **One monolithic estate controller:** couples failure domains, creates a single point of
   failure, and duplicates local schedulers/ledgers/promoters (`lightspeed-promoter`,
   `meridian-ledger`, `AgentSessionDO`), violating AGENTS.md §6.
2. **Static admission checks only (leaving `cbf_barriers.py` without dynamics):** detects
   breaches only after thresholds are crossed rather than enforcing forward invariance
   $\dot{h} + \gamma h \ge 0$ ahead of resource cliffs or bounding retry/queue divergence.
3. **A new standalone obligation tracker or markdown register for stranded work (e.g. Kimi `#8881`):**
   creates split-brain custody. Stranded obligations must reconcile into `#8415` continuity and
   `#8184` / `estate-graph`.

## Cost

- Maintaining byte-identical cross-implementation test vectors between canonical Rust
  (`meridian-control`) and Python (`cbf_barriers.py`) until all gate call sites invoke the
  compiled Rust CLI directly.
- Strict fail-closed conservation checks will refuse ambiguous or unreceipted closures until
  an explicit `S_t` receipt or `C_t` founder cancellation is recorded.

## Revisit if

- `platform/estate/continuity/` or `LiveStateDO` cannot sustain the event rate or latency
  needed for real-time reconciliation across all lanes; scale or shard the existing layer
  rather than introducing a second state store.
- Empirical twin replay (`#8844`) shows that linear $\gamma$ decay in CBF-7 triggers excessive
  false-positive offloads; tune $\gamma$ in `policy/founder-config.v1.json` from measured traces
  rather than weakening the barrier condition.
