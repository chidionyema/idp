# Bounded compaction recovery

Claim: chidionyema/idp#7259

## Failure and baseline

Pi's `generateSummaryWithUsage` serializes the old history into one user message. The
router refused reported recovery requests of 209,192 and 309,207 estimated input tokens
against its 200,000 ceiling. Increasing the compaction reserve starts recovery earlier;
it cannot recover a history that is already oversized. Router refusal remains mandatory.

## Contract

The shared reducer in `packages/estate-context` accepts text, an existing checkpoint,
an explicit request byte budget, and a completion callback. It has no model or harness
dependency. Every callback receives a complete serialized request within that budget.
It folds source text in order, including a single oversized message and Unicode text,
without dropping source characters. The checkpoint has a separate output bound.
Cancellation, empty output and transport failure stop reduction. An oversized model checkpoint
gets at most two bounded recompression calls with changed input; if it still exceeds the bound,
reduction stops. All calls, including repairs, share the 64-call and 180-second budgets.
No result is committed until all chunks succeed.
The final checkpoint must be smaller than the source it replaces; an expanded checkpoint is
refused so compaction cannot refill its own window.

Pi's existing lifecycle extension is the adapter: serialize the prepared history and split
turn prefix, retain `firstKeptEntryId`, preserve file-operation metadata, and call only the
existing Estate router provider's configured summary lane. `platform/llm/context-policy.json`
holds the lane and budgets for every adapter. Its initial lane matches the existing router
shadow compactor's selected lane; adapters contain no vendor-specific selection logic.
The router owns provider selection and
fallback. A failed hook cancels compaction rather than falling back to the original
oversized call. The existing transcript remains available. Successful chunks' usage is
accumulated into the compaction entry. Progress is visible during reduction.

The adapter sets a request budget of at most 100,000 UTF-8 bytes and at most half the
summary model's advertised context window. This is deliberately conservative: it leaves
space for provider framing and output and stays below the Estate's 4:1 input estimator.
The summary is capped at 16,000 UTF-8 bytes. Full source stays in the session transcript.

## Trade-off

Sequential folding adds several short router calls and repeated checkpoint input. It
recovers existing oversized sessions without raising the hard ceiling, dropping history,
changing the main model or editing installed third-party code. Summary quality remains
model-dependent; deterministic guards prove request bounds and source coverage, not
semantic equivalence. The thin Pi adapter is necessary because Pi owns its transcript;
the reducer is reusable by other runtime adapters.

## Proof

Offline regressions cover 209k/309k-scale histories, a giant single message, Unicode,
previous checkpoints, bounded output, cancellation, errors and source coverage. Adapter
tests exercise the registered hook and prove failure returns cancel. Installer tests prove
the shared reducer and adapter are installed and drift is detected. A real routed Pi
compaction must complete before this is described as operational. Greenlane remains the
only path to main.

## Validation captured on 2026-10-27

The 21 reducer/adapter regressions and four Python installer/wiring tests passed. A resumed,
abandoned worker session (`01a17b7d-cb35-711c-bd0f-6efb3b13e80c`) used the installed adapter
through `http://127.0.0.1:4000/v1`: 20,001 source bytes became an 8,809-byte checkpoint in one
21,227-byte request. The original main model remained unchanged. The session's compaction entry
contains accumulated usage and routing evidence; its pre-compaction transcript was backed up.
The reported 209k/309k cases are offline regression sizes, not claimed production recoveries.
This proves the adapter is used; repository landing, normal installation and Fleet visibility
remain deployment checks rather than conclusions from these tests.
