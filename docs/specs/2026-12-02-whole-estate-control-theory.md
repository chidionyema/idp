# Spec: Meridian Whole-Estate Hierarchical Hybrid Control & Obligation Conservation

- **Date:** 2026-12-02 (UTC)
- **Status:** Proposed (authoritative composition of `#8184`, `#8415`, `#8844`, `#8847`, `#8877`, `#8881`, `#9012`, `#9014`)
- **Claim:** `chidionyema/idp#8847`
- **Homes (per Founder 2026-11-17 / 2026-11-30):** Cloudflare Edge (`live.meridianlabs.cloud`, `llm.meridianlabs.cloud`, `lightspeed.meridianlabs.cloud`) and GitHub Actions. No laptop process or `127.0.0.1` URL is an estate home.

---

## 1. Problem Statement & Observed Failure Class

When Kimi's 2026-11-28 → 2026-11-30 handover PR (`#8882`) was closed unmerged after a 15-minute claim heartbeat lapse and its branch (`origin/lane/kimi-fleet-handover-20261130`, `70414deda`) sat stranded off `main`, the work vanished from operational awareness despite intact Git objects. Simultaneously, formal continuous-time Control Barrier Functions ($\dot{h} + \gamma h \ge 0$), Lyapunov convergence, and queueing stability already existed in `intake/mitp-thinking-packs-v1/crates/mitp-thinking-packs/src/control.rs` while `platform/estate/gates/cbf_barriers.py` enforced only static admission checks (CBF-1..4), and `#8415`'s obligation exit-boundary enforcement (`origin/submit/8415-obligation-exit-boundary-20261126`) sat unmerged.

This is a single structural control-theoretic failure class: **open-loop actuation without state estimation, dynamic forward invariance, or machine-enforced obligation conservation**.

---

## 2. Mathematical Formulation

### 2.1 Whole-Estate State Space

Model the estate as a hierarchical, distributed, hybrid dynamical system with state vector:

$$x_t = (I_t, K_t, W_t, R_t, D_t, E_t, A_t)$$

evolving under authorised control inputs $u_t$ and external/internal disturbances $d_t$ (provider outages, agent crashes, network partitions, reasoning errors, quota shifts):

$$x_{t+1} = F(x_t, u_t, d_t)$$

with imperfect, delayed observations $y_t$:

$$y_t = H(x_t) + v_t$$

Internal agent reports are treated as noisy observations $y_t$, never as ground truth $x_t$. The state estimator $\hat{x}_t$ reconciles internal reports against independent external oracles (Git object/ref state, Cloudflare Worker `/health` probes, GitHub Actions runs, signed external effect receipts).

### 2.2 Canonical One-Layer Mapping (Zero Duplication, AGENTS.md §6)

Every control domain maps onto exactly one existing Meridian layer:

| State component | Regulated quantities | Canonical owner / module | Authoritative runtime home |
|---|---|---|---|
| $I_t$ **Intent & Obligations** | Desired vs. verified outcomes; conserved obligations $U_t$ | `platform/estate/continuity/` (`#8415`) | Cloudflare Edge + durable ledger |
| $K_t$ **Knowledge & Epistemic** | Freshness, contradiction, provenance, negative memory | `estate-graph` (`growmos`), `#8184` LIG, `platform/meridian-core-engines/crates/mitp-consolidationd/` (`#8802`, promoted via `#9046`) | Federated graph + cloud memory (`#9005`) |
| $W_t$ **Workforce** | Agent capacity, lease fencing, quality, stagnation | `platform/estate-live-state/src/agent-session-do.mjs` (`#9014`/`#9016`), `meridian-legion` | `live.meridianlabs.cloud` |
| $R_t$ **Resources & Infra** | Disk/swap headroom, provider diversity, route truth | `platform/estate/gates/cbf_barriers.py` (CBF-2/3/6), `meridian-control` (CBF-7), `platform/router-edge/` | `llm.meridianlabs.cloud` + GitHub Actions |
| $D_t$ **Delivery** | Merge throughput, queue stability $\rho < 1$, verified settlement | `platform/lightspeed-promoter/` (`#9012`), `#8877` consolidated landing | `lightspeed.meridianlabs.cloud` |
| $E_t$ **Economics** | Billing isolation, escrow budgets, marginal yield | `meridian-ledger` (`BudgetLedgerDO`, `estate.lane-fitness.v1`), `meridian-battalion`, CBF-1 | Cloudflare Edge DO + CI gates |
| $A_t$ **Attention** | Founder interruptions, cognitive friction, voice-first readback | `platform/estate-live-state/` (`pulse-page.mjs`, AEI-2300 `#9013`) | `live.meridianlabs.cloud` |
| **Science / System ID** | Empirical $F(\cdot)$ identification, counterfactual replay | `#8844` EIDOLON behavioural twins, HELM evals | Offline / GitHub Actions |

---

## 3. Control Hierarchy & Invariants

The estate is **not** governed by one monolithic controller. Local controllers regulate their own domains under four formal system-wide invariants:

### 3.1 Invariant 1 — Obligation Conservation Law (`#8415`, `#8881`)

For any observation interval $[t, t+1]$:

$$U_{t+1} = U_t + N_t - S_t - C_t$$

where:
- $U_t$: outstanding (non-terminal) obligations at $t$,
- $N_t$: newly accepted obligations in $(t, t+1]$ with immutable `goal_digest` and `mandate_version`,
- $S_t$: independently verified operational settlements (`OPERATING` with verified external effect receipt),
- $C_t$: explicitly authorised terminations (`CANCELLED` / `AUTHORISED_TERMINATION` with authority receipt).

**Conservation property:** Closing a PR unmerged, worker exit `0`, crash/SIGKILL, lease expiry, session wipe, provider switch, or infrastructure migration yields $\Delta S_t = 0$ and $\Delta C_t = 0$, so $U_{t+1} = U_t$. Any discrepancy $\Delta_{\text{bal}} = U_{t+1} - (U_t + N_t - S_t - C_t) \ne 0$ trips a fail-closed `ConservationViolation`.

### 3.2 Invariant 2 — Forward Invariance via Static + Dynamic CBFs (`#8847`)

Safe set $\mathcal{C} = \{x : h_i(x) \ge 0\ \forall i\}$ is maintained by composing:

- **Static / Admission CBFs (`platform/estate/gates/cbf_barriers.py`):**
  - `CBF-1`: Billing-class isolation (`MONTHLY_SUB` vs `API_CREDIT` vs `FREE_LOCAL`).
  - `CBF-2`: Infrastructure bulkhead isolation (no single-host loopback coupling without degraded fallback).
  - `CBF-3`: Disk quota headroom and bounded log ring-buffers ($h_3 = \text{ceiling} - \text{used} \ge 0$).
  - `CBF-4`: Non-proxy settlement (forbids settling obligations on untouched proxy `/health` endpoints).
  - `CBF-5`: Anti-hardcoding configurability (`policy/founder-config.v1.json`).
  - `CBF-6`: Zero-SPOF multi-provider diversity, Cloudflare route truth, and DOF `repairScope` alignment.
- **Dynamic Forward-Invariance CBF (`CBF-7`, canonical Rust `meridian-control` + Python mirror):**
  - Enforces the continuous-time Nagumo/CBF condition before resource cliffs are reached:
    $$\dot{h}_i(x, u) + \gamma h_i(x) \ge 0 \quad (\gamma > 0)$$
    for disk free margin $h_{\text{disk}} = d_{\text{free}} - d_{\text{floor}}$ and swap headroom $h_{\text{swap}} = s_{\text{ceil}} - s_{\text{used}}$, emitting deterministic reflexes (`NOMINAL_LOCAL_ALLOWED`, `PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI`, `BREACH_SHED_LOAD_RECLAIM_AND_OFFLOAD_CLOUD_CI`).

### 3.3 Invariant 3 — Lyapunov Defect-Potential Convergence

Retry and recovery loops must strictly decrease defect potential $V(x)$ by a declared margin $\delta > 0$:

$$V(x_{k+1}) - V(x_k) \le -\delta$$

Violations (`ERR_LYAPUNOV_NON_CONVERGENT`) halt blind retries immediately and force strategy switch or escalation (eliminating unbounded retry / ENOSPC loops, AGENTS.md §9 R5).

### 3.4 Invariant 4 — Queueing Stability ($\rho < 1$)

For delivery and verification queues with arrival rate $\lambda$ and independent certifier service rate $\mu$:

$$\mu > 0 \quad \text{and} \quad \rho = \frac{\lambda}{\mu} < 1$$

When $\mu \le 0$ (`ERR_QUEUE_CERTIFIER_STALLED`) or $\rho \ge 1$ (`ERR_QUEUE_UNSTABLE_BACKPRESSURE`), admission backpressure parks new feature lanes until the certifier drains (directly preventing the 110-unsettled / 0-settled divergence measured on 2026-11-28).

---

## 4. Failure Modes & Explicit BLIND Semantics

All control gates obey the fail-closed exit contract (AGENTS.md §9 R1/R2):
- `0 = SAFE` (all evaluated barriers and conservation balances satisfied),
- `1 = BREACH` (invariant violated; exact rule, margin, and target named),
- `2 = BLIND` (required state input missing, stale, or unreadable — treated as refusal, never pass).

---

## 5. Verification & Falsifiers (Proof of Shape)

No invariant is accepted without executable RED (known-bad rejected) and GREEN (known-good admitted) falsifiers run in CI:

| Invariant | Implementation | Falsifier suite |
|---|---|---|
| Obligation conservation $U_{t+1} = U_t + N_t - S_t - C_t$ & exit boundary | `platform/estate/continuity/` (`accept_txn.py`, `checkpoints.py`, `recovery.py`) | `tests/estate/test_continuity_conserved_objective.py` |
| Static CBF-1..6 + Dynamic CBF-7 + Lyapunov + Queueing $\rho < 1$ | `platform/estate/gates/cbf_barriers.py` + `platform/meridian-core-engines/crates/meridian-control/` | `tests/test_cbf_barriers.py`, `cargo test -p meridian-control`, cross-impl JSON test vectors |
| Live state estimation & mid-flight steer | `platform/estate-live-state/` (`LiveStateDO`, `AgentSessionDO`) | `platform/estate-live-state/test/*.test.mjs` + `scripts/prove-cloud-session.mjs` |
| Delivery promotion safety | `platform/lightspeed-promoter/` | `platform/lightspeed-promoter/test/*.test.ts` |
