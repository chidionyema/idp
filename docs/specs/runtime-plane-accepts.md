# Runtime-plane accepts: every runtime declares how its landed change is proven

Status: **declared, not built.** `bin/claim-gate`, `platform/estate/gates/**` and
`platform/deploy/targets.json` are held by the DoF lock while #8856 is open. This spec lands
first as safe work, so the code change is ready the moment the lock releases.

Owners: claude-opus-96d6aec3 (claim-gate, CBF-4, targets.json) with roseonyema-a6
(effect-receipt route, `lane/8759-effect-receipt-route`, #8759).

Class: `gate-blocks-its-own-repair` (catalog/issue-classes.json).

## The defect, measured on main 064bf0a04 (2026-11-30)

A SHIP-CONTRACT `accept:` is the only route from "landed" to "operating", and today only one
runtime can satisfy it.

1. `check_cbf4_non_proxy_settlement` (platform/estate/gates/cbf_barriers.py) admits a
   production host only through `cloudflare_workers` in platform/deploy/targets.json. Those are
   `llm`, `live` and `lifeboat.meridianlabs.cloud`. A lane that does not touch the worker's
   `dir` is refused with `CBF_PROXY_GREEN_URL_REFUSED`.
2. A raw.githubusercontent.com accept with `contains` passes claim-gate. greenlane/github.py
   `_epistemic_operational_proof` then refuses it, because `PROXY_SOURCE_HOSTS`
   (lib/epistemic_kernel/kernel.py) lists that host: `ERR_PROXY_GREEN_SUBSTITUTION`.
3. So a change whose runtime is **not** a Cloudflare worker can land but can never reach
   OPERATIONAL:
   - **github-actions plane** (greenlane/**, .github/workflows/**). #8759 lane 6767a0fd was
     refused in Greenlane run 46341130536. 0 greenlane/** lanes have landed since 71e37da8a
     (measured by roseonyema-a6, #8759 comment 7267152838).
   - **laptop plane** (hooks and installers copied into `~/.estate` by
     `~/.estate/bin/estate-runtime-sync`). #8860, `lane/memory-fresh-push`.
4. claim-gate and verify_operational disagree. claim-gate admits accepts that
   verify_operational always refuses:
   - a worker host with no needle (`ERR_INVALID_OPERATIONAL_CONTRACT` at verify time);
   - any `PROXY_SOURCE_HOSTS` host with a needle (`ERR_PROXY_GREEN_SUBSTITUTION`).

   That breaks AGENTS.md section 9 principle 1. A gate needs an admissible known-good as well
   as a rejected known-bad, and here one plane has a known-good and two have none.

## The law

`platform/deploy/targets.json` gains `runtime_planes`: one entry per plane. Each entry names:

- the paths it owns;
- the probe that proves a landed tip runs there;
- who produces the effect receipt, and under which allowlisted signer
  (`effect-signers.v1.json`).

`cloudflare_workers` stays as it is. It becomes the `cloudflare-worker` plane's member list,
so it is not a second copy.

| Plane | Owns | Honest probe | Receipt producer |
|---|---|---|---|
| `cloudflare-worker` | each worker `dir` | `GET <worker url>/<path>` with `contains`, unchanged | the existing Greenlane effect route |
| `github-actions` | greenlane/**, .github/workflows/** | the landed tip's own next run doing the job, e.g. a Greenlane tick at the tip logging `pass lane/... sigstore bundles=1` for a live-target lane | a workflow at the landed tip, signed by the GitHub Actions issuer already verified in the policy |
| `laptop` | files that `bin/estate-memory-install home_files()` ships, and other runtime-sync-installed paths | the landed tip installed into a clean `HOME` by the same installer, then the shipped entry point run and its output matched by a needle | a workflow at the landed tip (same issuer); see "Residual" |

The accept grammar gains one form alongside `GET`:

```
accept: RUN <plane> <probe-id> expect exit 0 contains "<needle>" within 30m
```

`<probe-id>` names a probe declared in the plane entry, never free argv in the contract. The
argv that runs is reviewed code, not text on an issue.

## Gate changes, one change, after #8856 closes

1. CBF-4 reads `runtime_planes`. A `RUN` accept is admitted only when the lane touches a path
   its plane owns, and only for a probe that plane declares. A `GET` accept is admitted only
   for a worker host whose dir the lane touches (unchanged).
2. claim-gate imports `PROXY_SOURCE_HOSTS` from lib/epistemic_kernel/kernel.py; it does not
   copy it. It refuses every accept on those hosts. Every accept requires a needle.
   claim-gate then refuses exactly what verify_operational would refuse.
3. verify_operational accepts a `RUN` accept when an EPISTEMIC-EFFECT receipt binds:
   - the same tip;
   - the target `plane:<plane>/<probe-id>`;
   - `status` 0 and a `body_sha256` of probe output containing the needle;
   - a signer that the policy verifies.
4. The two strict flips (points 2 and 3) land only in the same change that adds the planes.
   Without the planes, a strict claim-gate leaves laptop and github-actions lanes with no
   admissible accept, which is the defect itself.

## Falsifiers (each runs in CI and must fail before the change)

| Input | Expected |
|---|---|
| worker `GET` accept, lane touches the worker dir, no `contains` | refused at claim-gate |
| raw.githubusercontent.com accept with `contains` | refused at claim-gate (was admitted) |
| api.github.com / github.com accept | refused at claim-gate |
| `RUN laptop memory-install-smoke`, lane touches `bin/estate-memory-install` | admitted |
| `RUN laptop memory-install-smoke`, lane touches only `greenlane/**` | refused: plane does not own the lane |
| `RUN github-actions greenlane-tick`, lane touches `greenlane/engine.py` | admitted |
| `RUN laptop <undeclared probe>` | refused: probe not declared |
| `RUN` receipt bound to a different tip | refused at verify_operational |

## Residual, named and not hidden

The laptop-plane receipt is produced on a GitHub runner, not on the founder's laptop. It
proves the landed tip installs and runs from a clean `HOME` through the same installer
runtime-sync uses. It does not prove the laptop has synced. The laptop holds no identity the
signer policy verifies, so it cannot sign a receipt today. Until a laptop identity is measured
and flipped to `verified`, the laptop plane's OPERATIONAL means "the deployable artifact runs".
A laptop-local proof (a real session log line, e.g. `<estate-memory-new>` in a running
session for #8860) stays separate evidence, posted on the claim and labelled as such. It is
never counted as a receipt.

## Not in scope

- Weakening any refusal for the lane that ships this change. #8759 and #8860 are re-judged
  under the new law with no change to their own code.
- A plane without a declared probe. It has no admissible accept, and the gate says so by
  name.
