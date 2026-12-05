<!-- estate:routed-from AGENTS.md -- current law, not history. It is loaded on demand through the AGENTS.md route table instead of at Turn 1 (idp#8636). Moved verbatim. -->

## 1. The path to live: what every agent does, in order

Founder 2026-12-05: everything an agent needs to deliver is here. Landed is not live; an agent
owns its change until production proves it.

1. Claim: on an open issue post `CLAIM agent=<vendor-neutral name> paths=<files> heartbeat=<UTC>`
   and a `SHIP-CONTRACT` with `accept: GET https://<live host>/<path> expect 200 [contains "x"]
   within 60m`, `optimus: <metric> baseline=N target=M`, `failure-classes: <class>` and
   `debug-pack: DBG-NNN`. The accept must probe what you changed; re-stamp the claim when the
   heartbeat passes 15 minutes. Taking over: `HANDOVER from=<old> to=<you> head=<40-hex sha>`.
2. Commit with `git config core.hooksPath .githooks`: at most 5 files and one subsystem per
   commit, ASCII only, trailers `Proof-Command:` (run by `bin/proof-run`, which must count real
   tests), `Claim: chidionyema/idp#N`, `Agent: <name>`. New entries in catalog/issue-classes.json,
   catalog/optimus-metrics.json and docs/debugging-packs.json go at `bin/catalog-merge` order; a
   new workflow needs a catalog/failure-surfaces.json entry and `bin/capability-index emit --write`.
   Changed Python needs ruff 0.15.18 (pinned in greenlane/ferrari.py); without it the hooks refuse.
3. Before pushing run `bin/claim-gate <base> HEAD` and `bin/lane-preflight HEAD`, then push to the
   door: `git push origin HEAD:refs/heads/submit/<name>`. submit-gate runs breaker, identity,
   parity, fast-gate and a rehearsal, then promotes to `lane/<name>` and opens the draft PR.
4. Face ID seal: a change to a control primitive (`.github/workflows/**`, solomon.mjs,
   freeze-check.mjs) fails `deterministic-gate / control-primitive-freeze` until the founder
   approves that exact head. The freeze job itself sends him one Face ID button on Telegram
   (its log says `asked freeze ...`); his tap re-runs the freeze through `founder-sealed.yml`.
   Push the final head first: any later push needs a new tap. Never ask him in chat, never send
   him a link or a PR, never write a seal line yourself; `founder-faceid.yml` (`seal`, `prs`)
   resends a button that expired.
5. Telegram is the founder's only channel and only machinery writes to it (the freeze,
   founder-faceid, the release and lifeboat workflows). An agent that needs him dispatches the
   workflow that asks; it never relays, pastes or waits for an answer in chat.
6. Landing: merge-when-green lands a green, sealed PR; nobody merges by hand. Its tick follows
   deploy-when-green, whose cron fires irregularly, so once every check is green run
   `gh workflow run merge-when-green.yml --ref main`.
7. Live: the component's release workflow deploys from main. Read its proof step, then the
   SHIP-CONTRACT accept and the optimus metric against production. A red release, a degraded
   health check or a red check on main from your change is your defect, fixed in the next lane.
8. Web agents (chat products, browser IDEs) bind through `https://live.meridianlabs.cloud/v1/mcp`:
   MCP authorization (OAuth 2.1 + PKCE), the founder approves on his Face ID page, the token is
   a Solomon-scoped grant revocable at `POST /v1/mcp/grants/revoke`. No pasted secrets.

## 2. Never hand-apply. Merge, and let Flux converge.

`kubectl apply` by hand is forbidden. PR merges to `main` → `build-multiarch.yml` builds amd64 +
arm64, Trivy, cosign → tag `ghcr.io/chidionyema/<name>:main-<run>-<sha>` → Flux image-reflector
polls → `image-automation` writes `flux/image-updates` → `deploy-when-green` merges on green.
`bin/build-image` enforces R24. Do not bypass it.

**An agent never raises a pull request and never pushes main** (founder 2026-09-29: "a PR that
can fail should never be allowed to be raised", "main must never go red, never").

**Greenlane is retired. Nobody uses it** (founder 2026-12-04: "we don't need to use greenlane
anymore", "we have lightspeed", "need to stop anyone using greenlane"; idp#8986, #9012). Its
workflows are disabled (`greenlane.yml`, `greenlane-efficiency-preflight.yml`,
`greenlane-common-failure-reaction.yml`, and its submit queue `submitqueue-acceptance.yml`,
`submitqueue-speculative-advisory.yml`: all `disabled_manually`). Do not push for it, wait on it,
cite its status, read `docs/runbooks/greenlane.md` as current, or tell anyone it will land work.
LightSpeed (`platform/lightspeed-promoter/`, https://lightspeed.meridianlabs.cloud) is the one
convergence plane (decision 2026-12-03 anti-stasis, LAW A5).

The one path to main:

1. push `submit/<name>` with `Claim:` and `Agent:` lines (the pre-push hook runs the claim guard,
   Layer 0 and the lane preflight, then offloads the toolchain gate to the cloud);
2. `submit-gate.yml` runs the pinned `fast-gate.yml` on that exact SHA; green -> the estate App
   pushes it to `lane/<name>` and opens the pull request; red -> the failing run is posted on the
   claim issue;
3. the pull request's required checks run; the merge plane (`merge-when-green.yml`) lands it on main once every required
   check is green (`bin/idp-pr-landable`). No agent opens, approves or merges a pull request;
4. the release workflow for the changed path deploys from main and its health route reports the
   landed commit. A real production log line is the only "done."
5. LightSpeed owns the change from main to production: the promoter Worker
   (`platform/lightspeed-promoter/`, https://lightspeed.meridianlabs.cloud) admits a verified
   candidate (`POST /admit`), promotes it (`POST /promote`) and reports its mode and commit on
   `GET /health`. Nothing else promotes; no Greenlane run, queue ref or receipt is evidence.

An agent that needs a tool (read a repository or file, comment, open an issue) calls the fleet tool
gateway, never a provider API with its own key: `docs/agents/tool-gateway.md`.

A hand-raised pull request is closed and resubmitted; a push to main is refused by the ruleset.
If the local `gh` CLI (HTTPS) stalls or the pre-push gate hangs, that is a flaky network path to
report and a missing door to add -- not a reason to drag the founder through manual re-runs.

**Pushing without the git hook (any agent, any model).** A push made through the GitHub API (blobs,
trees, commits, refs) runs no `.githooks/pre-push`, so none of the pre-CI rules would run on it
(2026-11-28: 29 of 32 verdicts of the retired Greenlane were red, most on rules the pusher could
have run in seconds). Use `bin/lane-push-api --lane lane/<name> --claim <owner/repo#N> --agent <name>
--message-file MSG PATH...` instead of calling those endpoints by hand: it runs the pinned
`ruff format`, `bin/language-gate` and the merge trial first, stamps your claim heartbeat just
before it authors the commit, and pushes without force. A refusal names the file and the exact
`Language-Exception: <path> -- <reason>` line to add; `BLIND` means a rule could not be judged and
nothing was written. `git push` of a lane runs the same rules through `bin/lane-preflight`, before
the disk floor.

### 2a. Yield before ceremony

Founder, 2026-11-10: once work is pushed, anything that can be operationalised immediately without
waiting for main MUST be. Convergence is not a waiting room. A local runtime,
preview, diagnostics path, registry refresh, or cloud-side capability that can safely run from the
exact pushed SHA is activated in the same turn, with its receipt, rollback and owner recorded.

This does not authorise direct pushes to `main`, skipping a gate, or deploying an unverified or
unpushed tree. Where production promotion depends on `main`, ship the safe operational path now
and let the merge plane perform the protected promotion. "Pushed" is the condition for immediate
operationalisation; "merged" is not.

---

## 3. Proof, not assertion

Never declare something WORKING from a synthetic probe, a green CI gate, or an HTTP 200. Prove it
with a real production log line. **"Built" and "operating" are different facts** — say which one
you mean. A gate that cannot fail is not a gate; a test that executes nothing is not a test.

This is two rules kept as one because they are one: **narrating instead of proving** and **asserting
instead of proving** are the same defect, an agent producing words where a measurement belongs.

**Operational** means *used*: the thing is doing its job in production, for its real caller, and
the founder can watch it doing that job live on /fleet (the primary work surface; a new page when it
needs one). A safeguard is operational only when /fleet shows it deciding (pass / refuse) on real
agent actions as they happen. A router lane is operational when /fleet shows real calls through it.

**Done = operational.** Merged, deployed, green CI, a healthy pod, an HTTP 200, a passing test: none
of these is done. Each is a step on the way, never the finish.

**Report only two things: done, or seriously blocked.** A merged PR, an opened PR, a pushed commit,
a green check is not news; do not announce it. A claim of "blocked" carries its evidence: the intent
that was run (`estate-execute <intent>` or `estate_invoke`), its exit status, and the line it
printed. A blocker without an intent run behind it is a guess, and is not reported.

---

## 4. Secrets — by name only, from the vault

Keys arrive through `estate-secrets` (SOPS + age) or the Bitwarden human-vault bridge:

```bash
gh workflow run vault-seed.yml -f entry=laptop
git -C ~/Documents/code/estate-secrets pull
source ~/Documents/code/estate-secrets/scripts/secret-load
```

Never paste a key into a file, an env var in code, a commit, a message, a journal entry, or a graph
node. Reference it by env var name. Never print a secret value. Never ask the founder to carry one
between surfaces.

---

