# Upstream v2 delta — documented, **not** implemented here

> **Status: NOT IMPLEMENTED IN THIS REPOSITORY.**
>
> The same download folder that produced the imported archive also contained
> four loose files from a **newer generation** of this project. The newer
> generation's *documentation* is here, in condensed form, so the difference is
> on the record. Its **source code is not present** — it is not in the archive,
> and it has **not** been reconstructed, approximated or stubbed here.
>
> Everything this repository ships is the **v1 (111-test) generation** that was
> extracted from `tempo-rs.zip` and measured. See
> [`IMPORT-SOURCE.md`](IMPORT-SOURCE.md).

## 1. The four loose files, and what they are

| file | bytes | what it is |
|---|---|---|
| `FAILURE_MODES (1).md` | 18,853 | the newer generation's failure-mode matrix — claims `./run_tests.sh # fmt + clippy + 187 tests` |
| `main.rs` | 8,587 | the newer generation's **process entry point** (a `tempo-server` binary) |
| `smoke_e2e.sh` | 5,455 | the newer generation's live smoke script (6 checks, `tempo-server` build) |
| `gitignore` | 47 | the newer generation's ignore file (`/target`, `/data`, `/data*`, `*.quarantine-*`, `*.incident`) |

`FAILURE_MODES.md` (5,901 bytes, the one **inside** the archive) is the v1
matrix and says `cargo test --workspace (111 tests)`. The archive's own README
says "111/111 tests green". Both agree, and the measurement agrees: 111.

## 2. The delta, feature by feature

| area | v1 — what this repository ships | v2 — documented, source absent |
|---|---|---|
| crates | `tempo-core`, `tempo-adapters`, `tempo-estate` (bin `tempo-estate`) | `tempo-core` (with `estate` and `timeutil` modules) + a **`tempo-server`** crate (bin `tempo`) |
| ledger | `tempo_core::log::Ledger` — hash chain + signed checkpoints, `open`/`verify`/`final_checkpoint` | `HashLog` inside `tempo_core::estate::Estate`, with `verify_now()` and `verify_checkpoints()` |
| HTTP stack | `axum` 0.7 | `tiny_http` |
| health endpoint | `GET /health` | `GET /healthz` |
| ingest endpoint | `POST /ingest/:source` | `POST /ingest` (no source path segment) |
| ingest auth | Ed25519 over the **exact body bytes**, headers `x-tempo-principal` + `x-tempo-sig` | **HMAC-SHA256** over the canonical (sorted-key) JSON body, headers `X-Tempo-Device` + `X-Tempo-Sig`; replay → **409**, signature reuse → **401** |
| event model | `EventKind` enum (`heartbeat`, `presence`, `observation`, `anomaly`) + envelope `{nonce, ts, event{...}}` | `tempo.event.v1` schema: `channel`, `signal`, `value`, `unit`, `device_id`, `confidence`, `purpose` |
| configuration | static `config/tempo.json`, principals carry public keys | `config::load_or_create` — **first run writes a starter config with fresh random device secrets and exits**; `device_keys` map |
| time trust | trusted clock with a backstep guard (`max_backstep_ms`) | optional **chrony** probe (`chronyc tracking`, expects `Leap status : Normal`); any failure ⇒ `time_confidence: low` |
| maintenance | tick / network / loss-audit loop in the node process | a dedicated maintenance thread: state refresh every `interval_s` (5 s) and **chain re-verification every 12 ticks**, reporting `TEMPO: hash chain FAILED verification: …` |
| container health | HTTP endpoint on `/health` | a **`tempo healthcheck --port N`** subcommand for `HEALTHCHECK` |
| corrupt ledger | refuse to boot | refuse to boot **and quarantine** ("renamed, never deleted"), with stderr forensics pointing at `FAILURE_MODES.md` F-LOG-4 / runbook R1 |
| verify mode | `tempo-estate --verify-only` (this repository's addition, modelled on v2's `--verify-only`) | `tempo --verify-only`, printing separate `log:` and `checkpoints:` verdicts |
| test count | **111** (measured, asserted in CI) | **187** (claimed by its own document; not measurable here) |
| CLI | `--config <path>` | `--config <path>`, `--host`, `--port`, `healthcheck` subcommand |

## 3. What was adopted from v2, and what was deliberately not

**Adopted** (implementable on the proven v1 code, without inventing an
architecture that was never delivered):

- `--verify-only` — a read-only verification mode with an explicit verdict and
  a non-zero exit on refusal.
- **Quarantine on a corrupt ledger** — the ledger is renamed, never deleted, and
  the refusal is announced with its reason.
- **Incident evidence** — a sibling `.incident` file recording the refusal
  (ts, node id, reason, quarantine path). v2 keeps this in stderr text; a
  machine-readable file is strictly more useful to a runner and to an operator.
- The v2 `.gitignore` content (`/target`, `/data`, `/data*`, `*.quarantine-*`,
  `*.incident`) — adopted verbatim, plus `.DS_Store`.

**Not adopted**, because the implementation is absent and writing a
look-alike would be fabrication:

- the `tempo-server` crate and the `tiny_http` stack;
- `tempo_core::estate::Estate`, `tempo_core::timeutil::{Clock, SystemClock,
  SyncSource}` and the chrony probe;
- the `HashLog` ledger and the `tempo.event.v1` channel/signal event model;
- HMAC device ingest with 409/401 replay semantics;
- `config::load_or_create` first-run config generation with random device
  secrets;
- the `tempo healthcheck --port N` container subcommand;
- the maintenance thread's periodic chain re-verification;
- the 187-test suite.

## 4. What adopting v2 would take

1. **The source.** The `tempo-server` crate, the `estate`/`timeutil` modules
   of `tempo-core`, and the v2 `tempo-core` internals. Four loose files are
   not a source tree; the `main.rs` in the download folder *imports* those
   modules, it does not contain them.
2. **A migration of the ledger format**, because `HashLog` and the v1
   `Ledger` have different record shapes — the v1 chain cannot simply be
   opened by the v2 reader.
3. **A migration of the event model** (`EventKind` → `tempo.event.v1`
   channels/signals) and of the ingest auth scheme (Ed25519 → HMAC), which
   changes the device SDK contract and every enrolled device key.
4. **A re-baselined test count.** The 187 figure belongs to the absent source;
   until it is supplied, this repository asserts **111**, and CI fails if that
   number changes silently.

Until that source exists, this repository stays on the generation that is
measured, and says so.
