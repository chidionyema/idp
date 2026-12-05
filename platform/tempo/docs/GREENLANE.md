# The greenlane — how work reaches `main`

This repository's `main` is protected by a job, not by a setting. GitHub branch
protection and repository rulesets are both unavailable here: this is a private
repository on a free plan, and both API calls answer

```
HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature.
```

A guarantee whose only enforcement is a convention ("an agent will only merge on
green") fails open the moment a different agent, or a different turn, holds it. So
the refusal is implemented as code and it is proved by a falsifier, exactly as the
estate requires: a gate that cannot fail is not a gate.

---

## What you do

Push a branch whose name begins with `lane/`:

```bash
git checkout -b lane/<name>
# ... work ...
git push -u origin lane/<name>
```

Then stop. That is the whole procedure. Nothing is hand-merged and no pull request
is raised by a person.

## What the machine does

`.github/workflows/greenlane.yml` runs on the push and executes the repository's own
gate on the lane head — the same gate CI runs:

| step | what it proves |
|---|---|
| `gate — fmt (reported, not gating)` | reports the upstream rustfmt delta; does not gate, by decision (133 upstream diffs, `docs/UPSTREAM-V2-DELTA.md`) |
| `gate — clippy` | `cargo clippy --workspace --all-targets -- -D warnings` |
| `gate — tests (exactly 111)` | `cargo test --workspace`, and asserts the count is **exactly 111** — a shrinking suite is a failure, not a pass |
| `gate — live smoke E2E` | 51 checks against a real node: real HTTP, real Ed25519 signatures, real files |
| `gate — provisioning E2E` | 38 checks of the provisioning path: seed generation, `0600` key material, config, start/health/stop |

Then exactly one of two things happens:

- **Green** → `land`: the workflow opens (or updates) a pull request and
  squash-merges it, deletes the branch, and posts a `greenlane` commit status
  `success` reading `gate green, merged as #<n>`.
- **Red** → `refuse`: `main` is never touched, the branch is kept, and a `greenlane`
  commit status `failure` reads `gate red — main untouched, branch kept`.

## The proof that the gate can fail

Both directions were measured on 2026-11-09, on this repository.

**A green lane lands by itself.** `main` was `b8cc36b9`. A branch `lane/prove-green`
was pushed and nothing else was done. `main` became `d21ca770`, authored by
`github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>`,
merged as PR #13, with:

```
run 42680568551  greenlane  push  lane/prove-green  success  cd1baad6
  gate — clippy               = success
  gate — tests (exactly 111)  = success
  gate — live smoke E2E       = success
  gate — provisioning E2E     = success
  land                        = success
```

and on the lane commit:

```
greenlane = success -- gate green, merged as #13
```

**A red lane is refused.** A branch `lane/prove-red` was pushed from `main` at
`d21ca770` with a deliberate build break (`tempo_core::identity::sign_bytes`
renamed, so `cargo build` fails with `E0432`). The result:

```
greenlane = failure -- gate red — main untouched, branch kept
lane/prove-red head: 34a387f0…   (kept)
main:                 d21ca770…   (unchanged)
  gate — clippy               = failure
  gate — tests (exactly 111)  = skipped
  gate — live smoke E2E       = skipped
  gate — provisioning E2E     = skipped
  land                        = skipped
  refuse                      = success
```

The gate stopped at the first real signal and `land` never ran. The red branch was
deleted afterwards; it existed only to prove the refusal.

## Two settings the mechanism depends on

These are repository settings, not workflow code, and the lane cannot land without
them. Both were set and then verified on 2026-11-09:

```console
$ gh api repos/chidionyema/tempo-node/actions/permissions/workflow
{"default_workflow_permissions":"write","can_approve_pull_request_reviews":true}
```

The first attempt at the green proof failed for exactly this reason — every gate step
passed and only `land` failed, with `pull request create failed: GraphQL: GitHub
Actions is not permitted to create or approve pull requests (createPullRequest)`. A
mechanism that refuses for an infrastructure reason is still refusing, which is the
correct direction to fail; the setting was then enabled rather than the workflow
weakened.

## Limits, stated plainly

- This protects `main` against *accidents and drifting conventions*. It does not stop
  a person with write access from pushing to `main` directly, because the free plan
  cannot enforce that. Everything in this repository's history went through a lane or
  a reviewed pull request with green CI; that is procedure plus this gate, and it is
  the strongest guarantee the plan permits.
- The gate proves the tests, the smoke path and the provisioning path. It does not
  prove the change is *correct*; that is what review and the tests' own falsifiers are
  for.
- `fmt` is reported, not enforced. Enforcing it would require reformatting 133 places
  in upstream code, which is a separate mechanical decision and would destroy the
  byte-for-byte provenance of the imported tree (`docs/IMPORT-SOURCE.md`).
