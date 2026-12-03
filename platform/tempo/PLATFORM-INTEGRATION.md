# Platform integration — landing Tempo Node in `idp/platform/tempo`

This repository is the **product** (`chidionyema/tempo-node`, private). The
estate platform is `chidionyema/idp`. This document is the contract for the
day the node is imported into the platform tree, and it records **the one
blocker that stands between the two today**.

## 1. What lands where

| | |
|---|---|
| product repository | `chidionyema/tempo-node` (private) — this repository |
| platform import path | `idp/platform/tempo/` (a directory inside `chidionyema/idp`) |
| import shape | the Rust workspace, unchanged, plus `platform/tempo/README.md` pointing here |
| runtime shape | a long-running node process with a persistent ledger volume; **not** a cluster workload in the first instance (see §5) |

The import is a **copy of the tree at a pinned commit**, not a fork: the
platform keeps the product's history in the product repository, and the
platform tree holds the import plus a pointer.

## 2. The one-command import

```bash
# from a checkout of chidionyema/idp, on a branch, with the platform claim held
git clone --depth 1 https://github.com/chidionyema/tempo-node.git /tmp/tempo-node
mkdir -p platform/tempo
rsync -a --delete \
      --exclude target --exclude .git --exclude data \
      /tmp/tempo-node/ platform/tempo/
cp /tmp/tempo-node/docs/upstream-tree.sha256 platform/tempo/docs/upstream-tree.sha256
```

Then, in `idp`:

```bash
bin/claim-open --title "import tempo-node into platform/tempo"
# commit with the two trailers the claim gate reads:
#   Claim: chidionyema/idp#<issue>
#   Agent: <agent>
git add platform/tempo
git commit -m "feat(platform): import tempo-node at <sha>"
estate-execute lane-submit branch=feat/import-tempo-node
```

`lane-submit` pushes to `lane/<name>`; the Greenlane proves it green on top of
the current `main`, raises the pull request itself and fast-forwards `main`.
An agent never pushes `main` and never hand-walks the merge loop.

### Pinning

The import must record the exact upstream commit it came from, and the
platform must carry a drift check so a stale import is caught rather than
assumed:

```bash
# recorded in platform/tempo/IMPORT-SHA
git -C /tmp/tempo-node rev-parse HEAD
```

A later change to the product repository is re-imported by re-running the
command above with a new pin; it is never edited in place in the platform tree.

## 3. Why the import has not happened yet — the DoF freeze

The platform is currently in a **repair-only freeze**, so this import cannot
be committed today. The gate's own output, captured on 2026-11-09:

```
$ cd ~/Documents/code/idp && ./bin/dof-gate --lease
{
  "repo": "chidionyema/idp",
  "level": "L2",
  "lease": "repair-only: Genesis-Resolves: estate-doors",
  "open_incidents": [
    { "id": "estate-doors", "issue": 7334, "updated_at": "2026-11-09T11:28:03Z" },
    { "id": "otto",         "issue": 7333, "updated_at": "2026-11-09T10:54:31Z" }
  ]
}
DOF_EXIT=3
```

Under that lease, `bin/dof-gate` refuses any commit whose paths fall outside
the incident's `repairScope` (`catalog/dof-registry.json`). `platform/tempo/**`
is not in the `estate-doors` scope, so the import is refused **by design**:
the estate is repairing a down service and is not accepting new surface area
until it is green.

### The refusal, measured (not asserted)

Two independent measurements, both taken from the estate's own code and
registry on 2026-11-09.

**(a) The gate's verdict on a `platform/tempo` commit.** In a scratch clone
of `chidionyema/idp` (a throwaway clone, never pushed), a commit touching
`platform/tempo/README.md` was put through `bin/dof-gate`:

```
$ ./bin/dof-gate <base> HEAD
{
  "gate": "dof",
  "ok": false,
  "level": "L2",
  "commits": [
    {
      "admitted": false,
      "refused": true,
      "required_trailer": "Genesis-Resolves: estate-doors",
      "reason": "missing Genesis-Resolves while a critical service is down"
    }
  ]
}
GATE_EXIT=1
```

**(b) The scope check, evaluated with the gate's own `glob_match` against the
registry at `origin/main`:**

```
{"path": "platform/tempo/README.md", "in_estate_doors_repairScope": false, "matches_immutableWhileRed": false}
{"path": "platform/tempo/crates/tempo-core/src/main.rs", "in_estate_doors_repairScope": false, "matches_immutableWhileRed": false}
estate-doors repairScope: ['@substrate']
substrateScope: ['clusters/**', 'deploy/**', 'infra/**', 'flux/**', 'platform/llm/**', 'llm/**', 'platform/ladder/**', 'platform/otto-gateway/**', 'platform/otto-golden/**', 'platform/otto-golden-secret/**', 'bin/idp-oke-*', 'bin/idp-estate-homes', 'bin/idp-otto-homes', '.github/workflows/oke-*.yml', '.github/workflows/estate-homes-drill.yml', 'docs/diagnoses/**', '.growmos/**']
```

So the path is in neither the repair scope nor the immutable list: a
`Genesis-Resolves` trailer would not admit it either — the gate would refuse
with `files outside estate-doors repairScope`.

The blocker is tracked, with this evidence, on idp issue
**#7833** (`feat(platform): import tempo-node into platform/tempo`), which
stays **open** until the import is on `main` with a green `bin/idp-ci`.

Two things are **not** done, deliberately:

- **No false trailer.** Writing `Genesis-Resolves: estate-doors` on a tempo
  commit would tell the estate that this commit repairs the door outage. It
  does not. The gate is right to refuse it.
- **No bypass.** The freeze is lifted by the incident's own repair (issue
  #7334) and by the constitutional fix in issue #7800 ("scope the freeze to
  what depends on the broken service"), which is owned by another lane.

The import is therefore a **prepared one-command operation**, blocked only by
the freeze — not by a missing implementation, a missing test, or a missing
decision.

## 4. What the platform gets, concretely

- A Rust workspace with **111 passing tests** (asserted in CI), a **51-check
  live smoke E2E** against the real binary, a **38-check provisioning E2E**, and
  a real Ed25519 signing path.
- A production-identity path: `tools/run-node.sh provision` generates a unique
  Ed25519 node seed and principal keys, keeping private material in `keys/`
  (mode 0600) and the materialised boot config, and public material in the
  committed `tempo.json` (mode 0644). The shipped deterministic dev keys are
  never used for a real node.
- A read-only ledger verifier (`--verify-only`) the platform can run as a
  pre-flight or as a health probe.
- Quarantine-and-incident behaviour on a corrupt ledger: the evidence is
  preserved and a machine-readable incident file is written.
- A dashboard (`/`), a JSON API (`/health`, `/state`, `/events/:since`) and an
  authenticated write path (`/ingest/:source`, `/command`, `/cosign`,
  `/cross-scope`).

## 5. Placement — the free-tier ladder, honestly

Per the estate's placement law, the node is **not** placed on the cluster by
default. The ladder is walked in order, and the first rung that fits is used:

1. **delete** — no; the node is the product.
2. **GitHub Actions schedule** — no; it is a long-running service.
3. **free tier with a card-free tier** — the natural first home for a
   single-node deployment with a persistent volume.
4. **laptop, just in time** — acceptable for development and for the smoke
   run; **not** an always-on production home.
5. **always-on on the node** — only with a measured CPU/memory request that
   keeps the node's total under 1.8 CPU.

Nothing is deployed by this import. A deployment decision is a separate piece
of work with its own proof (a real production log line), and it is blocked by
the same freeze.

## 6. Naming — this is not Grafana Tempo

The estate graph already contains a **Grafana Tempo** node: the distributed
tracing backend. This product is **Tempo Node**: a personal-health liveness
and authority node (people, dependents, BLE/DHCP presence, authority levels).
They share a word and nothing else. In platform code, paths and dashboards,
always say **Tempo Node** or `tempo-node`, never a bare "Tempo" next to a
tracing context.

## 7. Checklist for the import day

- [ ] The freeze has lifted (`bin/dof-gate --lease` reports a full lease).
- [ ] An idp issue exists for the import (**#7833**), and the platform claim is
      held with `bin/claim-open`.
- [ ] `git clone` of `chidionyema/tempo-node` at the pinned SHA.
- [ ] `rsync` into `platform/tempo/` as in §2, `IMPORT-SHA` written.
- [ ] `bin/idp-ci` green (the platform's own gate, plus the product's CI).
- [ ] `Claim:` and `Agent:` trailers on the commit.
- [ ] `estate-execute lane-submit branch=feat/import-tempo-node` — then stop;
      the Greenlane lands it.
- [ ] Proof: a `platform/tempo` path on `main` and a green CI run, linked in
      the idp issue.
