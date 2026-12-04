# 2026-12-03: Anti-Stasis Network Protocol (LAW A1-A7 & Approved Decisions D1-D3)

Status: **APPROVED & PERMANENT** (Founder ruling, `2026-12-03T09:07Z` & `2026-12-03T09:42Z`)

## Context

On 2026-12-03 the fleet conducted a cross-surface forensic audit across all active agent sessions (`antigravity-aei-edge`, `4e6aaaf7`, `6edfd795`, `22dcedee`, `f70d65a4`) and 521 failed PR runs over 48 hours. Twelve concrete pause and founder-disturbance classes (`S1-S12`) were measured empirically, including:

- `bin/estate-brief` hanging `>55s` on Turn 1 dialing retired `https://mcp.mumchimp.com/estate/mcp` (`platform/estate/memory/runtimes.json:5`) and stalling on unbounded `live_focus()` / `state_section()`.
- `https://passkey.meridianlabs.cloud/health` returning `HTTP 525` since 2026-11-19 (`founder-passkey-deploy.yml:50`), deadlocking `.github/workflows/` approvals.
- `merge-when-green` saturating GitHub Actions (`295` queued runs) and failing three consecutive runs on GraphQL `HTTP 502` (>1,600 nodes), stranding 33/33-green PRs.
- GitHub `pull_request` test-merge / `update-branch` merge commits defeating `authored_at()` in `bin/claim-gate`, plus cross-PR `SHIP-CONTRACT` collisions on shared epic issues.
- `bin/estate-founder-replies` resuming only local Claude Code sessions and `platform/lifeboat/src/replies.js` dropping Telegram 1-tap `callback_query` events.
- Passive waiting on external OCI Always-Free A1 capacity (`mcp.meridianlabs.cloud` `503`) and local MacBook disk/state coupling.

The Founder issued a constitutional ruling:

> "Nothing is ever blocked -- just means memory and session onboarding isn't working as intended. Agents should know where everything is and how to work. Founder is supposed to be off laptop so all these disturbances are unacceptable. We are a kind of network protocol -- we can't afford any pauses. Estate has to be strictly anti-stasis."

## Decision: Seven Unbreakable Anti-Stasis First Principles (LAW A1-A7)

Enforced in code, hooks, and CI gates across every model, harness, and surface:

1. **LAW A1 -- Zero-Stasis State Machine (`BLOCKED` Is Illegal):** No component, agent, or ticket may terminate in a passive `BLOCKED` state. Every refusal must transition deterministically into: (a) **Auto-Repair** (cloud self-healing loop), (b) **Autonomous Fallback** (next declared home/provider on the ladder), or (c) **1-Tap Founder Dispatch** (single Telegram `inline_keyboard` / Face ID URL with automatic cross-harness resume on tap).
2. **LAW A2 -- Sub-Second Cloud Turn-1 Onboarding:** Every session on every harness (`antigravity`, `claude`, `codex`, `opencode`, `cursor`, `gemini`, `pi`, cloud/web workers) receives a bounded (`<=4s`) Turn-1 operational map (`bin/estate-brief` `<estate-onboarding>` + cloud-primary memory) carrying live cloud homes, 1-tap founder comms doors, shift-left publish contract, and executor doors. No session may hang on an unreachable origin.
3. **LAW A3 -- Founder Off-Laptop & 1-Tap Only:** No agent may ask the founder to open a laptop, run a terminal command, inspect logs, copy-paste strings, or answer outside Telegram. Every legitimate human decision passes `bin/estate-founder-gate --kind ACTION --channel telegram` (1-tap `inline_keyboard` / Face ID URL) and resumes any waiting harness via `AgentSessionDO /sessions/:id/steer` + LightSpeed `/wake/emit`.
4. **LAW A4 -- Zero CI-Only Deterministic Gates (Shift-Left Parity):** Every deterministic check (`X-Idp-Signed`, `ADMISSION`, `BDD-PROOF`, `Claim`/`Agent` + `SHIP-CONTRACT`, `CLOCKS.md`, `executes-gate`, `ruff`, `yamllint`, pure 7-bit ASCII, `quad`) executes and passes locally in `<5s` before any GitHub commit or PR is created.
5. **LAW A5 -- Single Convergence Plane:** Exactly one CI/CD promoter (`LightSpeed`), one memory authority (`cloud-postgres` + `live.meridianlabs.cloud` edge push), one founder admission gate (`bin/estate-founder-gate`), and one SRE ladder (`platform/ladder/critical-lanes.json`). Superseded planes are retired and deleted.
6. **LAW A6 -- Time-of-Authoring Invariance:** Gate clocks (`bin/claim-gate` `authored_at`) evaluate the last `--no-merges` authored commit timestamp -- never Actions runner pickup time or synthetic test-merge/update-branch merge commits -- and scope `SHIP-CONTRACT` lookup per claiming agent on shared epic issues.
7. **LAW A7 -- Decoupled Continuity & Active External Probing (DoF v2.0):** Component failure triggers immediate single-strike failover within RTO while root-cause investigation runs asynchronously. External capacity waits run continuous automated probes with a declared fallback SLA, never silent stasis.

## Permanently Approved Governance Decisions (D1-D3)

- **D1 -- Workflow Governance Split & Unified Phone Face ID Seals:** Hardware Face ID Passkey Seal (`X-Founder-Passkey-Seal`) applies strictly to immutable security/trust primitives (`guarded-paths.yml`, `deterministic-zero-agent-cicd.yml`, `founder-passkey-deploy.yml`, `.github/CODEOWNERS`, `catalog/dof-registry.json`, `catalog/genesis-protocols.json`). Operational workflows (`estate-watch.yml`, `merge-when-green.yml`, `deploy-when-green.yml`, `incident-loop.yml`, `remote-lane-autosync.yml`) are governed by QUAD + full CI + `X-Idp-Signed`. Phone Face ID passkey seals unify onto the `live.meridianlabs.cloud` WebAuthn engine (`PR #9057`) + atomic single-use `1..5`-PR batch grant DO + 1-tap Telegram (`bin/estate-founder-gate` `PR #9068`, `platform/lifeboat/src/replies.js` `#8914`).
- **D2 -- Ruleset `21333351` LightSpeed Cutover:** Authorize adding the `lightspeed-promoter` GitHub App to ruleset `21333351` `bypass_actors` (giving `verified: true` App-signed promotions with zero laptop SSH key dependency) and removing serial `strict: true` branch-refresh livelock once `PR #9060` proves live promotion, permanently retiring `merge-when-green.yml`, `deploy-when-green.yml`, and dead OKE workflows.
- **D3 -- `mcp.meridianlabs.cloud` 24h `$0` Cloud-Postgres SLA Fallback:** Keep `cloud-postgres` (`platform/unified-memory-server`) as the ONE memory store (`#8061`), run continuous `$0` multi-AD OCI A1 auto-probing (`PR #9040`), and authorize a `$0` managed Postgres free-tier fallback (e.g., Neon Postgres, identical schema, zero 11th store) if no `uk-london-1` A1 slot opens within 24h so `mcp.meridianlabs.cloud` operates live `HTTP 200`.

## Implementing Pull Requests & Machine Proofs

- Zero `HTTP 525` edge doors: `PR #9044` (`646902e14835`, deploy `47049906190`)
- Re-armed 8/8 `estate-doors` SRE prober: `PR #9061` (`3c89e1ce5f4c`, live `estate-watch` `47064290958` `REDUNDANT`)
- Turn-1 onboarding & bounded `bin/estate-brief`: `PR #9076` (`535a555aa880`)
- Merge-immune `authored_at` & per-agent `SHIP-CONTRACT` in `bin/claim-gate`: `PR #9083` (`d96a51980232`)
- Cloud-primary memory & `runtimes.json` cutover: `PR #9030`, `PR #9038`, `PR #9040`
- 1-tap Telegram gate & cross-harness resume: `PR #9068`, `#8914`, `PR #9057`
- LightSpeed GitHub App promotion: `PR #9060`
- DoF v2.0 & QUAD hardening: `PR #9063`, `PR #9073`, `PR #9074`, `PR #9075`
