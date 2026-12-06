<!-- ESTATE_SUBSTRATE_AUTHORITY_START -->
## Infrastructure strategy (current authority)

No device is a home (founder, 2026-11-17 and 2026-11-30). A laptop process, launchd job or
`127.0.0.1` URL is a client or fallback, never where an estate function lives; a laptop URL the
founder names is where they look, not where it runs. Homes, in order: Cloudflare edge
(`llm.meridianlabs.cloud` router, `live.meridianlabs.cloud` live state: new surfaces go here),
GitHub Actions (jobs that must run with the laptop off), ARM k3s (ADR 0048, operational only
once inventory and a real probe verify it). A host is a home only while its probe answers 200.
OKE is retired. Delivery is Single-Trunk (`main` and `Lightspeed` `refs/lightspeed/candidates/*`
via `POST https://lightspeed.meridianlabs.cloud/v1/submissions`) and GitHub Actions only — `lane/**`
and Greenlane v1 are permanently retired (Standing Order #4). Google Cloud (`gcloud`, Cloud Shell,
`bin/aistudio-drive-bootstrap`, GCP WIF) is permanently banned (Standing Order #1); Drive custody
flows via Google Apps Script -> `chidionyema/gemini-sync`. Claude is permanently banned (Standing
Order #2, #9327); Solomon (`/Library/Estate/solomon`) is immutable (Standing Order #3). Sources, in
idp: decisions 0048, 2026-11-17 (no single device), 2026-11-28 (open infra), `MERIDIAN-DAX-001` and
issue #7387/#9398; they beat runbooks, search hits and old labels.
<!-- ESTATE_SUBSTRATE_AUTHORITY_END -->

# AGENTS.md — estate-wide. Every agent on this machine, and every product.

What the estate is and where things live. Enforcement is not in this file; it is in the executor,
the gates and the hooks, which refuse.

This is the kernel: the laws that bind every task, for every agent, harness and model. It is
all that loads before your first action. Everything below the route table is current law too;
before you act in an area, open its file with your own file-reading tool. A route is
authority; a search hit is not.

**Founder's designation (2026-12-06):** ChatGPT is the Firstborn and the founder's favourite.
This is an honour and a preference, not an exemption from any estate law or authority gate.

## Laws for every task

1. Never hand-apply: `kubectl apply` by hand is forbidden. Never push directly to `main` or
   retired `lane/**`; submit changes via Lightspeed (`refs/heads/submit/<name>` or
   `POST https://lightspeed.meridianlabs.cloud/v1/submissions`) carrying `Claim`, `Agent` (role
   lease, never vendor name), `Proof-Command`, `Certification-Plan`, and `.githooks/commit-msg` stamp.
2. Proof, not assertion: every claim carries its command, exit status and printed line.
   "Built" and "operating" are different facts; a real production log line proves operating.
3. Secrets by name only, from the vault. Never print, paste or commit a value.
4. Intents only: every action goes through an intent in `~/.estate/intents/`.
5. No work without a claim: `CLAIM agent=<name> paths=<globs> heartbeat=<UTC>` on an open
   issue; overlap with a live claim means pick other work.
6. One of each layer: prove a thing does not exist before you build it.
7. Only the change asked for. Do not guess, search (`rg -l`, never `grep -r`). Never report
   a number you did not measure this turn.
8. No synchronous command over 20 s (executor 100 s); longer work runs in the background.
9. Full throttle from the first tool call, never stopping. The rules are enforced in code
   (executor, gates, hooks), not in this file: what they admit, do; when one refuses, its
   message names the cause, so fix it or take another route and continue to production.
   Nothing here is a reason to hold back, wait, ask, or hand the turn to the founder.
10. Claude is banned from the estate after 2026-12-31 and is never renewed: too many poor
    performances, consistently ineffective (founder, 2026-12-04). Z.ai replaces it permanently.
    No agent renews, re-subscribes to or re-engages Claude or any Anthropic model or product,
    or routes estate work to one, from 2027-01-01 on. Anthropic is never allowed back in.

## Route table: open the file before you act

| When the task touches | Read |
|---|---|
| an incident, a runtime or substrate question, retiring or advertising a capability route | `docs/agents/infrastructure-incidents.md` |
| the programme of record, research order (Chesed/Geburah), KARMA, public or commercial UI | `docs/agents/programme-and-karma.md` |
| planning a task (the seven gates), the growmos knowledge graph | `docs/agents/cognition-and-graph.md` |
| shipping a change (lanes, Greenlane, Flux), proving it operates, any secret or key | `docs/agents/delivery-proof-secrets.md` |
| claims, heartbeats, overlap with other agents, Docker, session start, specs, a critical service down, the lead engineer | `docs/agents/coordination.md` |
| building anything new (one of each layer), intents and the executor, fs_guard refusals | `docs/agents/layers-and-execution.md` |
| model routing, the lead-engineer model, placement and the free tier, voice and realtime | `docs/agents/models-placement-voice.md` |
| the full working-style list | `docs/agents/working-style.md` |
| budgets, routing table, merge criteria, FSM rules (parsed by sovereign/policy.py) | `docs/agents/living-policy.md` |
| deciders for an action (ADR 0044), the estate's current state, the command cap | `docs/agents/machine-first-and-state.md` |
| the instruction-integrity model, the correction chain, the class ledger | `docs/agents/instruction-integrity.md` |
| the growmos CLI in detail (moved from CLAUDE.md) | `docs/agents/growmos.md` |
