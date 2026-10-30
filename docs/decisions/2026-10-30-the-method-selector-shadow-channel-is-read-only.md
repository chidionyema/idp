# The method selector's shadow channel is read-only, append-only, and outside the repository

**Date:** 2026-10-30
**Status:** accepted (SF-2 landed; SF-3 measured; SF-4 canary not started)
**Claim:** [idp#7342](https://github.com/chidionyema/idp/issues/7342) (lane `lane/method-selector-sf23`)
**Spec:** the founder's operational contract, `~/Downloads/OPERATIONAL_SPEC.md` v0.1 (the estate adaptive problem-solving repertoire)
**Related:** [2026-10-28-the-method-selector-is-a-library-beside-the-decision-layer.md](2026-10-28-the-method-selector-is-a-library-beside-the-decision-layer.md) · [idp#7344](https://github.com/chidionyema/idp/issues/7344)
**Evidence:** `platform/estate/method_selector/method_shadow.py` · `tests/test_method_selector_shadow.py` · `tests/test_method_selector_eval.py` · `eval/method-selector/report.md` · `features/assurance/method-selector-shadow.feature` (SF-2/SF-3) · `features/assurance/method-selector.feature` (SF-1)

## Context

SF-1 landed the selector as a pure library with no callers: it recommends a bounded
problem-solving method, it is deterministic, and it is forbidden from executing, authorising
or storing anything. The specification's own next slice is SF-2 -- wire it into the estate's
decision layer **in shadow mode** -- and the slice after that (SF-3) is the held-out
benchmark that decides whether the selector is worth anything at all.

The estate already has a live decision path for exactly this kind of problem:
`bin/estate-diagnose` takes a set of hypotheses with priors and likelihoods, runs a Bayesian
update, and names the winning hypothesis. It is the lowest-blast-radius seam in the estate
that (a) receives typed evidence, (b) has a real alternative method to compare against, and
(c) is called on real problems. It is also the seam the founder's baseline refers to:
"always-Bayesian".

So SF-2 has to answer one question: **how does a recommendation enter a live path without
ever being able to change what that path does?**

## Options considered

1. **Call the selector inside the diagnosis and use its answer.** Rejected: this is SF-4's
   canary, and it requires evidence that the recommendation is right. Wiring it in as an
   authority before the benchmark has run is how a research component becomes an outage.
2. **A new service, deployment or event consumer.** Rejected for the same reason as SF-1: it
   would be a second orchestrator and a second telemetry path. The contract forbids both, and
   the estate already has an event spine and a Fleet surface.
3. **A shadow channel inside the existing decision path (chosen).** The decision path calls
   the selector, records what it said next to what it actually did, and carries on. The
   record is append-only, lives outside the repository, and can be switched off without a
   deploy.

## Decision

`bin/estate-diagnose` gains a shadow channel. It is **read-only** and **advisory**.

- **The selector is called after the posterior is computed and written back**, so the
  diagnosis is already decided when the recommendation arrives. The recommendation cannot
  influence the posterior, the winner, the grades or the exit status.
- **Every shadow record carries `recommendation_only: true` and `acted_on: false`**, and the
  selector's own `RECOMMENDATION_ONLY` reason code travels with it. Nothing in the estate
  reads the ledger as an instruction.
- **Failures are non-fatal by construction.** The shadow call is wrapped so that a missing
  package, a malformed record, an unwritable ledger or a contract error cannot change the
  diagnosis's stdout, its stderr, its posteriors or its exit status. A recommendation
  channel that can break diagnosis is not a shadow channel.
- **The ledger is append-only JSONL outside the repository**, by default
  `~/.estate/method-selector/shadow.jsonl`, overridable with `ESTATE_METHOD_SHADOW_LEDGER`.
  Runtime state does not live in the repository, and the ledger is never rewritten, only
  appended to, so the record of what was recommended cannot be edited after the fact.
- **`ESTATE_METHOD_SHADOW=off` is a kill switch** that requires no deploy and no rollback.
- **No evidence is invented.** The adapter maps the diagnosis record's own fields onto
  evidence kinds through a fixed whitelist (`FIELD_TO_EVIDENCE`). A field that is not present
  produces no evidence ref; the selector's own missing-prerequisite rules then do the
  refusing, which is where that judgement belongs.
- **The actual decision is recorded next to the recommendation.** Each entry pairs the
  selector's method with the Bayesian method that was really used, the winning hypothesis and
  its posterior, so SF-4 can compare two recommendations on the same problem instead of
  comparing two runs on different problems.

The adapter lives at `platform/estate/method_selector/method_shadow.py`, outside
`packages/method_selector`. The pure package keeps its purity: it still reads typed data,
writes nothing, opens no socket, holds no credential and executes no method.

## Consequences

- **Accepted**: the estate can now watch the selector disagree with itself on live problems,
  with no way for that disagreement to affect anything.
- **Accepted**: SF-4 is no longer a leap of faith. It becomes a decision about a measured
  record of paired recommendations, and it can be refused on the evidence.
- **Accepted**: the shadow ledger is the artifact that later becomes the outcome corpus --
  real problems, a real recommendation and a real decision -- which the SF-1 catalogue's
  `UNVERIFIED` status is waiting for.
- **Not accepted**: claiming the selector is better than the Bayesian-first baseline, on the
  strength of SF-2. SF-2 measures nothing about quality; it measures that the channel works.
- **Watch**: the ledger is a local file. It is one estate node's view. Until the fleet ships
  a way to read it, the comparison is a laptop-local one, and the SF-4 canary should not be
  sized as if it were estate-wide.

### What SF-3 measured, and what it means for SF-4

The held-out benchmark (`eval/method-selector/report.md`, 102 tasks, 34 classes) says:

* the adaptive arm resolves 76 of 102 held-out problems against the always-Bayesian arm's
  6, with zero constraint violations and zero budget breaches on both sides -- the
  founder's acceptance criterion is met;
* it beats the unchecked kind reflex (0.412) and the constraint-aware reflex (0.716);
* **it ties the priority baseline (0.745 against 0.745), and the two arms name the same
  method on every one of the 102 tasks.** The ranking function adds no decision value over
  "take the highest-priority eligible method", because `evidence_fit` is `1.0` for every
  eligible method and 55% of the score is therefore a constant.

So the demonstrated value of the selector today is **prerequisite awareness, constraint
awareness and abstention** -- not ranking. SF-4 must be sized against that, and the
catalogue's `evidence_fit` is where the next piece of real work is.

## The one-line version

The selector recommends into a ledger nobody is allowed to act on, so the estate can measure
the recommendation against the decision it actually made.
