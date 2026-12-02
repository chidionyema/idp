# Command Architecture 2300: truthful recall measurements

Authority: existing founder mandate `chidionyema/idp#8415`; canonical baseline `29dd18e0abc2126c3987745a9380a661e5a9f867`.

Historical recall must distinguish a measured empty result from an unavailable observation. The existing `bin/estate-stranded` remains the sole local unpushed-commit measurement. No new census, ledger, scheduler, authority mechanism or recovery engine is introduced.

The current implementation discards unsuccessful `rev-list` results, skips unmeasurable worktrees, and selects the newest timestamp when reporting the oldest unpushed age. These paths can suppress an unresolved obligation.

## Contract

- Every discovered worktree is measured or represented by an error with its path and failed observation. Failure is not zero commits or zero age.
- Git discovery, HEAD, branch and unpushed-history failures produce exit 2 and `ok: false`, with nonempty `errors`. Known stranded work remains visible beside errors.
- A genuinely unborn repository is a measured empty result only when a successful observation proves it has zero commits.
- Nonempty malformed history output is unavailable evidence, not an empty history.
- Oldest unpushed age uses the earliest measured commit timestamp. Recent work must not hide older work.
- Preserve existing exit meanings: 0 measured clear, 1 measured stranded, 2 incomplete measurement. Preserve existing CLI flags and JSON fields; additive measurement status is allowed.
- The command remains read-only and performs no recovery effects.

## Approach and tradeoff

Extend the existing observer with a typed observation exception and explicit error rows. Replacing it with a separate recall implementation would duplicate its responsibility. Treating all failures as no work loses evidence. Treating a proved unborn repository as an error would create avoidable noise.

Conservative uncertainty can produce more exit-2 results; this is intentional and allows existing recovery to act on the actual condition. It grants no authority to push, merge or settle historical intent.

## Proof

Inject faults at Git observations, then assert the CLI result, structured uncertainty and exit status. The existing observer integration suite uses actual temporary Git repositories and runs in cloud CI; the new observation regressions do not weaken a local host's commit guard to create fixtures. Run the existing observer tests alongside the new regression file. Submit these exact files through the existing governed lane route. Cloud and live operational receipts remain separate from local tests.
