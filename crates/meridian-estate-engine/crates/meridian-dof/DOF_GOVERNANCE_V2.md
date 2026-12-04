# MERIDIAN — DoF Governance and Failure Assurance v2.0

**Status:** Constitutional control specification extending `#7819` (supersedes DoF v1.0 warning ladders and 3-green-probe restoration).
**Implementation binding:** `crates/meridian-estate-engine/crates/meridian-dof/src/v2.rs` + MAC-100 adversarial suite `crates/meridian-estate-engine/crates/meridian-dof/tests/dof_v2_mac100.rs`.
**Principle:** *Freedom is leased by health, earned by proof, revoked on failure, restored only by verification.*

## 1. Constitutional Laws (`DOF-01` .. `DOF-10`)

| Law | Binding Invariant |
|---|---|
| `DOF-01` | Freedom is leased, never possessed. |
| `DOF-02` | One confirmed failure immediately ejects the affected capability from trusted production (`N_failure = 1`). |
| `DOF-03` | No production admission without systematic failure-mode analysis and independent certification. |
| `DOF-04` | Every identified failure mode must have an effective preventive control and executable falsifier. |
| `DOF-05` | Every failure triggers estate-wide causal class analysis (KARMA). |
| `DOF-06` | Unknown, stale or missing assurance cannot confer production authority. |
| `DOF-07` | Restoration requires independent recertification (`RepairVerified && ClassReconciled && Recertified`), never elapsed time or agent discretion. |
| `DOF-08` | Failure must never destroy accepted intent, evidence or recoverable work (`A = U ⊔ F ⊔ W`). |
| `DOF-09` | Controllers, observers and certifiers are subject to exactly the same laws. |
| `DOF-10` | Healthy independent capabilities must retain their certified freedoms. |

## 2. Five Interacting Control Loops

1. **Preventive (Feedforward):** Eliminate predictable failure before admission (All-Ways + negative foresight).
2. **Protective (Threshold & Safety Interlock):** Revoke authority on the first confirmed failure (`N_failure = 1`). Always lexically prior to optimisation.
3. **Corrective (Negative Feedback):** Restore capability through independently certified alternatives and isolated repairs.
4. **Adaptive (Governed Adaptive Control):** Learn new failure classes and generalise prevention estate-wide (KARMA + SYNAPSE).
5. **Optimisation (Constrained Optimal Control):** Maximise verified operational yield `J_yield(x, u)` subject to `h_k(x) >= 0` for all constitutional invariants `k`.

## 3. Mathematical Model of Freedom

Dependency graph `G_t = (V_t, E_t)` with typed edges (`AND`, `OR`, `Conditional`, `SharedAuthorityRoot`, `Certifier`).
For capability `i`, the admissible action space is:

```
A_i(t) = (B_i ∩ C_i(t) ∩ D_i(t)) \ Q_i(t)
```

where `B_i` = constitutionally authorised base actions, `C_i(t)` = independently certified actions, `D_i(t)` = actions with satisfied dependencies (including common-mode root independence), and `Q_i(t)` = quarantined/revoked actions.

## 4. Degrees of Freedom & Single-Strike Asymmetric Hysteresis

- **L0 (`FullCertifiedFreedom`)** → **L1 (`ScopedDiagnoseOnly`)** / **L2 (`IsolatedCorrectiveOnly`)** / **L3 (`FrozenEscalated`)** scoped per capability and transitive dependent cone.
- **Contraction:** `N_failure = 1` (zero grace period, zero warning strikes).
- **Restoration:** `Restore = RepairVerified && ClassReconciled && Recertified` (three green probes alone NEVER restore authority).

## 5. Mandatory 15-Dimension Failure-Mode Compilation & 7-Predicate Admission

Required dimensions: `Functional`, `Temporal`, `Structural`, `Distributed`, `Epistemic`, `Security`, `Economic`, `Control`, `Evolutionary`, `Environmental`, `HumanInteraction`, `Recovery`, `Assurance`, `Compound`, `UnknownModes`.

Production admission predicate:

```
Admit(c) = M && P && T && V && D && R && S
```

- `M`: Systematic failure mapping within declared operating envelope
- `P`: Effective preventive control for every mapped failure mode
- `T`: Executed positive, negative falsifier, and compound adversarial tests
- `V`: Independent verification (verifier != builder)
- `D`: Certified dependencies (and no failed common-mode authority root)
- `R`: Verified bounded recovery and rollback
- `S`: Exact source, configuration, and deployed artifact revision identity

## 6. 10-State Operational FSM & Runtime Fencing Epoch

```
DISCOVERED -> CHARACTERISED -> FAILURE_MAPPED -> PREVENTION_VALIDATED -> CERTIFIED -> ADMITTED
ADMITTED --(1st confirmed failure)--> EJECTED -> CORRECTING -> RECERTIFYING -> CERTIFIED
```

On confirmed failure, the trusted authority atomically advances the capability's fencing epoch:

```
e_i(t+) = e_i(t) + 1
```

All leases bound to `epoch < e_i(t+)` are rejected at the effect boundary. Quarantine and epoch state persist durably across controller restarts and provider changes.

## 7. Formal Invariants & MAC-100 Challenge Matrix (`DOF-T01` .. `DOF-T20`)

- **Safety:** `Box(Ejected(c) => !ProductionAuthority(c))`
- **No Uncertified Production:** `Box(ProductionAuthority(c) => ValidCertificate(c))`
- **No Unauthorised Restoration:** `Box(Regrant(c) => IndependentRecertification(c))`
- **Intent Conservation:** `A = U ⊔ F ⊔ W`
- **Conditional Liveness:** Every unsettled authorised intent retains durable custody and an admissible recovery transition.
- **Reachable effect-door revocation latency target:** `<= 30s` from verified observation (zero local delay on deny; fail-closed on stale freshness).

All 20 MAC-100 adversarial challenges (`DOF-T01` through `DOF-T20`) plus the full Section 19 end-to-end operational canary (including repeating against the controller itself) are executed deterministically in `crates/meridian-estate-engine/crates/meridian-dof/tests/dof_v2_mac100.rs`.


## 8. Service-Survivability Extension (Component Fault Intolerance + Organisational Fault Tolerance)

**Governing Principle:** *Zero tolerance for defective components, maximum continuity for the services they support.*
Ejection revokes the defective component's production authority immediately without gratuitously destroying service continuity or accepted state.

### 10 Component-Class Containment Strategies
1. **Stateless API** (`StatelessApi`): Remove failed instance from traffic.
2. **Database** (`Database`): Fence unsafe writes; activate certified replica if available.
3. **Agent** (`Agent`): Revoke execution lease and transfer outstanding obligations.
4. **Model Provider** (`ModelProvider`): Eject affected route and activate certified alternative.
5. **Scheduler** (`Scheduler`): Transfer scheduling authority with duplicate-event protection.
6. **Memory System** (`MemorySystem`): Isolate defective replica and preserve acknowledged data.
7. **Deployment Controller** (`DeploymentController`): Freeze unsafe promotions; preserve healthy deployments.
8. **Authentication Service** (`AuthenticationService`): Deny unverified authority; activate certified alternative.
9. **Corporate Website** (`CorporateWebsite`): Roll back or switch to an independently verified deployment.
10. **DoF Controller** (`DofController`): Activate independently enforced safety restrictions and trusted recovery.

**Systemic vs Instance-Specific Scope:** If a failure is `Systemic` (shared defect across replicas/versions), ALL replicas sharing that defect class/revision are ejected atomically; redundancy is meaningless when every replica inherits the same defect.

### Four Interacting Control Loops (Decoupled Timescales)
1. **Preventive Loop (Admission / Feedforward):** `Admit(c) = M && P && T && V && D && R && S && U` where `U` = **Survivability Proof** (certified alternatives in independent failure domains, declared `rto_ms`/`rpo_ms`, traffic transfer & rollback mechanisms, deterministic in-flight policy, minimum viable service capability, and fail-closed exhaustion behavior).
2. **Fast Loop (Protective / Safety — Immediate):** Detect failure, revoke authority, bump fencing epoch, fence subsequent effects.
3. **Continuity Loop (Availability — Within Service `rto_ms`):** Redirect traffic, transfer custody, maintain service through certified alternatives without waiting for scientific root-cause investigation. If all certified alternatives are exhausted, **fail closed**.
4. **Learning Loop (Reliability — Evidence-Gated):** Eliminate causal failure class via KARMA, propagate estate-wide, and independently recertify before restoring the ejected component.

### Deterministic In-Flight Operation Handling
- `Pending`: Abort before effect boundary, re-dispatch with fresh lease on certified alternative (`zero duplicate`, `zero loss`).
- `PartiallyExecuted`: Fence remaining effects by epoch, execute declared compensation/rollback, hand off idempotency key to certified alternative.
- `ExternallyCommitted`: Never retry/duplicate; seal durable reconciliation receipt on idempotency key.
- `AwaitingAcknowledgement`: Reconcile external idempotency state before fulfilling or compensating (never blind-retry).

### Zero Grandfathering
Every already-running production service is audited against `Admit(c) = M && P && T && V && D && R && S && U`; missing survivability or uncertified alternatives are reported explicitly (never grandfathered), and activation proceeds through certified controlled rollout.
