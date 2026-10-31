# The load gate

`bin/load-gate` decides whether this machine may run the estate's own jobs. It is the one
piece of the estate that is allowed to say no to work, so its bytes are reviewed, its
behaviour is tested, and its refusals are counted.

## What it does

```
load  = the one-minute average from sysctl -n vm.loadavg
limit = ESTATE_LOAD_MAX, default 12
swap  = free swap in MB from sysctl -n vm.swapusage
floor = ESTATE_SWAP_FLOOR_MB, default 500
log   = ESTATE_LOAD_GATE_LOG, default ~/.estate/logs/load-gate.log
```

* load above the limit, or free swap under the floor: refuse, exit **75** (`EX_TEMPFAIL`),
  and write one line to the log saying which reading refused and what the limit was.
* no reading at all: allow, exit 0, and log `no load reading, allowing`. A box that cannot
  be measured is not a drowning box, and a missing measurement must never disable the
  fleet.
* otherwise: allow, exit 0.

The thresholds are environment overrides so an operator can move the line deliberately,
but the defaults are the law: **12** for the one-minute load, **500MB** of free swap.

## The bytes are the same on every machine

`bin/load-gate` in this repository is the installed gate, byte for byte:

```
sha256 03faf8965a8560e1f563ae3b92483d389b9b337a1ac7153326da505c316a65d8
```

`bin/estate-runtime-sync` stages it into `~/.estate/bin/load-gate` like every other
launcher, so a sync installs the reviewed bytes and the installed copy cannot drift from
the reviewed one. `tests/test_load_gate.py` fails if the two ever differ.

## Who runs behind it

`bin/load-gate-and-run` is the wrapper launchd runs:

```
~/.estate/bin/load-gate-and-run /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 ~/.estate/bin/estate-runtime-sync
```

* the gate missing: run the command anyway (fail open: a missing gate must never disable
  the fleet) and record `no-gate`.
* the gate refusing: record the refusal **with the command it refused** in
  `~/.estate/logs/load-gate-skips.log` and exit **0**, so launchd keeps its cadence
  instead of retrying a skipped job every few seconds.

**A skip is not evidence that the job ran.** The wrapper exits 0 on a skip, so launchd
reports "last exit code = 0" for a job that never executed. That is why the refusals are
counted separately, by the truth predicate `runtime.starved`, which reads the persisted
state and the refusal log and fails when the estate's own convergence is being refused.

The launchd job itself is versioned here too:
`launchd/ai.estate.runtime-sync.plist.tmpl`, rendered by `bin/idp-install-launchd` (never
committed rendered; `LAW 46`). It keeps `RunAtLoad`, `StartInterval 300`, the wrapper, the
Python 3.12 runtime, and the log paths of the installed job.

## Starvation is loud, and the gate is never bypassed

Measured 2026-10-31, with a one-minute load of 403.7 against a limit of 12: the runtime
sync had not completed for 100 minutes, 19 of its runs were refused, and every gate in the
estate was green. The gate is not weakened to fix that, and the refusal is not turned into
a way around it: the predicate reports the refusal, the truth board carries it, and the
only repair is a box that can take the work.

The load gate is the **only** way into the runtime sync. Nothing in the estate stages the
runtime tree around it, and nothing may.

## Proving it

```
pytest tests/test_load_gate.py            # known-bad and known-good, deterministically
pytest tests/test_estate_truth.py          # the starvation predicate
bin/idp-install-launchd --check            # the template renders and lints; nothing loaded
```

The gate resolves `sysctl` through `PATH`, so the tests put a shim ahead of the real one:
the host's own load never enters the verdict.

## A note on `bin/idp-script-compiles`

`bin/idp-script-compiles` grades scripts that live in `bin/` and falls back to `--help`
when a script has no probe mode. The gate has no probe mode, and it does not need one:
every reference to the grader in this repository is a comment, a docstring, catalog
metadata, or the grader's own source. No hook, workflow or script invokes it on the gate
today, so the byte-identical gate is safe. If that ever changes, the gate gains a probe
mode **without changing a byte of its decision logic**.

## What this gate is not

It is not a load shedder. It does not kill processes, and it must never be used to make
the number smaller by terminating work that belongs to someone else. It is a door: while
the box is drowning, the estate waits.
