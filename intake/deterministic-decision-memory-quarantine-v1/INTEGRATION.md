# Integration notes: deterministic-decision-memory-quarantine-v1

Landed 2026-11-30 from the Gemini Drive outbox packet `MERIDIAN_DETERMINISTIC_DECISION_AND_MEMORY_QUARANTINE_V1` (zip sha256 prefix `f81eb857`), by founder order:
integrate the packet; review findings go in as notes, not vetoes. Python files were normalised with `ruff check --fix` and `ruff format` (the estate preflight); behaviour is unchanged. Nothing here is wired into a live path yet.

| file | packet sha256 | landed sha256 | changed |
|---|---|---|---|
| `OUTBOX_MANIFEST.json` | `9a3f399ee49e3fcf7a91536ada70d0ae32380cac885c6e5370e269f8ca7f2308` | `9a3f399ee49e3fcf7a91536ada70d0ae32380cac885c6e5370e269f8ca7f2308` | no |
| `features/deterministic_decision_and_memory_quarantine.feature` | `a71a9ddbef200e92075321d62e1066622d0069f2a48ec91682944a8066d6288c` | `ff6529c3723cb19c6b113fb6003ab5a116cea8111116d051248f332e388a7e3a` | **yes** |
| `platform/estate/governance/deterministic_decision_gate.py` | `91b6e816dd0cb767ad96dd1edddd032c856603cd9ac68baa9989fdbd7d11fb2f` | `63c88094ccaca06bb089ba23fc92c01bae79e77127cfc743ba1255ad950bf3fd` | **yes** |
| `platform/estate/governance/laws_deterministic_decision_and_memory_quarantine.yaml` | `930a2686d42c8e090cfa0be5501bfc2732b5ffc4d740cbcedb674c813f09e0e2` | `ab19dcec4e9dedd8a236061bc50091af0570ed1bc724056e59633d58abc87745` | **yes** |
| `platform/estate/governance/tombstone_registry.json` | `789de86784b12e0b3475ba8f6b8c943ebed7049dab4f0038f7f9182e293578c4` | `79fede0d78a6ea0a4ff09e93875829b083d695b5289673bf487a0077f0d1e409` | **yes** |
| `tests/test_deterministic_decision_and_memory_quarantine.py` | `e05c1ed9787e7fb795bb0014fbf6a16cbbb37c8031cc936c32de0ec08d50952b` | `f82e87c0feaf2c651452f5fa0da67e82d325855c9184936f1987df277ae9d68b` | **yes** |

## Review findings (notes, not vetoes)

- The packet manifest targets live repo paths (`platform/estate/...`, `tests/...`). It lands here instead, so it cannot shadow or overwrite a live module; promotion to a live path is a separate change under its own claim.
- Fly references (TOMB-001 `fly.io`, TOMB-002 `flyctl`, the matching test asserts, feature text and law text) were removed by founder order (2026-11-30: no Fly mentions in the estate). test_02 now proves the same falsifier with the TOMB-004 loopback token. The changed rows above carry both hashes.
- TOMB-003 (`127.0.0.1:8799`) and TOMB-005 (`~/.estate`) conflict with live law: AGENTS.md section 7 puts every intent in `~/.estate/intents`, and 8799 is the surface the founder reads. Wiring this gate live would refuse the estate's own executor. Resolve before promotion.
