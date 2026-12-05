# Import source and provenance — Tempo Node

This document records where the code in this repository came from, exactly what
was changed on the way in, and what was measured (not asserted).

## 1. The artifact that was imported

| field | value |
|---|---|
| archive | `/Users/roseonyema/Downloads/tempo-rs.zip` |
| size | 82,929 bytes |
| mtime | 2026-11-09 14:14 |
| sha256 | **not computable by the agent** — see below |
| extracted to | `/Users/roseonyema/lane-work/tempo-rs/tempo-rs` |
| imported into | this repository (`chidionyema/tempo-node`) |

The archive's SHA-256 could not be computed from the agent's runtime. The
executor daemon runs outside the macOS privacy grant for `~/Downloads`, so
`shasum -a 256` fails with:

```
shasum: /Users/roseonyema/Downloads/tempo-rs.zip: Operation not permitted
```

`stat` on the path succeeds (size and mtime above are real), and the archive
was extracted with the session's own file tools, which do hold the grant. No
hash of the archive is claimed here, because none was computed.

### The provenance anchor that *is* computable

The extracted upstream tree is 32 files. Its per-file SHA-256 manifest is
committed at [`docs/upstream-tree.sha256`](upstream-tree.sha256), and the
SHA-256 of that manifest is:

```
8ac55cac35989d5a0e6d9b7f6abc4f9d29edf852abebe5b7bdd1a4ac28270ca9  upstream-tree.sha256
```

That manifest is the anchor: any future import of the same archive must
reproduce it file for file before a single line of this repository's
additions is trusted.

## 2. What was measured

```
$ export PATH=/Users/roseonyema/.cargo/bin:$PATH
$ cargo test --workspace
test result: ok. 19 passed; 0 failed;   (tempo-adapters)
test result: ok. 71 passed; 0 failed;   (tempo-core)
test result: ok. 21 passed; 0 failed;   (tempo-estate integration)
TOTAL_PASSED=111
TEST_EXIT=0
```

Measured in the extracted upstream tree *and* in this repository, after the
import additions. The CI workflow asserts the count is still 111, so a silent
loss of tests fails the build instead of passing quietly.

The live smoke test (`tools/smoke_e2e.sh`) runs the real `tempo-estate`
binary against a real HTTP socket with real Ed25519 signatures and a real
ledger file on disk: **51 checks, 51 passed, exit 0**.

## 3. Exactly what this import changed

Everything else in the tree is byte-identical to the upstream archive. The
complete delta:

| path | change | why |
|---|---|---|
| `.gitignore` | replaced | upstream shipped 8 bytes; this one ignores `/target`, `/data`, `/data*`, `*.quarantine-*`, `*.incident`, `.DS_Store` so ledgers, quarantines and incident evidence never enter git |
| `crates/tempo-core/src/bin/tempo-sign.rs` | **added** | a real Ed25519 signing helper (`--seed-hex`, `--pubkey`, `--body-file`, `--message`) so bodies can be signed and transmitted as the same bytes without shell cryptography |
| `crates/tempo-core/src/bin/tempo-keygen.rs` | **added** | generates real Ed25519 node/principal identities (`--count`, `--seed-hex`) from `/dev/urandom`, printing `{"seed_hex","pubkey_hex"}` per key. No new crates |
| `crates/tempo-estate/src/main.rs` | **modified** | adds `--verify-only` (read-only ledger verification) and corrupt-ledger quarantine with an incident file; the upstream boot path, HTTP server, background loops, graceful shutdown and final signed checkpoint are unchanged |
| `.github/workflows/ci.yml` | **added** | build, test, test-count assertion, clippy, live smoke E2E |
| `tools/smoke_body.py` | **added** | builds compact JSON envelopes (no trailing newline) for the smoke test and for real device clients |
| `tools/smoke_get.py` | **added** | reads a dotted path out of a JSON response file |
| `tools/smoke_e2e.sh` | **added** | the 51-check live E2E |
| `tools/run_tests.sh` | **added** | one command: fmt (reported) → clippy → tests → smoke → provisioning E2E; mode `100755` (fixed in PR #4 — the import commit recorded it as `100644`, so `./tools/run_tests.sh` refused to start; the file content was never changed, so the hash below still holds) |
| `tools/provision.py` | **added** | writes a real deployment identity: `keys/node.seed` + `keys/<principal>.seed` (mode `0600`), a `tempo.json` holding **public material only** (`node_seed_file` + public keys, mode `0644`), a `provision.json` record, and the materialised `.run/tempo.run.json` (mode `0600`, inline seed) the engine actually boots from. Refuses to overwrite without `--force`, and refuses the shipped dev seed |
| `tools/run-node.sh` | **added** | `provision \| start \| health \| status \| verify \| stop`: boots the node detached from the materialised run config, waits (bounded, 30 s) for `/health`, records the **node's own** pid, and on `stop` sends SIGTERM, waits for exit and polls the log for `clean shutdown` so the final signed checkpoint is proved written |
| `tools/provision_e2e.sh` | **added** | the 38-check provisioning E2E (fresh non-dev seed, no seed in the committed config, real boot, real signed ingest, read-only verify leaving the ledger bytes unchanged, graceful shutdown with checkpoint, restart continuity) |
| `docs/*` | **added** | this provenance note, the upstream-v2 delta note, the platform integration note, the upstream tree manifest |
| `SECURITY.md` | **added** | the security policy (private reporting, the enforced rules, dev keys to be replaced before deployment). It was written into the repository's bootstrap commit, and the squash merge of the import PR carried that deletion into `main`; PR #7 restored it byte-identically (`984e4e95…`) — see the note in section 5 |

Hashes of every added or changed file (SHA-256):

```
5659bdd1d6837ca7348b69bebc00e5e3d8fa66722e5ab4b0ac9c6a89022a07c0  .gitignore
c1ff77082212a28e26e05b0ae34131df677e1a9dd655057ac914610c2492eb2c  tools/provision.py
e02a2dcc6ac784355a3dc7ab8fa19a1862b9c23511e823944a82f47880d3aa73  tools/provision_e2e.sh
1dde22e662f12004568bdc6153dc602bc169de7a0f4a6ba7d1f173841d1e6b40  tools/run-node.sh
da1b6fc212e107a4537111f315c15fc42d233887d18bcca76b805cfdcbbe2275  crates/tempo-core/src/bin/tempo-keygen.rs
a23400521f4e734a4b2fd93f35e6260be338035f195e6764222db3fdb8988a4e  crates/tempo-core/src/bin/tempo-sign.rs
32a4438d7acf106e9b6c4c1ea0c9c733071046c11f1312bfe29629d957dd5e07  crates/tempo-estate/src/main.rs
ecf607db9a46e0064f289a2ca1576b6fb4c273364adc81175ce610df27016834  tools/smoke_body.py
59102d205160bd5c8c53afa59e0fa1a8247508fe820b7bef68e4258fe5364fa6  tools/smoke_get.py
639d3a820ea855d283061aee590c370ee67cd9f76d0c86ada8dcfe239bec1f62  tools/smoke_e2e.sh
2518b0fc2b0c831c27dfef26792204677de5ffa24d1255cde10ed02464b7b0fc  tools/run_tests.sh
815a45c5dc5b6b8e1c177fcb65a36733500f4bd3c1b98779876696e0ba6d480b  .github/workflows/ci.yml
984e4e95ab6ead851d213a641e73b36c271ffcc6203fcd26c80cfe0aa2f28d38  SECURITY.md
```

### The four additions, in detail

**`--verify-only`** (`crates/tempo-estate/src/main.rs`)

```
tempo-estate --config config/tempo.json --verify-only
```

Exit 0 and `[tempo] verify: log OK (chain and signed checkpoints verified), ...`
when the chain and the signed checkpoints verify; exit 1 and
`[tempo] verify: REFUSED — <reason>` when they do not.

It is read-only **by construction**: the ledger file is read into memory and
the verification runs against that copy through an in-memory store, so the
file on disk is never created, truncated, renamed or written. (The upstream
`FileStore::open` would *create* a missing ledger file, which is why
verification does not use it.)

**Quarantine and incident evidence**

When the node refuses to boot because the ledger failed verification, the
upstream behaviour — refuse and exit — is preserved. The ledger file is
renamed to `<log_path>.quarantine-<epoch_ms>` and a sibling
`<log_path>.incident` file is written:

```json
{"ts_ms":1730000000000,"node_id":"estate-node-1","boot_refused":"<reason>","quarantined_to":"<path>"}
```

The ledger is never deleted: the evidence survives the refusal. Only
ledger-integrity refusals (`TempoError::Log`) quarantine; a bad config or an
I/O failure does not, because those are not evidence of tampering.

### The fourth addition: a real deployment identity

The shipped `config/tempo.json` carries **deterministic development keys**.
Those are fine for the upstream test suite and are never acceptable for a real
node, so this import adds the machinery to replace them:

```bash
./tools/run-node.sh provision --dir ./node --listen 127.0.0.1:8080
./tools/run-node.sh start     --dir ./node
./tools/run-node.sh stop      --dir ./node
```

`tempo-keygen` (a second `tempo-core` binary — the aggregate count stays 111)
reads `/dev/urandom` through `std` and prints a real Ed25519 seed/public-key
pair; no new crate was added. `provision.py` then writes two configs:

| file | mode | contents |
|---|---|---|
| `node/keys/node.seed`, `node/keys/<principal>.seed` | `0600` | private seeds, only ever read by the tools |
| `node/tempo.json` | `0644` | **public material only** — `node_seed_file` plus public keys; safe to read, diff and commit |
| `node/.run/tempo.run.json` | `0600` | the materialised boot config, holding the inline `node_seed_hex`; gitignored |

`run-node.sh start` boots the node **from the materialised run config**, not
from the committed `tempo.json`, so the private key never has to appear in a
file that gets committed. It also:

- detaches the node from the calling shell, so an executor ceiling kill cannot
  orphan a half-booted process;
- records the **node's own pid** — `sh -c 'echo $$ > pidfile; exec <node>'`,
  because under macOS bash 3.2 both `( … & echo $! )` and `nohup … &` report
  the launcher instead;
- waits a bounded 30 s for `/health`, tails the log and fails loudly if the
  node exits during boot;
- on `stop`, refuses to signal a pid whose command is not this node binary
  (a recycled pid is not this node), sends SIGTERM, waits for exit, and
  proves the final signed checkpoint and `[tempo] clean shutdown` in the log.

`tools/provision_e2e.sh` proves the whole path — **38 checks**, including that
the provisioned seed is not the dev seed, that the committed config contains
no private key, that a real signed ingest is accepted with the provisioned
principal, that `--verify-only` leaves the ledger bytes byte-identical, that
shutdown writes a final signed checkpoint, and that a restart continues the
same chain.

## 4. Formatting

`cargo fmt --all -- --check` reports **133 differences** in the upstream
sources. They are deliberately left alone: reformatting the whole tree would
destroy the byte-level provenance above and make the upstream diff unreadable,
for no functional gain. `tools/run_tests.sh` *reports* the fmt result and does
not gate on it; CI does not gate on it either. Normalising the tree is a
separate, mechanical decision with its own commit and its own provenance
note.

## 5. Where this landed

| field | value |
|---|---|
| repository | `chidionyema/tempo-node` (private) |
| default branch | `main` |
| import PR | #2 — squashed, merged 2026-11-09T15:31:37Z, commit `23010538a2a4684c756e2b6fbe8b984f3a5cebbd` |
| exec-bit fix PR | #4 — squashed, merged 2026-11-09T15:59:54Z, commit `300692c0f24119d257310c438cf8de945c8d994f` |
| DoF-evidence PR | #6 — squashed, merged 2026-11-09T16:49:28Z, commit `ac910d18553707f92c0d5a06c1b25ca270057837` |
| security-policy PR | #7 — restores `SECURITY.md` (see below) |
| CI | `ci` workflow: build, test, **test-count assertion (111)**, clippy, live smoke E2E |
| issue of record | #1 (import), #3 (exec bit), #5 (DoF evidence), #7 (security policy) — all closed with proof comments |

CI on every pull request, and on `main` itself, was read through the estate's
own door (`estate_invoke ci.status`, repo `chidionyema/tempo-node`): 1 check,
passed, `merge_ready: true`.

### One thing the squash merge took with it

The repository was bootstrapped with `main` holding a single file,
`SECURITY.md`, so that a pull request would have a base to merge into. The
import branch was built on that commit but its tree did not contain
`SECURITY.md`, so the branch's diff against the merge base read as a
**deletion** — and the squash merge of PR #2 carried that deletion into
`main`. The file was found missing by reading `main`'s tree, not by trusting
the merge, and PR #7 restored it byte-identically
(`984e4e95ab6ead851d213a641e73b36c271ffcc6203fcd26c80cfe0aa2f28d38`).

The lesson is the estate's own: a merge result is a fact to read from the
tree, not a fact to infer from a green check.

The aggregate local gate, on the landed tree (re-measured after the
provisioning additions landed):

```
$ ./tools/run_tests.sh
=== 1/5 fmt (reported, not gating) ===
=== 2/5 clippy ===
=== 3/5 tests ===
TOTAL_PASSED=111
=== 4/5 live smoke E2E ===
TEMPO SMOKE RESULT: 51 passed, 0 failed (51 checks)
=== 5/5 provisioning E2E ===
TEMPO PROVISION RESULT: 38 passed, 0 failed (38 checks)
PROVISION E2E PASSED
=== RESULT ===
ALL GREEN: 111 tests passed, smoke E2E passed, provisioning E2E passed.
```

## 6. What is NOT here

The same download folder contained four loose files from a **newer
generation** of this project (`FAILURE_MODES (1).md`, `main.rs`,
`smoke_e2e.sh`, `gitignore`) whose documentation claims a 187-test
implementation, a `tempo_server` crate, a `HashLog`/`Estate` architecture and
HMAC device ingest. **That source is not in the archive and is not
reconstructed here.** See [`UPSTREAM-V2-DELTA.md`](UPSTREAM-V2-DELTA.md) for
the full delta and what it would take to adopt it.
