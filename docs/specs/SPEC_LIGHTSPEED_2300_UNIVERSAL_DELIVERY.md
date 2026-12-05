# SPEC-LIGHTSPEED-2300: Universal Delivery-to-Verified-Operational-Effect Transaction

- **Target Spine:** `chidionyema/idp` (`main`)
- **Programme Bindings:** `#8986` (LightSpeed Ring 1 Promoter), `#9210` (PR-Transport Merge at Certified Head), `#9277` (Universal Cutover), `#9242` / `#9258` (`bin/idp-rehearse-worker`), `#9256` / `#9272` (`catalog/deploy-rehearsals.json` cleanup), `I-9230` / `#9273` (`/v1` doors secret provisioning).
- **Ingress Branch:** `submit/lightspeed-universal-effect-9277`

## 1. Constitutional Separation of Authorities

1. **LightSpeed (`platform/lightspeed-promoter`, Ring 1 Deterministic Delivery Authority):** Owns stages `01_DISCOVERED -> 02_REHEARSED -> 03_PRE_VERIFIED -> 04_PROMOTED -> 05_DEPLOYED -> 06_PROVED -> 07_CERTIFIED -> 08_SUSTAINING` and two-phase verified rollback (`ROLLING_BACK -> ROLLED_BACK_VERIFIED | RECOVERY_FAILED_FROZEN`). Zero LLM calls, zero synchronous dependency on external governance daemons, and strictly barred from self-certification.
2. **Optimus (`bin/optimus_fitness_certifier.py`, Independent Verification Authority):** Evaluates three pairwise-orthogonal proofs (`artifact_identity`, `operational_behaviour`, `independent_effect`) per service class from `catalog/service-verification-contracts.json` and issues attested `OptimusFitnessCertificate` payloads.
3. **Chronos (Temporal Assurance Authority):** Receives durable `CHRONOS_SUSTAIN_REGISTER` envelopes from `LightspeedBranchDO` `receipt_outbox` to run continuous recurring fitness checks on every certified deployment.
4. **KARMA (Corrective Learning Authority):** Receives `KARMA_FAILURE_CLASS_OBLIGATION` envelopes on any `01..08` failure to execute `CA1–CA5` failure-class generalisation and estate-wide recurrence prevention, with zero abandoned deployment obligations.
5. **External Self-Certification Guard (`sovereign-oneshot-certifier.mjs` + `otto-lifeboat`):** Certifies `lightspeed_self` out-of-band so LightSpeed never certifies its own release.
