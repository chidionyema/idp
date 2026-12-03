# Security policy

Tempo Node holds a personal-health ledger: liveness facts and authority
decisions about people who are, for their dependents, a single point of
failure. It is a private repository and the ledger is not health data about a
third party unless the estate has been configured that way deliberately.

## Reporting

Report a suspected vulnerability privately to the estate founder
(`chidionyema`). Do not open a public issue for a security finding.

## Rules that this repository enforces

- Every write to the ledger is Ed25519-authenticated over the **exact** request
  body bytes, with a nonce and a five-minute timestamp window.
- The ledger is a hash chain with signed checkpoints. A node whose chain does
  not verify **refuses to boot**; the ledger is quarantined (renamed, never
  deleted) and an `.incident` file records the refusal.
- `--verify-only` never writes: it verifies an in-memory copy of the ledger.
- Development keys in `config/tempo.json` are deterministic dev values and
  must be replaced before any real deployment.

Legal review (DPIA / BIPA / MHMDA) is a separate, pending workstream.
