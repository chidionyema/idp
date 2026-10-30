# Runbook: the method selector

**What this is.** `packages/method_selector` recommends a bounded problem-solving method for an
evidence-backed problem. It is a pure library: it reads typed data, it writes nothing, it opens
no socket, it holds no credential, and it executes no method. The estate's decision layer calls
it; the estate's executor runs what it approves; the estate's verifier judges the result.

**Status.** SF-1, SF-2 and SF-3 are landed.

* **SF-1** -- the library: it exists, it is tested, it is deterministic, and it executes
  nothing.
* **SF-2** -- the shadow channel: `bin/estate-diagnose` now calls the selector, records what
  it recommended next to what it actually did, and carries on. The recommendation is never
  acted on, and the shadow channel cannot change a diagnosis's output or its exit status.
* **SF-3** -- the benchmark: a held-out fixture corpus with hand-authored ground truth, four
  independent baseline policies and an evaluator. The adaptive arm beats the always-Bayesian
  baseline on the held-out split (76 resolutions against 6) and **ties** the
  "highest-priority eligible method" baseline, which is the honest finding: the selector's
  ranking adds nothing over catalogue priority, because `evidence_fit` is constant.

SF-4 (a gated canary) and SF-5 (operational proof on /fleet) have not started.

## Call it

From the repository root:

```bash
bin/method-select request.json          # a selection on stdout
cat request.json | bin/method-select    # the same, from stdin
```

Exit status: `0` when a selection was produced (`ALLOW`, `REQUIRE_AUTHORIZATION`, `REASSESS`,
`ABSTAIN`), `2` when the request was refused, `1` when the request could not be read.

From Python (the way the decision layer will call it):

```python
from method_selector import select, select_safe

selection = select(payload)      # raises ContractError on a malformed request
selection = select_safe(payload)  # never raises: a malformed request becomes a REFUSE
```

## The request

```json
{
  "schema_version": "method_selector.request.v1",
  "problem_id": "prob-001",
  "kind": "regression",
  "source_revision": "0123456789abcdef0123456789abcdef01234567",
  "evidence_refs": [
    {"source_id": "src-1", "source_type": "git", "kind": "repo_history",
     "revision": "0123456789abcdef0123456789abcdef01234567",
     "observed_at": "2026-10-28T09:00:00Z", "freshness": "fresh", "verified": true}
  ],
  "risk_tier": "low",
  "budget": {"max_attempts": 12, "max_cost_usd": 1.0, "max_wall_seconds": 900, "exhausted": false},
  "uncertainty": 0.4,
  "authority": "maintainer",
  "deadline": "2026-10-29T00:00:00Z",
  "idempotency_key": "idem-001",
  "provenance": {"source": "issue-7342"},
  "contradictions": [],
  "unavailable_dependencies": [],
  "authorized_actions": []
}
```

`kind` is one of `regression, incident, formal, performance, architecture, optimisation,
uncertain, strategy, novel, adaptive`. `risk_tier` is `low, medium, high, critical`. `authority`
is `developer, maintainer, operator, sre, founder`. `freshness` is `fresh, stale, unknown`.

The evidence shape is deliberately the context substrate's source shape (source type, immutable
revision or observation time, freshness, verification), so `estate_context_resolve_v1` can feed
this library later without a second evidence vocabulary.

**What is refused, never guessed:** an unknown `schema_version`, an unknown `kind`, `risk_tier`
or `authority`, an out-of-range `uncertainty`, a non-integer or negative budget, a malformed
evidence ref, a missing required field.

## The selection

```json
{
  "schema_version": "method_selector.selection.v1",
  "method_id": "git_bisect",
  "method_version": "1.0.0",
  "rank": 1,
  "reason_codes": ["KIND_MATCH", "PREREQUISITES_SATISFIED",
                   "RANKED_BY_DOCUMENTED_HEURISTIC", "RECOMMENDATION_ONLY"],
  "prerequisites_checked": {"repository_history": "SATISFIED", "reproducible_check": "SATISFIED"},
  "expected_evidence": ["first_bad_commit", "bisect_log", "reproduction_check"],
  "estimated_cost": 0.02,
  "risk": "low",
  "decider": "method_selector.deterministic.v1",
  "policy_decision": "ALLOW",
  "trace_id": "ms-3f9c1b2d4e5a6f70",
  "fingerprint": "sha256:...",
  "fingerprint_version": "fp.v1",
  "authority": "maintainer",
  "abstained": false,
  "alternatives": [{"method_id": "delta_debugging", "eligible": false, "reason": "MISSING_PREREQUISITE"}]
}
```

### What each decision means

| Decision | Meaning | What happens next |
|---|---|---|
| `ALLOW` | a method is recommended and needs no extra authorisation | the decision layer may schedule it through the governed executor |
| `REQUIRE_AUTHORIZATION` | the method is experimental and the caller named it in `authorized_actions` | a human still has to authorise it; the library never does |
| `REASSESS` | the evidence contradicts the current approach | reassess first; the recommendation names what to try next |
| `ABSTAIN` | the estate does not know enough to choose | read `probe_request`: a bounded, governed request for evidence |
| `REFUSE` | nothing may be scheduled | exhausted budget, an unknown authority, or no eligible method at all |

### Reason codes you will see

`KIND_MATCH`, `PREREQUISITES_SATISFIED`, `RANKED_BY_DOCUMENTED_HEURISTIC`,
`RECOMMENDATION_ONLY`, `AUTHORIZATION_REQUIRED`, `CONTRADICTORY_OBSERVATIONS`,
`BUDGET_EXHAUSTED`, `NO_METHOD_SCHEDULED`, `NO_EVIDENCE`, `STALE_EVIDENCE`,
`MISSING_PREREQUISITE`, `ANTI_PATTERN`, `DEPENDENCY_UNAVAILABLE:<name>`, `RISK_ABOVE_TIER`,
`ATTEMPT_LIMIT`, `COST_LIMIT`, `NO_ELIGIBLE_METHOD`, `PROBE_REQUESTED`,
`CONTRACT_REJECTED`, `UNKNOWN_SCHEMA_VERSION`.

## The shadow channel (SF-2)

`bin/estate-diagnose` calls the selector after it has computed and written back the
posterior. The diagnosis is already decided when the recommendation arrives.

```bash
bin/estate-diagnose --json case.json        # as before
bin/estate-diagnose --json --shadow case.json  # the same, plus the advisory on stderr
```

* `--shadow` prints the advisory JSON on **stderr**, so the machine-readable stdout of the
  diagnosis is unchanged.
* The advisory is written to an append-only JSONL ledger outside the repository:
  `~/.estate/method-selector/shadow.jsonl`, or `ESTATE_METHOD_SHADOW_LEDGER` to point
  elsewhere.
* `ESTATE_METHOD_SHADOW=off` switches the channel off with no deploy.
* Every entry carries `recommendation_only: true` and `acted_on: false`, and pairs the
  recommended method with the method that was really used (`bayesian_inference`), the winning
  hypothesis and its posterior.
* A shadow failure -- a missing package, an unwritable ledger, a malformed record -- cannot
  change the diagnosis's stdout, its stderr, its posteriors or its exit status.

Read the ledger, never act on it:

```bash
tail -n 5 ~/.estate/method-selector/shadow.jsonl | python3 -m json.tool --json-lines
```

The decision record: [2026-10-30-the-method-selector-shadow-channel-is-read-only.md](../decisions/2026-10-30-the-method-selector-shadow-channel-is-read-only.md).

## The benchmark (SF-3)

`eval/method-selector/` holds a held-out corpus of 204 decision-layer problems (34 classes,
six deterministic variants each, split 102/102 by a rule that lives in the generator), four
baseline policies that never import the selector's ranking code, and an evaluator that scores
the resolution rate, the constraint violations and the cost of each arm.

```bash
python3 eval/method-selector/build_corpus.py --check          # the corpus is reproducible
python3 eval/method-selector/audit.py --split held_out         # ground truth vs every arm
python3 eval/method-selector/evaluator.py --split held_out --markdown
```

Held-out result: adaptive 76/102 resolved, always-Bayesian 6/102, unchecked kind reflex
42/102, constraint-aware reflex 73/102, highest-priority-eligible 76/102 -- a tie with the
adaptive arm on every task. Full numbers, the baselines' definitions and the root cause of
the tie: `eval/method-selector/report.md` and `eval/method-selector/README.md`.

**The shadow channel is the honest way to close the gap.** The benchmark says the selector
chooses the right *kind* of method far more often than habit does, and that its ranking does
not yet discriminate. The shadow ledger is how that gets measured on live problems instead
of asserted.

## Operational notes

- **Determinism.** The same request bytes produce the same fingerprint, method, ranking and
  trace id. `deadline` and `idempotency_key` are deliberately excluded from the fingerprint: a
  replay must select the same method, or the spec's idempotency clause is a lie.
- **A recommendation is not an authorization.** Every selection carries `RECOMMENDATION_ONLY`.
  The executor still decides, and the verifier still judges. No agent self-certifies its own
  outcome: an outcome with no independent verifier stays `UNVERIFIED`.
- **Cost is a plan, not a bill.** `estimated_cost` is the catalogue's per-attempt figure.
  `actual_cost` belongs to the outcome contract, filled in by whoever ran the method.
- **Nothing here is proven.** Every catalogue entry is `evaluation_status = UNVERIFIED` until
  an outcome corpus with real runs exists. SF-3 measured *the choice of method* against
  baselines on held-out fixtures; it did not prove that any method is good at its job, and it
  did not prove the ranking works -- it proved the opposite, and says so.
- **Missing evidence is a fact.** The selector abstains and asks for a bounded probe; it never
  invents a prerequisite, and it never pretends a stale observation is a fresh one.

## Run the tests

```bash
python3 -m pytest -q packages/method_selector/tests
python3 -m pytest -q tests/test_method_selector_shadow.py tests/test_method_selector_eval.py \
  tests/test_method_selector_shadow_feature.py
```

The first suite binds `features/assurance/method-selector.feature` (the founder's BDD acceptance
clause) to the real library and adds the negative tests: every "I do not know" path is pinned as
a refusal, an abstention or an error. The second binds
`features/assurance/method-selector-shadow.feature` to the shadow channel and the held-out
benchmark: the shadow's five hard rules (never raises, never changes the diagnosis, never
invents evidence, never authorises, append-only), and the benchmark's verdict -- including the
tie with the priority baseline, which is asserted so it cannot quietly become a win.

## What is deliberately not here

- No service, no deployment, no scheduler, no store, no event, no credential.
- No execution: the executor already exists and keeps that job.
- No retrieval: the context broker already exists (#7344) and keeps that job.
- No act on a recommendation: the shadow channel records, and the canary (SF-4) has not
  started.
