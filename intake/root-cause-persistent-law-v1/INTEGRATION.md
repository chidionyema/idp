# Integration notes: root-cause-persistent-law-v1

Landed 2026-11-30 from the Gemini Drive outbox packet `ROOT_CAUSE_PERSISTENT_LAW_V1` (zip sha256 prefix `397492a1`), by founder order:
integrate the packet; review findings go in as notes, not vetoes. Python files were normalised with `ruff check --fix` and `ruff format` (the estate preflight); behaviour is unchanged. Nothing here is wired into a live path yet.

| file | packet sha256 | landed sha256 | changed |
|---|---|---|---|
| `gate/__init__.py` | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` | no |
| `gate/persistent_law_gate.py` | `5b83d1e578184239392e8ec86f4c94c723d78fe37493f14fc6f152bd59baec78` | `aae1233e68e4977632a69811c0850a2f71d7edc6779e938a6d738adb7f7972c9` | **yes** |
| `rules/issue_classes_extension.json` | `c08c722000a3534ebed29b4d37499024fe0ab3e857ca57b55af367a57aa1b249` | `c08c722000a3534ebed29b4d37499024fe0ab3e857ca57b55af367a57aa1b249` | no |
| `rules/persistent_laws.yaml` | `a01d58f784f812ab3b459fc7ca74aaf7208064d0db2b5034ba449781722a3a54` | `a01d58f784f812ab3b459fc7ca74aaf7208064d0db2b5034ba449781722a3a54` | no |
| `rust/Cargo.toml` | `485c290b9406aa3b641c7ec5801856dcbdb93203866d8c0f8932405708227e06` | `154f6a31a1edd4200f223c070aaad344ccaf2329d1caf431f00258cd35497585` | **yes** |
| `rust/src/lib.rs` | `08e26f06283bbf78c07665954b807a4ebbb87232e0f282ec7d6738e76cfa2b34` | `08e26f06283bbf78c07665954b807a4ebbb87232e0f282ec7d6738e76cfa2b34` | no |
| `tests/test_persistent_laws.py` | `ffe69e0eed41b77ef4287510e3b14c54d4eaac2cf57b411056fbd04a506af02b` | `e3bed32421ec7d877cc2986ae23f71fc0965b49eefa281195cf68d37181a24a4` | **yes** |

## Review findings (notes, not vetoes)

- The packet manifest targets live repo paths (`platform/estate/...`, `tests/...`). It lands here instead, so it cannot shadow or overwrite a live module; promotion to a live path is a separate change under its own claim.
- `check_no_excuse_or_handback` overlaps the handback class owned by idp#8880 (`_RoutesToFounder` in platform/estate/memory/handback.py); promotion merges into that owner rather than adding a second copy (section 6).
- `conftest.py` is an integration addition, not packet content: it puts this directory on the import path so `tests/test_persistent_laws.py` can import `gate.persistent_law_gate` when the repo-wide test run collects it.
- `rust/` is not built by any workflow yet.
- `rust/Cargo.toml` gained an empty `[workspace]` table after landing (idp#8948), so the repo-root workspace does not swallow it; the package itself is unchanged.
