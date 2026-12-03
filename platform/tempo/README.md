# Tempo v2.0 — Rust implementation

Tempo is the **liveness and authority layer** for people who are, for their
dependents, a single point of failure. It answers two questions continuously
and provably: *is everyone still alive and behaving?* and *who may do what
right now?* — on top of protocol-level, vendor-neutral inputs (BLE GATT,
DHCP/presence, WebAuthn-style authenticated API calls), with an append-only
hash-chained ledger as the source of truth.

This crate is the commercial-grade Rust rebuild of the v2.0 spec. The earlier
Python implementation is **superseded**; its post-implementation review found
five defects, and this rebuild turns each of them into a day-one structural
invariant (see below).

**Status: 111/111 tests green (`cargo test --workspace`), 0 warnings,
51/51 live HTTP smoke checks and 38/38 provisioning E2E checks against the
real binary.**

> **This repository is the imported product.** The tree is the `tempo-rs.zip`
> workspace with three operational additions (`--verify-only`, corrupt-ledger
> quarantine with incident evidence, and a real Ed25519 signing helper) plus
> a 51-check live smoke E2E. Provenance, the exact delta and the hashes:
> [`docs/IMPORT-SOURCE.md`](docs/IMPORT-SOURCE.md). The newer "v2" generation
> whose documentation was downloaded alongside this archive is **not**
> implemented here: [`docs/UPSTREAM-V2-DELTA.md`](docs/UPSTREAM-V2-DELTA.md).
> Landing this product in the estate platform:
> [`PLATFORM-INTEGRATION.md`](PLATFORM-INTEGRATION.md).

## Quickstart

```bash
cargo test --workspace          # 111 tests: unit + integration + failure modes
cargo run -p tempo-estate       # serves http://0.0.0.0:8080 (config/tempo.json)
# dashboard: http://localhost:8080/
```

Docker:

```bash
docker compose up --build       # ledger volume, healthcheck on /health
```

### Prove it, end to end

```bash
./tools/run_tests.sh            # fmt (reported) -> clippy -> 111 tests -> live smoke -> provisioning E2E
./tools/smoke_e2e.sh            # alone: 51 live checks against the real binary
./tools/provision_e2e.sh        # alone: 38 checks of the provisioning path
```

The smoke test starts the real `tempo-estate` binary on a loopback port,
signs real Ed25519 requests over real bytes, writes a real ledger file, and
proves the refusals (tampered body, replay, unknown principal, stale
timestamp, forbidden kind, oversized payload, policy refusal, corrupt ledger)
and the recovery paths (restart continuity, verify-only, quarantine).

### Signing a body (real Ed25519, no shell crypto)

```bash
cargo run -p tempo-core --bin tempo-sign -- \
    --seed-hex <64 hex> --body-file request.json
# -> hex Ed25519 signature over the exact bytes of request.json
curl -X POST http://127.0.0.1:8080/ingest/ble \
     -H 'content-type: application/json' \
     -H 'x-tempo-principal: alice' \
     -H "x-tempo-sig: $SIG" \
     --data-binary @request.json
```

### Verifying a ledger without touching it

```bash
cargo run -p tempo-estate -- --config config/tempo.json --verify-only
# -> "[tempo] verify: log OK (chain and signed checkpoints verified), records=…, checkpoints=…, last_seq=…, torn_recovered=…"
# exit 0 = verified; exit 1 + "REFUSED — <reason>" = not trusted
```

`--verify-only` is read-only by construction: the file is read into memory and
verified against that copy, so nothing on disk is created, truncated, renamed
or written.

### When the ledger does not verify

A boot on a corrupt ledger refuses to start and **quarantines** the evidence:
the ledger is renamed to `<log_path>.quarantine-<epoch_ms>` (never deleted) and
a sibling `<log_path>.incident` file records the refusal:

```json
{"ts_ms":1730000000000,"node_id":"estate-node-1","boot_refused":"<reason>","quarantined_to":"<path>"}
```

### Provisioning a real node (do this before any real deployment)

The shipped `config/tempo.json` carries **deterministic development keys**.
A real node must generate its own identity:

```bash
./tools/run-node.sh provision --dir ./node --listen 127.0.0.1:8080
./tools/run-node.sh start     --dir ./node     # detached; waits for /health
./tools/run-node.sh health    --dir ./node
./tools/run-node.sh verify    --dir ./node     # read-only ledger verification
./tools/run-node.sh stop      --dir ./node     # SIGTERM -> final signed checkpoint
```

`provision` writes a fresh Ed25519 node seed and one principal key into
`node/keys/` (mode `0600`), plus:

- `node/tempo.json` — public material only (`node_seed_file` + public keys),
mode `0644`, safe to read and commit;
- `node/.run/tempo.run.json` — the materialised config the node actually boots
from, holding the inline seed, mode `0600`, gitignored.

The node's private key never appears in the committed config, its log, or its
HTTP surface. `tools/provision_e2e.sh` proves the whole path: fresh non-dev
seed, keys differ from the dev keys, config has no seed, real boot, real signed
ingest with the provisioned principal, read-only verify that leaves the ledger
bytes unchanged, graceful shutdown with a final signed checkpoint, and restart
continuity.

## Workspace

```
tempo-rs/
├── crates/
│   ├── tempo-core/        engine: time, schema, ledger, state, identity, policy, bus
│   │   └── src/bin/       tempo-sign.rs, tempo-keygen.rs (this import)
│   ├── tempo-adapters/    BLE GATT decode, DHCP/neigh presence, deterministic simulator
│   └── tempo-estate/      node binary: wiring + axum HTTP + dashboard
├── dashboard/index.html   polling dashboard (served at /)
├── config/tempo.json      local config  ·  tempo.docker.json for containers
├── tools/                 smoke_e2e.sh (51 live checks) · provision_e2e.sh (38) · run_tests.sh
│                          run-node.sh (provision/start/stop) · provision.py · smoke_body.py · smoke_get.py
├── docs/                  IMPORT-SOURCE.md · UPSTREAM-V2-DELTA.md · upstream-tree.sha256
├── PLATFORM-INTEGRATION.md   how this lands in idp/platform/tempo
├── Dockerfile · docker-compose.yml
├── FAILURE_MODES.md       full matrix: 16 failure modes, each with a named test
├── SECURITY.md            security policy: private reporting, enforced rules
└── LICENSE                BSL 1.1 → GPL-3.0-or-later (see below)
```

## The five day-one invariants

Each came out of the post-implementation review of the Python reference; in
Rust they are enforced by construction, not by convention.

| # | Python defect | Rust structural fix | Proof |
|---|---|---|---|
| 1 | Cross-scope co-sign lookup compared ledger `seq` against wall-clock `ts` — co-signs recorded *before* the request were accepted | `policy::validate_cosign` orders by `log_seq >= req_seq` only; the API logs the request first and its `req_id` embeds its own seq, so a co-sign can only exist *after* it | `cosign_predating_request_rejected_by_seq_invariant_1`, `cosign_ordering_is_structural_invariant_1` |
| 2 | Signature verification was handed a `Request` object instead of the body | All verification is `verify_bytes(&VerifyingKey, &[u8], sig)` over the **exact wire bytes**, always before parsing | `signature_binds_exact_bytes_invariant_2`, `tampered_body_rejected_at_ingest_f_auth_1` |
| 3 | Bus `on_loss` was an optional setter that was never wired | `Bus::new(on_loss)` — the loss reporter is a **constructor argument**; a bus cannot exist without it | `loss_callback_carries_topic_and_cumulative_count_invariants_3_5` |
| 4 | `trusted_now()` computed the hold-at value *after* mutating the stored anchor, degrading the hold | `TrustedClock::step_at` derives the hold from pre-call state only (last wall + monotonic projection) | `hold_value_derived_from_pre_call_state_invariant_4` |
| 5 | Loss handler signature mismatched the callback | `LossCallback = Arc<dyn Fn(&str, u64)>` — `(topic, cumulative_count)` fixed by type; estate flush consumes exactly that | `bus_loss_audit_recorded_in_ledger_f_bus_1_invariants_3_5` |

## Security model (spec recap)

- **Recognition ≠ authentication.** Liveness state never grants authority;
  every write is Ed25519-authenticated over exact bytes with nonce + timestamp
  window (replay-protected).
- **Authority never transfers silently.** Cross-scope actions require quorum
  co-signs from *other* principals, each bounded by the ledger sequence of the
  request, plus a 24 h time-lock evaluated on trusted time. Degraded time
  refuses execution (fail-closed).
- **U3 does not exist in v1.** `Authority::parse("U3")` is refused at the
  config boundary.
- **Anomalies demote, silence freezes.** Anomaly ⇒ U2 acts as U1 (sticky until
  an operator restores). Dormancy ⇒ U0-frozen; a returning heartbeat does not
  unfreeze — `restore_authority` is explicit.
- **Tamper = refuse to boot.** Hash chain + signed checkpoints; a fully
  rewritten chain with recomputed hashes still fails on the checkpoint
  signature.

## HTTP API

All authenticated endpoints use two headers: `X-Tempo-Principal`,
`X-Tempo-Sig` (hex Ed25519 over the **exact body bytes**).

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | — | liveness + ledger seq + time confidence |
| GET | `/state` | — | full snapshot (principals, bus losses, recent events) |
| GET | `/events/:since` | — | ledger records after `since` |
| POST | `/ingest/:source` | ✔ | authenticated event envelope → ledger + state + bus |
| POST | `/command` | ✔ | action-bound, policy-gated command decision |
| POST | `/cross-scope` | ✔ | log a cross-scope request (req_id embeds its seq) |
| POST | `/cosign` | ✔ | record a canonical co-sign for a request |
| POST | `/cross-scope/evaluate` | ✔ | quorum + time-lock evaluation |

Ingest envelope (compact JSON, signed as-is):

```json
{"nonce":"n-1","ts":1730000000000,
 "event":{"ts":1730000000000,"principal":"alice","source":"ble",
          "kind":"heartbeat","payload":{"bpm":72}}}
```

## Configuration (config/tempo.json)

`node_id`, `listen`, `log_path`, `node_seed_hex` (node checkpoint key — **use
a real secret outside development; the shipped file is a dev seed**),
`checkpoint_every`, `stale_after_ms`, `dormant_after_ms`, `max_backstep_ms`,
`device_ts_skew_ms`, `quorum`, `time_lock_ms`, `bus_queue_capacity`,
`network_leases_path` (optional dnsmasq lease file for presence), and
`principals: [{id, pubkey_hex, granted}]` (granted ∈ U0|U1|U2).

## Honest limits

- **F-HW-1..3 and FIDO2 hardware paths need the physical spike** (4–6 h) on
  real radios/authenticators. The BLE *decode* layer is fully tested here; the
  radio transport (`tempo-adapters/src/ble_btleplug.rs`, `--features ble`) and
  the reconnect backoff are implemented and unit-tested but unexercised
  against hardware. The action-bound challenge is realized with Ed25519 in
  v1; hardware FIDO2 authenticators are the spike item.
- The HTTP layer is smoke-tested against the live binary (51 checks), not
  load-tested; the ledger is memory-resident, sized for estate-scale (10⁵–10⁶
  events) before paging becomes worthwhile.
- Single writer per ledger file (one node per data dir), by design.
- Legal review (DPIA / BIPA / MHMDA) is a separate, pending workstream.
- **Development keys**: the shipped config seeds and principal keys are
  deterministic dev values — replace before any real deployment.

## Security

The security policy — how to report a finding privately, and the rules this
repository enforces (exact-byte Ed25519 writes, quarantine on a chain that
does not verify, read-only verification, dev keys to be replaced before
deployment) — is in [`SECURITY.md`](SECURITY.md).

## Licensing

Business Source License 1.1 (licensor: the Tempo project), converting to
GPL-3.0-or-later four years after each release — see `LICENSE` for parameters
and the canonical text link. Protocol-level vendor neutrality (spec §3) means
no Apple Health spine: Apple/Zepp remain optional backfills only.

## The greenlane

Nothing reaches this repository's `main` except through a machine verdict. Push a
branch named `lane/<name>`; `.github/workflows/greenlane.yml` runs the same gate
CI runs (clippy, the exactly-111 assertion, the 51-check smoke E2E, the 38-check
provisioning E2E) on the lane head, and then either squash-merges the branch or
leaves it alone. Both directions are proved — a green lane landed as PR #13 with no
hand-merge, and a deliberately red lane was refused with `main` unchanged. The
mechanism, the evidence and its limits are in [docs/GREENLANE.md](docs/GREENLANE.md).

GitHub branch protection and repository rulesets are both unavailable here:
this is a private repository on the free plan, and both API calls answer
HTTP 403, "Upgrade to GitHub Pro or make this repository public to enable this
feature." A guarantee that cannot refuse is not a guarantee, so the refusal is
implemented as a job instead of inherited from a setting.
