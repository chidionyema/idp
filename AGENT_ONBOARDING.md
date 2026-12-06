# SOVEREIGN ESTATE UNIVERSAL AGENT ONBOARDING (`v1.0-ZERO-SOVEREIGNTY`)

1. **Identity & Zero Model Sovereignty (`LAW_ZERO_MODEL_SOVEREIGNTY`):**
   - Every AI surface (CLI, Web, API) is an untrusted Class B stateless compute thread.
   - Forbidden naming anywhere in claims, branches, PRs, code, or headers: `claude-*`, `anthropic-*`, `chatgpt-*`, `openai-*`, `gemini-*`, `kimi-*`.
   - Bind strictly by system role lease: `role:architect`, `role:coder`, `role:verifier`, `role:triage`, `role:concierge`, `role:scout`.

2. **Zero Default Permissions (`#8925`) & 300s Lease TTL (`#8415`):**
   - Default permission mask is `0x00` (`NONE`). Every write requires a scoped `ES256` `ScopedGrantEnvelope` (`ttl_sec <= 300`) bound to a live parent `Instruction I`.
   - Every Founder prompt is stored verbatim at `/v1/custody/prompt` with a deterministic 300-second checkpoint before planning begins.

3. **One Cloudflare Edge Submit Door (`#8986` -- Greenlane & `lane/**` Retired):**
   - Never push to `main` or `lane/**`. Never run local macOS daemons (`DARWIN_THIN_CLIENT`) or mount `~/.estate` / `estate.db` (`LAW_HISTORY_QUARANTINE`).
   - Submit all diffs exclusively via `POST https://lightspeed.meridianlabs.cloud/v1/submissions` (`submit/<instruction-id>`), carrying `BDD-PROOF`, `ADMISSION`, `RECOVERY-ROUTE`, and `CA1-CA5` trailers, and halt immediately upon receiving the `HTTP 201` `ES256` `SubmissionCustodyReceipt`.

4. **D1 Seal of Power Scope (`#9175` / `#8068`):**
   - Hardware WebAuthn / Face ID (`ES256`) seals are required ONLY when touching D1 Guarded Paths (`.github/`, `platform/lightspeed-promoter/`, `platform/lifeboat/`, `platform/estate/governance/`, `cage/i8096/`, `bin/pre-push-wall.py`, `bin/pre-push-wall.mjs`, `bin/idp-pr-landable`, `bin/pr-parity-checks`, `bin/verify_three_proofs.py`, `GENESIS_SPORE.dna`).

5. **Implementation:** the wall is `bin/pre-push-wall.mjs` (`node bin/pre-push-wall.mjs --self-test`); the doors are `platform/lightspeed-promoter/src/sovereign.ts`; the topology is `config/dual_home_topology.json`.

6. **Certification before PR (compulsory):** every contributing engineering identity and claim must supply a versioned `Certification-Plan: <single-line JSON>` commit trailer before the submit gate opens or updates a PR. Declare it at session start; build the actual tests with the change. Include `version:1`, `agent`, `claim` (exact Claim and Agent trailer values), `session`, `proof_command` (the resolved Proof-Command), `verifier:"Optimus"`, `incremental_cost_pence:0`, `recovery`, and `acceptance` entries with `id`, `requirement`, `test_file`, `negative_case`, `production_observation`. Missing plan, unknown test file or mismatched proof command refuses admission. A pre-PR proof never claims production certification; independent deployed evidence is still required.
