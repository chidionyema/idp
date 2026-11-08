#!/usr/bin/env bash
# disk-cleanup -- free the data volume by deleting ONLY regenerable package-manager caches.
#
# bin/idp-disk-guard measures and advises, and deletes nothing by design; this is the executor its
# advice points at. Default is a dry run: every target with its measured size. apply=true deletes
# the allow-list below and nothing else, then proves it: each target must be gone, and the free
# space before/after is measured, not estimated.
#
# Allow-list (all rebuilt on the next install/build, at the cost of a download):
#   yarn berry cache, go build cache, pip cache, Homebrew download cache, npm cache + npx, uv cache,
#   and every Cargo target/ dir in the idp main checkout (a target/ beside a Cargo.toml that cargo
#   stamped with CACHEDIR.TAG or .rustc_info.json -- `cargo clean`, nothing else). Measured
#   2026-09-27: 3967M of target/ against 1.1G free, the one grower the caches above did not cover.
#   Other agents' worktrees (siblings, /tmp, .claude/worktrees) are never searched: their build
#   output is their workload, and deleting it forces a rebuild on someone mid-task.
# only_below_mb=N: apply only while free space is under N MB, so a schedule can run this hourly
# without re-downloading healthy caches (scheduler/schedule.yml passes bin/idp-disk-guard's floor).
# Opt-in: trash=true empties ~/.Trash -- the user's, so never by default.
# Never touched, only reported: ~/.cache/estate-tools (live tooling: litellm venv, whisper, flux,
# helm), ~/Documents, sibling repo worktrees (other agents'), app caches.
# Under a CRITICAL floor (CRIT_MB, default 10240M free) the toolchain tier below also reclaims
# ~/.ollama/models, old ~/.nvm/versions/node/*, old ~/.rustup/toolchains/* and old
# ~/.local/share/claude/versions/*: toolchains, re-installed on demand. It also REPACKS the
# estate's own git clone (git gc -- the same objects, one packed file) and reclaims the build
# tools' package caches (~/.cargo/registry, ~/go/pkg/mod): re-fetched on demand. See
# "the critical tier".
# Chrome's code-sign clones (beside $TMPDIR, in X/): only those no process holds open.
# Under the floor, the log ends with WHERE the space is (largest dirs, big files, system spots),
# measured, not a fixed list -- see "where the space is" below.
#
# THE TARGET (DISK_CLEANUP_TARGET_MB, 2026-10-28). The cleaner used to have no goal: it deleted
# an allow-list and reported what was left, and the caller had to decide whether that was enough.
# The estate's executor has one hard number -- MIN_FREE_MB in mcp/plugins/estate_executor.py --
# and it REFUSES to start a job below it ("the volume has 424 MB free, under this door's 1500 MB
# floor"). So the cleaner is given that same number as a goal: keep reclaiming until the volume
# has at least this much free. 0 = no target (the old behaviour: one pass, then report).
# When a target is set and not reached, the run ends with a ranked "blocked by" table: each thing
# that stands in the way, measured, with the reason it was kept.
#
# THE MODE (DISK_CLEANUP_INCREMENTAL=1). The resident guardian's mode: ONE small bounded step --
# no discovery walk of HOME, no worktree walk, no docker probe, no scan. Every step is
# idempotent, so a step that did not finish is simply the next step's work. This is the shape the
# founder asked for: "more optimal than once massive cleanup that times out etc".
#
# Exit: 0 ok, 3 a target that should be gone is not (verify failed), 4 the time budget ran out
# before every phase ran (run it again), 5 another run holds the lock and did the work instead
# (nothing done here -- 0 would say the disk is clear), 1 refused.
set -uo pipefail
export PATH="/opt/local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
APPLY="${1:-false}"; TRASH="${2:-false}"; ONLY_BELOW_MB="${3:-0}"; WORKTREES="${4:-false}"
# A BOUND THE WORK CAN ACTUALLY FIT (2026-10-25). The door that runs this (the estate executor)
# kills any command at CEILING_SEC=100, and the disk intents are run through it. Measured
# 2026-10-25: `disk-free` was SIGTERMed at the ceiling with no output at all -- the run had
# reached the critical tier and the report never printed, so the agent that asked for space
# learned nothing and the free-space number it needed was in a log it never saw. The work here is
# not one unit: docker prune+fstrim, a worktree walk with archives, a git gc, an lsof, a du of
# HOME. A caller that must finish inside a door says how long it has, and each phase either runs
# inside what is left or is skipped BY NAME with the seconds it was denied. Nothing is deleted
# whose phase could not also report it, and a resumed call picks up what was skipped (every phase
# is idempotent: it finds nothing to do the second time).
#
#   $5 seconds  0 (default) = unbounded, so the launchd tick and a human run are unchanged
#   DISK_CLEANUP_PHASES  comma list, or `all` (default): caches,docker,worktrees,temp,clones,critical,scan
#
# Exit 4 = the budget ran out before every phase ran; run it again to continue.
BUDGET="${5:-0}"
TARGET_MB="${DISK_CLEANUP_TARGET_MB:-0}"
INCREMENTAL="${DISK_CLEANUP_INCREMENTAL:-0}"
# The phases. The guardian's mode runs two of them: the caches (fast, always safe) and the
# critical tier (the toolchains, which is where the volume's weight actually is). The others are
# deliberately not in it -- a worktree walk is another agent's checkout, and a docker probe
# against an engine that is not answering costs more than it returns.
if [ -n "${DISK_CLEANUP_PHASES:-}" ]; then
  PHASES="$DISK_CLEANUP_PHASES"
elif [ "$INCREMENTAL" = 1 ]; then
  PHASES="caches,critical,temp"
else
  PHASES="all"
fi
T_START=$(date +%s)
budget_hit=0
# The machine contract: exactly one RESULT line per run, whatever happened to the run. Measured
# 2026-10-28: a step that ran past the door's ceiling was killed and printed nothing, so the
# guardian could not tell a step that freed nothing from a step that was killed before it could
# say. The EXIT trap prints the line for every way a run ends other than the ordinary one, and
# the TERM trap is what makes the executor's own kill produce a line instead of a silence.
mode=full; before_mb=0; after_mb=0; met=n/a; RESULT_PRINTED=0
result_line() {
  [ "$RESULT_PRINTED" = 1 ] && return 0
  RESULT_PRINTED=1
  echo "RESULT mode=$mode free_before_mb=$before_mb free_after_mb=$after_mb target_mb=$TARGET_MB met=$met freed_mb=$((after_mb - before_mb))"
}
# remaining: whole seconds left of BUDGET, or a large number when unbounded (so every `-lt` test
# below reads the same way whether a bound was given or not).
remaining() {
  if [ "$BUDGET" = 0 ]; then echo 1000000; return; fi
  local r=$((BUDGET - ($(date +%s) - T_START)))
  [ "$r" -gt 0 ] && echo "$r" || echo 0
}
# phase_is_wanted NAME -> 0 when this run should do it at all
phase_is_wanted() {
  # The subject is ",$PHASES,": an empty PHASES is ",," (two commas), so the empty case is ",,".
  # It was `","` -- one comma -- which can never match a two-comma subject, so an empty
  # DISK_CLEANUP_PHASES skipped every phase instead of running all of them.
  case ",$PHASES," in *,all,*|,,) return 0;; *",$1,"*) return 0;; esac
  echo "  SKIP   $1  (not in DISK_CLEANUP_PHASES=$PHASES)"
  return 1
}
# phase_gate NAME MIN_SECONDS -> 0 when there is room for it; else says so and marks the run short.
phase_gate() {
  phase_is_wanted "$1" || return 1
  local left; left=$(remaining)
  if [ "$left" -lt "$2" ]; then
    echo "  SKIP   $1  ${left}s left of a ${BUDGET}s budget, under the ${2}s this phase needs: run again"
    budget_hit=1; return 1
  fi
  return 0
}
VOL="${DISK_GUARD_PATH:-/System/Volumes/Data}"   # the writable volume, as bin/idp-disk-guard
RUST_ROOTS="${DISK_CLEANUP_RUST_ROOTS:-$HOME/Documents/code/idp}"
WT_REPOS="${DISK_CLEANUP_WT_REPOS:-$HOME/Documents/code/idp}"
WT_IDLE_MIN="${DISK_CLEANUP_WT_IDLE_MIN:-120}"
WT_FRESH_MIN="${DISK_CLEANUP_WT_FRESH_MIN:-60}"
WT_STALE_MIN="${DISK_CLEANUP_WT_STALE_MIN:-4320}"
WT_ARCHIVE_MAX_MB="${DISK_CLEANUP_WT_ARCHIVE_MAX_MB:-64}"
WT_QUARANTINE_DAYS="${DISK_CLEANUP_WT_QUARANTINE_DAYS:-30}"
QUAR="${DISK_CLEANUP_QUARANTINE:-$HOME/.estate/quarantine/worktrees}"
TMP_ROOT="${DISK_CLEANUP_TMP_ROOT-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null)}"
TMP_IDLE_MIN="${DISK_CLEANUP_TMP_IDLE_MIN:-360}"
CLONE_FRESH_MIN="${DISK_CLEANUP_CLONE_FRESH_MIN:-60}"
SCAN_EVERY_MIN="${DISK_CLEANUP_SCAN_EVERY_MIN:-60}"
SCAN_TOP="${DISK_CLEANUP_SCAN_TOP:-15}"
BIG_FILE_MB="${DISK_CLEANUP_BIG_FILE_MB:-200}"
T_SCAN="${DISK_CLEANUP_SCAN_TIMEOUT:-300}"
# One system spot may not outlive the run's door: du of /System/Volumes/Update took 118s here
# (measured 2026-10-26, no-budget dry run: 118 of 125 total seconds), so a legacy no-budget call
# could be killed by the 100s door mid-scan. BLIND beats a door kill.
T_SPOTS="${DISK_CLEANUP_SPOTS_TIMEOUT:-45}"
SYSTEM_SPOTS="${DISK_CLEANUP_SYSTEM_SPOTS-/System/Volumes/Update /private/var/vm}"
SCAN_FILE="${DISK_CLEANUP_SCAN_FILE:-$HOME/.estate/disk-cleanup.last-scan}"
CRIT_MB="${DISK_CLEANUP_CRIT_MB:-10240}"   # free-space floor under which the toolchain tier runs
# How long ONE delete may run. A delete of several GB outlasts a door's ceiling, so it is cut
# short here and resumed by the next step (rm -rf of what is left continues where it stopped).
DELETE_S="${DISK_CLEANUP_DELETE_S:-30}"
# The estate's own git clone: repacked under the floor, never deleted (git gc keeps every
# reachable object). Space-separated; each path is resolved, so a symlinked clone is done once.
GIT_REPOS="${DISK_CLEANUP_GIT_REPOS:-$HOME/.estate/graph/estate-graph}"
REPACK_MIN_KB="${DISK_CLEANUP_REPACK_MIN_KB:-65536}"  # below this much loose object, git gc is not worth the IO
T_REPACK="${DISK_CLEANUP_GIT_TIMEOUT:-300}"          # git gc is bounded: a wedged repo must not hang the tick
CARGO_REGISTRY="${DISK_CLEANUP_CARGO_REGISTRY:-$HOME/.cargo/registry}"
GO_MODCACHE="${DISK_CLEANUP_GO_MODCACHE:-${GOPATH:-$HOME/go}/pkg/mod}"
# THE ESTATE'S OWN EXECUTABLE SURFACE (2026-10-28). The places where a name means "the estate
# runs this". A mention in docs/ is a note about the estate; a mention here is the estate running
# it. The installed runtime tree is the authority: it is what the doors actually execute.
RUNTIME_TREE="${DISK_CLEANUP_RUNTIME_TREE:-$HOME/.estate/runtime/idp}"
SURFACE_DIRS="${DISK_CLEANUP_SURFACE_DIRS:-$RUNTIME_TREE/bin $RUNTIME_TREE/launchd $RUNTIME_TREE/tests $RUNTIME_TREE/.github $RUNTIME_TREE/platform $RUNTIME_TREE/mcp $RUNTIME_TREE/sovereign $HOME/.estate/libexec $HOME/.estate/bin $HOME/Library/LaunchAgents}"
# The global npm packages the estate runs, by name or by scope. Everything else inside a node
# version the estate keeps is reclaimable (`npm i -g <name>` brings it back). The scopes are the
# estate's own: @anthropic-ai/claude-code and @earendil-works/pi-coding-agent are installed by
# .github/workflows/agent-sandbox.yml, @openai and cline are the estate's agent lanes, and
# @playwright/cli and puppeteer-core are what the browser skills drive.
NPM_GLOBAL_KEEP="${DISK_CLEANUP_NPM_GLOBAL_KEEP:-npm yarn corepack pnpm typescript ts-node @earendil-works @anthropic-ai @openai @playwright cline pi-subagents puppeteer-core}"
# The estate's tool cache is the estate's OWN TOOLING (the gate's python, kyverno, helm,
# kustomize, kubeconform, flux, conftest, temporal, sops, the router's venv, the voice models,
# the bus). It is reported, never reclaimed: see the critical tier, section 8.
TOOL_CACHE="${DISK_CLEANUP_TOOL_CACHE:-$HOME/.cache/estate-tools}"
# The process patterns the critical tier's guards ask about ("is a cargo/rustc/go/git-gc
# running?"). They are read from the environment, with today's patterns as the DEFAULTS, so a
# TEST can point them at a name no process can have. The guard is machine-wide (pgrep -f), so a
# test that asserts the RECLAIM branch fails whenever anything else on the machine is building
# -- including this file's own guard test, whose fake `cargo` is alive while the estate's
# runner runs the file in parallel. Measured 2026-10-26: 1 failed, 53 passed on origin/main.
# DISK_CLEANUP_BUILDING is the same kind of seam, and it was there first.
CARGO_PROC_DEFAULT='(^|/)(cargo|rustc)( |$)'
GO_PROC_DEFAULT='(^|/)go (build|test|run|vet|mod|install|get|work|list|env)'
GIT_BUSY_DEFAULT='git (gc|repack|pack-objects)'
OLLAMA_PROC_DEFAULT='ollama'
CARGO_PROC="${DISK_CLEANUP_CARGO_PROC:-$CARGO_PROC_DEFAULT}"
GO_PROC="${DISK_CLEANUP_GO_PROC:-$GO_PROC_DEFAULT}"
GIT_BUSY="${DISK_CLEANUP_GIT_BUSY:-$GIT_BUSY_DEFAULT}"
OLLAMA_PROC="${DISK_CLEANUP_OLLAMA_PROC:-$OLLAMA_PROC_DEFAULT}"
# A pattern the machine cannot read is worse than no pattern at all: pgrep would answer
# "nothing is running" and the tier would delete a cache a build may be writing into. So an
# unreadable pattern REFUSES the run instead of disarming the guard.
for v in CARGO_PROC GO_PROC GIT_BUSY OLLAMA_PROC; do
  printf '%s\n' "${!v}" | grep -E "${!v}" >/dev/null 2>&1
  [ $? -le 1 ] || { echo "REFUSED DISK_CLEANUP_$v is not a pattern the machine can read"; exit 1; }
done
[ -n "${HOME:-}" ] && [ "$HOME" != / ] || { echo "REFUSED HOME is unset or /"; exit 1; }
case "$APPLY" in True|true) APPLY=1;; *) APPLY=0;; esac
# INCREMENTAL comes from a door as the word "true" (the intent's bool shape), and from the
# guardian as the number 1. Both mean the same thing, so both are accepted: a door that passed
# "true" and was not understood would silently run the FULL sweep (a du of HOME and a walk of
# every worktree) inside the guardian's step.
case "$INCREMENTAL" in True|true|1) INCREMENTAL=1;; *) INCREMENTAL=0;; esac
case "$TRASH" in True|true) TRASH=1;; *) TRASH=0;; esac
case "$WORKTREES" in True|true) WORKTREES=1;; *) WORKTREES=0;; esac
for v in WT_IDLE_MIN WT_FRESH_MIN WT_STALE_MIN WT_ARCHIVE_MAX_MB WT_QUARANTINE_DAYS TMP_IDLE_MIN \
         CLONE_FRESH_MIN SCAN_EVERY_MIN SCAN_TOP BIG_FILE_MB T_SCAN CRIT_MB REPACK_MIN_KB T_REPACK \
         T_SPOTS BUDGET; do
  case "${!v}" in ''|*[!0-9]*) echo "REFUSED DISK_CLEANUP_$v=${!v} is not a number"; exit 1;; esac
done
case "$ONLY_BELOW_MB" in ''|*[!0-9]*) echo "REFUSED only_below_mb=$ONLY_BELOW_MB is not a number"; exit 1;; esac
# $TMPDIR, resolved (lsof and git report /private/var/...): only a per-user temp dir or a test's.
if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ]; then
  TMP_ROOT=$(cd "$TMP_ROOT" && pwd -P)
  case "$TMP_ROOT" in /private/var/folders/?*|/private/tmp/?*|/tmp/?*|"$HOME"/?*) ;; *) TMP_ROOT=;; esac
else TMP_ROOT=; fi
# Chrome's code-sign clones live beside $TMPDIR: <per-user>/T is the temp dir, <per-user>/X holds
# them. No $TMPDIR (a test sets it empty), no clones -- so no test ever reaches the real ones.
CLONES="${DISK_CLEANUP_CHROME_CLONES-${TMP_ROOT:+${TMP_ROOT%/T}/X/com.google.Chrome.code_sign_clone}}"

free_k() { df -k "$VOL" 2>/dev/null | awk 'NR==2 {print $4}'; }
# A bounded call: after $1 seconds its whole process group is killed (exit 142). The group, not
# the pid: a child left alive keeps the $(...) pipe open and the caller waits anyway (the test with
# a hung `image prune` proved it). /usr/bin/perl ships with macOS; `timeout` and `flock` do not,
# and a launchd job's PATH cannot be assumed to find coreutils.
tmo() {
  # NOT `shift`: the perl below takes the timeout off @ARGV as its own first argument, so the
  # shell must hand it over intact. Measured 2026-10-25: shifting here made perl treat the command
  # name as the timeout and exec the first real argument (exit 127, no output) -- one line of
  # cleanup that silently disarmed every bounded call in this script.
  local t="$1"
  # UNDER A BUDGET NO SINGLE COMMAND OUTLIVES IT (2026-10-25). The phase gates decide whether a
  # phase STARTS; they do not stop one that started with 40s left from taking 90. Measured: a
  # disk-free run with budget 78 was killed by the door at 95s inside a phase, so it neither
  # finished nor printed the budget line that tells the operator to run it again -- the exact
  # failure the budget exists to prevent. So every bounded call is capped at what is left, minus
  # a small reserve for the phase to report what it did.
  if [ "${BUDGET:-0}" != 0 ]; then
    local left; left=$(( $(remaining) - 2 ))
    [ "$left" -lt 2 ] && left=2
    [ "$left" -lt "$t" ] && t="$left"
  fi
  [ "$t" -lt 1 ] && t=1
  /usr/bin/perl -e '
    my $t = shift; my $pid = fork; exit 127 unless defined $pid;
    if ($pid == 0) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{ALRM} = sub { kill "TERM", -$pid; sleep 1; kill "KILL", -$pid; waitpid($pid, 0); exit 142 };
    alarm $t; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@"
}
# One run at a time: a slow Docker prune must not stack a second run on the next 5-minute tick.
LOCK="${DISK_CLEANUP_LOCK:-$HOME/.estate/disk-cleanup.lock}"
mkdir -p "$(dirname "$LOCK")"
if ! mkdir "$LOCK" 2>/dev/null; then
  holder=$(cat "$LOCK/pid" 2>/dev/null || echo)
  holder_start=$(cat "$LOCK/start" 2>/dev/null || echo)
  # A STALE LOCK MUST NOT CLOSE THE DOOR, AND A LIVE ONE MUST NOT BE IGNORED (2026-10-28).
  # The pid in the lock is not proof that the holder is alive: a pid that the kernel RECYCLED
  # onto an unrelated process keeps `kill -0` happy forever, and the estate's door stayed shut
  # ("another disk-cleanup is running", exit 5) while the volume sat under the executor's floor.
  # The lock therefore records the holder's START TIME next to its pid: a pid that is alive but
  # whose start time no longer matches was recycled, and the lock is stale. The start time is
  # the proof, not the pid, and the comparison is exact.
  # A lock with no recorded start time (an older run, or one written by hand) is HELD while its
  # pid lives. That is the conservative answer: a check that cannot be made must never be the
  # reason a live agent's worktree is deleted.
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    if [ -n "$holder_start" ]; then
      live_start=$(ps -p "$holder" -o lstart= 2>/dev/null | sed 's/^ *//; s/ *$//')
      if [ -n "$live_start" ] && [ "$live_start" != "$holder_start" ]; then holder=""; fi
    fi
  else
    holder=""
  fi
  if [ -n "$holder" ]; then
    # NOT 0 (2026-10-25): measured through the disk-free door, a second call answered "nothing done"
    # and the door's verdict printed "every phase ran" -- a caller read a clear disk it never
    # touched. 5 is a distinct status so the verdict can say whose work it is.
    # The free space is in the line because this is not a failure: it is another run doing the
    # work, and a caller that asked for space needs the number either way.
    _fk=$(free_k 2>/dev/null); _fk=${_fk:-0}
    echo "ok      another disk-cleanup (pid $holder) is running: nothing done here ($(( _fk / 1024 ))M free on $VOL)"; exit 5; fi
  rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || { echo "ok      lost the lock race: nothing done here"; exit 5; }
fi
echo $$ >"$LOCK/pid"
# The start time goes in beside the pid: it is what makes a recycled pid detectable.
ps -p $$ -o lstart= 2>/dev/null | sed 's/^ *//; s/ *$//' >"$LOCK/start"
trap 'rm -rf "$LOCK"; result_line' EXIT
trap 'rm -rf "$LOCK"; result_line; exit 143' TERM
size_m() {
  [ -e "$1" ] || { echo 0; return; }
  # Through tmo, so a du of a multi-GB cache or worktree is bounded by the budget as well: this
  # function is called once per target and once per candidate worktree, and an unbounded du here
  # is what ate a 78s budget before the phase gates could help (2026-10-25).
  # The bound is the second argument when given: the ranked table walks whole trees and needs a
  # shorter leash than a single target does (2026-10-28).
  local bound="${2:-20}" k
  k=$(tmo "$bound" du -sk "$1" 2>/dev/null | awk '{print $1}')
  [ -n "$k" ] && echo $((k / 1024)) || echo 0
}

# name | path | process that must not be mid-write into it
# (patterns match the tool's entry point, not any path containing its name: /opt/homebrew/bin/*
# would otherwise make every process "brew")
TARGETS="yarn-cache|$HOME/.yarn/berry/cache|yarn-[0-9.]+\.c?js|bin/yarn( |$)
go-build|$HOME/Library/Caches/go-build|go (build|test|install|run|vet) 
pip-cache|$HOME/Library/Caches/pip|pip3? (install|download|wheel)|-m pip 
homebrew-cache|$HOME/Library/Caches/Homebrew|Homebrew/brew\.rb|bin/brew( |$)
npm-cache|$HOME/.npm/_cacache|npm-cli\.js|bin/npm( |$)
npx-cache|$HOME/.npm/_npx|npx-cli\.js|bin/npx( |$)
uv-cache|$HOME/.cache/uv|(^|/)uv( |$)"
# Cargo target/ dirs: found, not listed, because every checkout and worktree grows its own.
# -prune keeps find out of target/, node_modules, .git and agent worktrees; the Cargo.toml + cargo's own stamp
# is what separates a build dir from any other directory that happens to be called target.
# The find is BOUNDED (T_FIND, default 25s): measured 2026-10-25 on the founder's laptop, a walk of
# ~/Documents (an iCloud-synced folder) had not finished when the door SIGTERMed the whole run at
# 100s, so every phase after it -- the caches, docker, the tier -- never ran and the run said
# nothing. A discovery step that cannot finish is BLIND for that one target family, not a reason to
# lose the rest of the run.
T_FIND="${DISK_CLEANUP_FIND_TIMEOUT:-25}"
# The guardian's mode does not walk the estate's checkouts: a find of ~/Documents (a FileProvider
# folder) took more than 25s on this laptop, and it finds build output, not the weight that is
# actually on the volume.
if [ "$INCREMENTAL" = 1 ]; then
  found=""; find_rc=0
else
  found=$(tmo "$T_FIND" find $RUST_ROOTS -maxdepth 6 \( -name node_modules -o -name .git -o -path '*/.claude/worktrees' \) -prune \
         -o -type d -name target -prune -print 2>/dev/null); find_rc=$?
fi
[ "$find_rc" = 142 ] && echo "  BLIND  rust-target  the find of $RUST_ROOTS did not finish in ${T_FIND}s: no Cargo target/ dirs this run"
while IFS= read -r t; do
  [ -f "${t%/target}/Cargo.toml" ] || continue
  [ -f "$t/CACHEDIR.TAG" ] || [ -f "$t/.rustc_info.json" ] || continue
  TARGETS="$TARGETS
rust-target|$t|(^|/)(cargo|rustc)( |$)"
done <<EOF
$found
EOF
[ "$TRASH" = 1 ] && TARGETS="$TARGETS
trash|$HOME/.Trash|Finder-empty"

before=$(free_k)
[ -n "$before" ] || { echo "BLIND cannot read free space on $VOL"; exit 1; }
if [ "$APPLY" = 1 ] && [ "$ONLY_BELOW_MB" -gt 0 ] && [ "$((before / 1024))" -ge "$ONLY_BELOW_MB" ]; then
  echo "ok $((before / 1024))M free on $VOL, not under only_below_mb=${ONLY_BELOW_MB}: nothing deleted"
  exit 0
fi
echo "free before: $((before / 1024))M on $VOL ($([ "$APPLY" = 1 ] && echo apply || echo dry-run))"

fails=0; total=0
caches_on=0; phase_gate caches 5 && caches_on=1
while IFS='|' read -r name path proc; do
  [ "$caches_on" = 1 ] || break
  case "$path" in "$HOME"/?*|/private/tmp/?*|/tmp/?*) ;; *) echo "REFUSED $name: $path is not under HOME or /tmp"; exit 1;; esac
  m=$(size_m "$path"); total=$((total + m))
  if [ ! -e "$path" ] || [ "$m" = 0 ]; then echo "  -      $name  absent/empty  $path"; continue; fi
  if [ "$APPLY" = 0 ]; then echo "  would  $name  ${m}M  $path"; continue; fi
  if pgrep -f "$proc" >/dev/null 2>&1 && [ "$proc" != Finder-empty ]; then
    echo "  SKIP   $name  ${m}M  a '$proc' process is running and may be writing into it"; continue; fi
  if [ "$name" = trash ]; then
    tmo "$(remaining)" find "$path" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null
  else
    tmo "$(remaining)" rm -rf "$path"
  fi
  left=$(size_m "$path")
  if [ "$left" -le 1 ]; then echo "  freed  $name  ${m}M"
  else echo "  !! $name still holds ${left}M after delete: $path"; fails=$((fails + 1)); fi
done <<EOF
$TARGETS
EOF

echo "allow-list total: ${total}M"

# Docker (Rancher Desktop). Measured 2026-09-30: the VM disk file held 7.9G on the host while
# `docker system df` showed 1.85G of unused images and 2.39G of build cache; pruning alone freed
# nothing on the host, because the VM's ext4 keeps the blocks until they are trimmed. Prune, then
# fstrim /mnt/data: the file dropped to 2.4G and the host gained 5.0G.
# Images: dangling only (`image prune -f`). `--filter until=` compares an image's CREATION time,
# so an old base image pulled a minute ago for a queued build would be deleted under it (review,
# idp-57, 2026-09-30). Build cache: unused for 24h. A running build of any kind skips the block.
# Every call is bounded (a wedged VM must not hang disk-watch) and a failed call counts in `fails`.
DOCKER="$HOME/.rd/bin/docker"; RDCTL="$HOME/.rd/bin/rdctl"
T_INFO="${DISK_CLEANUP_DOCKER_INFO_TIMEOUT:-20}"; T_STEP="${DISK_CLEANUP_DOCKER_TIMEOUT:-300}"
BUILDING="${DISK_CLEANUP_BUILDING:-docker(-buildx)? (buildx )?(build|bake)|docker[ -]compose( .*)? (build|up .*--build)}"
# under a budget, no single docker call may outlive it: prune-then-fstrim is only useful as a pair,
# so the pair gets what is left rather than each step asking for its own 300s.
if [ "$BUDGET" != 0 ]; then
  _left=$(remaining); _cap=$(( _left > 12 ? (_left - 4) / 3 : 4 ))
  [ "$_cap" -lt "$T_STEP" ] && T_STEP="$_cap"
  [ "$T_INFO" -gt "$_cap" ] && T_INFO="$_cap"
fi
# THE TARGET, AS A TEST (2026-10-28). 0 when the goal is met, so every reclaim family can stop
# the moment the volume is back above it. Reclaiming past the goal is disruption nobody asked
# for. With no goal (TARGET_MB=0) the target is never met, so every family runs and the
# reclaim is not silently truncated.
target_met() {
  [ "$TARGET_MB" -gt 0 ] || return 1
  local f; f=$(( $(free_k) / 1024 ))
  [ "$f" -ge "$TARGET_MB" ]
}

# ONE ROW OF THE "BLOCKED BY" TABLE (2026-10-28): a thing that was measured, and the reason it
# was not reclaimed. A target-driven cleaner that cannot say what stands in its way is just a
# cleaner that runs.
blocked_row() {  # PATH REASON
  local p=$1 why=$2 m
  [ -e "$p" ] || return 0
  # 10s per row, not the default 20: the table has seven rows and a walk that does not finish
  # is a row that says BLIND rather than a number nobody measured.
  m=$(size_m "$p" 10)
  if [ "$m" = 0 ]; then echo "    BLIND  $p  ($why)"; else echo "    ${m}M  $p  ($why)"; fi
}

# THE CRITICAL TIER. Measured 2026-10-24 on the founder's laptop: the volume sat at 7.7Gi free
# (92% used) with every allow-list target empty, because the growers were never on it --
# ~/.nvm/versions/node 2570M, ~/.rustup/toolchains 2659M, ~/.local/share/claude/versions 545M
# (three superseded builds) and ~/.ollama/models 3.5G before the founder killed the laptop's
# ollama on 2026-09-10 ("no i killed ollama because machine is slow"). The allow-list deletes
# CACHES; these are the same kind of thing one level up: a toolchain, re-installed on demand.
#
# The same day, later: the volume was back under the floor at 8725M free and the tier above had
# nothing left to give -- the ollama weights were gone, one node version and one rustup
# toolchain remained, and the claude builds were one. The growers that were left were the
# estate's own: the graph clone's loose git objects (3.05 GiB, repacked, not deleted) and the
# build tools' package caches (~/.cargo/registry 1081M, ~/go/pkg/mod 774M, both re-fetched on
# demand). A safeguard that cannot reach a healthy disk is a safeguard that stays armed and
# does nothing, so the tier grew those families too -- each with the same evidence and the same
# way back.
#
# It runs only under a critical floor (CRIT_MB, default 10240M free -- 10G on a 113Gi volume,
# which is macOS's own 10% headroom advice; a 4000M floor would not have fired on this machine,
# whose free space was 7885M) and only with apply=true. Under the floor the alternative is a
# machine that cannot write (bin/idp-disk-guard: "writes fail in ways that read as unrelated
# faults"), and the founder's order is "we must never be in trouble". Above the floor every one
# of these is listed and nothing is touched.
#
# KEPT, per target, and why:
#   - the newest of a family: the one a command with no pin resolves to;
#   - a version the estate's own runtime names (~/.estate/libexec/*, platform/estate/libexec/*):
#     pi and cline run node out of a pinned path, and deleting it breaks them mid-task;
#   - anything a running process holds open (one lsof listing, the same one the Chrome-clone
#     pass uses): a file open under it is a file in use;
#   - rustup's own default toolchain, and any ollama server that is running;
#   - a cargo/rustc or a go build that is running, and a git gc/repack already in flight:
#     those are writing into what they would reclaim.
# Everything else goes, and every line says how to get it back.
crit_held=""
crit_reclaim() {  # NAME PATH HOW-TO-GET-IT-BACK
  local name=$1 path=$2 regen=$3 m left rc
  # An rm -rf of several GB cannot be undone mid-way, so under a budget it is only started when
  # there is room to finish and report: a half-deleted node version is a broken node version.
  # The size the caller already measured (one du per root, not one per candidate). A caller that
  # does not have one gets it measured here.
  m="${4:-}"
  [ -n "$m" ] || m=$(size_m "$path")
  if [ "$(remaining)" -lt 10 ]; then
    echo "  SKIP   $name  ${m}M  $path  ($(remaining)s left of a ${BUDGET}s budget: run again)"
    budget_hit=1; return 0
  fi
  if [ "$APPLY" = 0 ]; then echo "  would  $name  ${m}M  $path  ($regen)"; return 0; fi
  # A delete is BOUNDED and RESUMABLE (2026-10-28). `rm -rf` of several GB outlasts a door's
  # ceiling: measured 2026-10-28, the 100s door SIGTERMed a 1.7G delete mid-way (exit 124) and
  # the run reported nothing at all. rm of what is left continues where it stopped, so a bounded
  # delete is not a failure -- it is work still owed (exit 4), and the resident guardian carries
  # it into its next step on its own.
  tmo "$DELETE_S" rm -rf "$path" >/dev/null 2>&1; rc=$?
  if [ "$rc" = 142 ]; then
    echo "  step   $name  ${m}M  $path  (the delete is still going: the next step continues it)"
    budget_hit=1; return 0
  fi
  left=$(size_m "$path")
  if [ "$left" -le 1 ]; then echo "  freed  $name  ${m}M  $path  ($regen)"
  else echo "  !! $name still holds ${left}M after delete: $path"; fails=$((fails + 1)); fi
}
crit_in_use() {  # 0 when a process holds a file open under $1
  printf '%s\n' "$crit_held" | awk -v w="$1" 'index($0, w"/")==1 || $0==w {f=1} END{exit !f}'
}
# A REPACK is not a delete: git gc rewrites the same objects into one pack file and keeps every
# reachable one (git's own guarantee). Only unreachable objects older than gc.pruneExpire (two
# weeks by default) are pruned. Measured before and after, so the line states what it freed.
crit_repack() {  # NAME REPO
  local name=$1 repo=$2 before_m after_m loose_before loose_after out rc
  loose_before=$(git -C "$repo" count-objects -v 2>/dev/null | awk '$1=="size:"{print $2}')
  case "$loose_before" in ''|*[!0-9]*) loose_before=0;; esac
  before_m=$(size_m "$repo/.git")
  out=$(tmo "$T_REPACK" git -C "$repo" gc --quiet 2>&1); rc=$?
  loose_after=$(git -C "$repo" count-objects -v 2>/dev/null | awk '$1=="size:"{print $2}')
  case "$loose_after" in ''|*[!0-9]*) loose_after=0;; esac
  after_m=$(size_m "$repo/.git")
  if [ "$rc" -ne 0 ]; then
    echo "  !! $name  git gc did not finish (exit $rc): $(printf '%s' "$out" | tail -1)"
    fails=$((fails + 1)); return 0
  fi
  if [ "$loose_after" -ge "$loose_before" ]; then
    echo "  keep   $name  ${after_m}M  $repo/.git  (git gc left ${loose_after}K of loose objects)"; return 0
  fi
  echo "  freed  $name  $(((loose_before - loose_after) / 1024))M of loose objects  $repo/.git  (${before_m}M -> ${after_m}M on disk; git gc: the same objects, one packed file)"
}
crit_pinned_nodes() {  # the node versions the estate's own runtime names
  local d
  for d in "$HOME/.estate/libexec" "$RUST_ROOTS/platform/estate/libexec"; do
    [ -d "$d" ] || continue
    grep -hoa '\.nvm/versions/node/[A-Za-z0-9._-]*' "$d"/* 2>/dev/null
  done | sed 's|.*/||' | sort -u
}
crit_tier() {
  local free_mb=$1 v name m newest pinned default keep held rc
  echo "critical tier: ${free_mb}M free on $VOL is under CRIT_MB=${CRIT_MB}M -- the toolchains below are re-installed on demand"
  held=$(tmo 60 lsof -nPw -Fn 2>/dev/null); rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "  BLIND  critical-tier  lsof could not answer (exit $rc): everything kept"; fails=$((fails + 1)); return 0
  fi
  crit_held=$(printf '%s\n' "$held" | sed -n 's/^n//p')

  # 1. ollama's weights. The founder killed the laptop's ollama on 2026-09-10; if a server is
  #    running now, someone is serving from these and they stay.
  if [ -d "$HOME/.ollama/models" ]; then
    if pgrep -x "$OLLAMA_PROC" >/dev/null 2>&1; then
      echo "  keep   ollama-models  $(size_m "$HOME/.ollama/models")M  $HOME/.ollama/models  (an ollama server is running)"
    else
      crit_reclaim ollama-models "$HOME/.ollama/models" "ollama pull <model>"
    fi
  fi

  # 2. node versions under nvm.
  if [ -d "$HOME/.nvm/versions/node" ]; then
    newest=$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1)
    pinned=$(crit_pinned_nodes)
    if [ -z "$newest" ]; then
      echo "  keep   node-version  all  (no version could be ordered: nothing is removed)"
    else
      for v in "$HOME/.nvm/versions/node"/*; do
        [ -d "$v" ] || continue
        name=${v##*/}
        m=$(size_m "$v")
        if [ "$name" = "$newest" ]; then echo "  keep   node-version  ${m}M  $v  (the newest installed)"; continue; fi
        if [ -n "$pinned" ] && printf '%s\n' "$pinned" | grep -qx "$name"; then
          echo "  keep   node-version  ${m}M  $v  (the estate's runtime names it)"; continue; fi
        if crit_in_use "$v"; then echo "  keep   node-version  ${m}M  $v  (a process holds it open)"; continue; fi
        crit_reclaim node-version "$v" "nvm install $name"
      done
    fi
  fi

  # 2b. estate-unused GLOBAL npm packages inside a node version the estate keeps.
  #     Measured 2026-10-28: ~/.nvm/versions/node/v22.15.1 held 3083M and 1702M of it was ONE
  #     package -- `promptfoo` -- that nothing in the estate ran (one line in a docs/epics file).
  #     The node RUNTIME is protected above: the version the estate's own code names is kept. The
  #     PACKAGES inside a kept version were on no list at all, so nothing ever reclaimed them,
  #     and 1.7G sat on a 113Gi volume that the executor's floor refuses to work on. A package
  #     goes only when all four hold:
  #       1. it is not on the estate's keep-list (the CLIs the estate runs: npm, yarn, corepack,
  #          pnpm, typescript, the pi/cline/codex packages);
  #       2. no running process holds a file open under it;
  #       3. nothing in the estate's OWN executable surface names it (see SURFACE_DIRS): a
  #          mention in docs/ is a note about the estate, not the estate running it;
  #       4. its directory is a direct child of a node version's lib/node_modules, or one level
  #          deeper for a scoped package (@scope/name).
  #     ONE MEASUREMENT FOR THE WHOLE ROOT (2026-10-28). The sizes come from ONE
  #     `du -sk -d 2` per root: it walks the filesystem once and prints every child (and every
  #     grandchild, for a scoped package) with its size. The old shape called du once per
  #     candidate -- twenty walks of the same 1.8G of small files, for the same numbers, which
  #     is what made the hot path slow enough to time out. The reference set is ONE grep for
  #     every candidate, cached (below). Nothing here re-measures what it already knows.
  npm_globals() {
    local nmroot kb path base scope full ver names_file refs rc m key cache pkgs="" tmp_refs
    for nmroot in "$HOME/.nvm/versions/node"/*/lib/node_modules; do
      [ -d "$nmroot" ] || continue
      pkgs="$pkgs$(du -k -d 2 "$nmroot" 2>/dev/null | awk -v root="$nmroot" -F'\t' '
        { kb=$1; path=$2; n=split(path, parts, "/"); base=parts[n];
          rn=split(root, rparts, "/"); depth=n-rn;
          if (depth==1) { if (base !~ /^@/) print kb "\t" path; }
          else if (depth==2) { if (parts[n-1] ~ /^@/) print kb "\t" path; } }')
"
    done
    [ -n "$pkgs" ] || return 0
    names_file=$(mktemp "${TMPDIR:-/tmp}/npmnames.XXXXXX") || return 0
    # NO EMPTY PATTERN IN THE NAMES FILE (measured 2026-10-28): $pkgs already ends in a newline,
    # so `printf '%s\n'` added a second one and the first line of the names file was EMPTY. An
    # empty grep pattern matches at EVERY position, and with -o that prints nothing at all --
    # so the surface scan returned an empty reference set, every package looked unreferenced, and
    # the tier deleted packages the estate's own runtime names. The list is now printed without
    # a trailing newline and the names file is filtered, so no empty pattern can reach grep.
    printf '%s' "$pkgs" | awk -F'\t' 'NF>=2 { path=$2; n=split(path,parts,"/"); base=parts[n];
      if (base == "") next; sc=parts[n-1]; print base; if (sc ~ /^@/) print sc }' |
      grep -v '^$' | sort -u >"$names_file"
    if [ ! -s "$names_file" ]; then
      echo "  BLIND  npm-global  no package names were measured: every package kept"
      rm -f "$names_file"; return 0
    fi
    # The surface scan is CACHED (2026-10-28). The estate's own surface changes when the
    # runtime syncs, not every twenty seconds; re-grepping the whole runtime tree on every tick
    # was the second half of the hot path's cost. The key is the installed runtime's identity:
    # its git HEAD when it is a checkout, and the mtime of ~/.estate/libexec, which is where a
    # door's helper lands. A surface that cannot be read keeps every package.
    cache="$HOME/.estate/disk-cleanup.surface"
    key="$(git -C "$RUNTIME_TREE" rev-parse --short HEAD 2>/dev/null || echo none)-$(stat -f %m "$HOME/.estate/libexec" 2>/dev/null || echo 0)"
    if [ -f "$cache.refs" ] && [ "$(cat "$cache.key" 2>/dev/null)" = "$key" ]; then
      refs=$(cat "$cache.refs")
    else
      # THE SCAN READS THE RUNTIME TREE WITH GIT (measured 2026-10-28). The runtime tree is a
      # git checkout, and `git grep` reads it in 0.2s where a recursive grep took 30s and timed
      # out -- the volume was 99% full, and every plain read of the tree paid for that. A BLIND
      # scan keeps every package, so the cost was silently the loss of the whole tier. One
      # `git grep -l` per package name says whether the estate names it; the directories OUTSIDE
      # the checkout (the installed libexec, the estate's bin, the launch agents) are small and
      # are read the ordinary way.
      refs=""
      if git -C "$RUNTIME_TREE" rev-parse --git-dir >/dev/null 2>&1; then
        while IFS= read -r nm; do
          [ -n "$nm" ] || continue
          if git -C "$RUNTIME_TREE" grep -lF -- "$nm" -- . >/dev/null 2>&1; then
            refs="$refs$nm
"
          fi
        done <"$names_file"
      else
        # A runtime tree that is not a checkout is read the ordinary way, inside the same
        # bound. If that read cannot finish, the tier is BLIND and keeps every package: a
        # surface that cannot be read must never decide that the estate uses nothing.
        tmp_refs=$(mktemp "${TMPDIR:-/tmp}/npmrefs.XXXXXX") || tmp_refs=""
        if [ -n "$tmp_refs" ]; then
          tmo 20 grep -rhoFf "$names_file" $SURFACE_DIRS >"$tmp_refs" 2>/dev/null
          rc=$?
          if [ "$rc" = 142 ]; then
            echo "  BLIND  npm-global  the surface scan did not finish in 20s: every package kept"
            rm -f "$tmp_refs" "$names_file"
            return 0
          fi
          refs=$(sort -u <"$tmp_refs")
          rm -f "$tmp_refs"
        fi
      fi
      outside=$(tmo 10 grep -rhoFf "$names_file" "$HOME/.estate/libexec" "$HOME/.estate/bin" "$HOME/Library/LaunchAgents" 2>/dev/null)
      refs=$(printf '%s\n%s\n' "$refs" "$outside" | sort -u)
      mkdir -p "$(dirname "$cache")" 2>/dev/null
      printf '%s\n' "$refs" >"$cache.refs" 2>/dev/null
      printf '%s\n' "$key" >"$cache.key" 2>/dev/null
    fi
    rm -f "$names_file"
    while IFS=$'\t' read -r kb path; do
      [ -n "$path" ] || continue
      if target_met; then
        echo "  note   npm-global  the target (${TARGET_MB}M free) is met: the remaining packages are kept"
        break
      fi
      m=$(( kb / 1024 ))
      base=${path##*/}
      scope=${path%/*}; scope=${scope##*/}
      full=$base
      case "$scope" in @*) full="$scope/$base";; esac
      ver=${path%/lib/node_modules/*}; ver=${ver##*/}
      case " $NPM_GLOBAL_KEEP " in
        *" $base "*) echo "  keep   npm-global  ${m}M  $path  (on the estate's keep-list)"; continue;;
        *" $scope "*) echo "  keep   npm-global  ${m}M  $path  (on the estate's keep-list: $scope)"; continue;;
      esac
      if crit_in_use "$path"; then echo "  keep   npm-global  ${m}M  $path  (a process holds it open)"; continue; fi
      if printf '%s\n' "$refs" | grep -qxF "$base" || printf '%s\n' "$refs" | grep -qxF "$scope"; then
        echo "  keep   npm-global  ${m}M  $path  (the estate's own runtime names it)"; continue; fi
      if [ "$m" -lt 20 ]; then echo "  -      npm-global  ${m}M  $path  (too small to be worth a step)"; continue; fi
      crit_reclaim npm-global "$path" "nvm exec $ver npm i -g $full" "$m"
    done <<EOF
$pkgs
EOF
  }
  npm_globals

  # 3. rustup toolchains.
  if [ -d "$HOME/.rustup/toolchains" ]; then
    default=$(sed -n 's/^default_toolchain = "\(.*\)"/\1/p' "$HOME/.rustup/settings.toml" 2>/dev/null | head -1)
    for v in "$HOME/.rustup/toolchains"/*; do
      [ -d "$v" ] || continue
      name=${v##*/}
      m=$(size_m "$v")
      keep=0
      if [ -n "$default" ]; then
        case "$name" in "$default"|"$default"-*) keep=1;; esac
      fi
      if [ "$keep" = 1 ]; then echo "  keep   rust-toolchain  ${m}M  $v  (rustup's default toolchain)"; continue; fi
      if crit_in_use "$v"; then echo "  keep   rust-toolchain  ${m}M  $v  (a process holds it open)"; continue; fi
      crit_reclaim rust-toolchain "$v" "rustup toolchain install $name"
    done
  fi

  # 4. superseded claude-code builds. ONE du for the whole directory: these are three files, and
  #    asking du once per file is asking the filesystem the same question three times.
    # ONE du for the whole directory: these are three files, and asking du once per file is
    # asking the filesystem the same question three times. `du -a` is REQUIRED: on BSD du (macOS)
    # a plain `du -d 1` lists only DIRECTORIES, and -a is mutually exclusive with -d, so the
    # measured files (2.1.307, 2.1.308, 2.1.309) never appeared in the table and the tier could
    # not fire. `du -k -a` lists the files; the awk keeps only the direct children.
    if [ -d "$HOME/.local/share/claude/versions" ]; then
      newest=$(ls -1 "$HOME/.local/share/claude/versions" 2>/dev/null | sort -V | tail -1)
      du -k -a "$HOME/.local/share/claude/versions" 2>/dev/null |
      awk -F'\t' -v root="$HOME/.local/share/claude/versions" '
        { d=$2; sub("^" root "/", "", d); if (d != "" && d !~ "/") print $1 "\t" $2 }' |
    while IFS=$'\t' read -r kb v; do
      [ -e "$v" ] || continue
      # A claude build is a FILE, not a directory (measured 2026-10-28: ~/.local/share/claude/
      # versions holds 2.1.307, 2.1.308 and 2.1.309 as regular files of ~273M each). This test
      # asked for a directory, so the tier skipped all three and 546M of superseded builds was
      # unreachable -- the rule was there, and it could never fire.
      name=${v##*/}
      m=$(( kb / 1024 ))
      if target_met; then
        echo "  note   claude-version  the target (${TARGET_MB}M free) is met: the remaining builds are kept"
        break
      fi
      if [ -n "$newest" ] && [ "$name" = "$newest" ]; then
        echo "  keep   claude-version  ${m}M  $v  (the newest installed)"; continue; fi
      if crit_in_use "$v"; then echo "  keep   claude-version  ${m}M  $v  (a process holds it open)"; continue; fi
      crit_reclaim claude-version "$v" "claude's updater re-downloads it" "$m"
    done
  fi

  # 5. the estate's own git clone: loose objects, repacked. Measured 2026-10-24 on the founder's
  #    laptop: ~/.estate/graph/estate-graph held 5415 loose objects = 3.05 GiB while its pack held
  #    11 MiB -- every session transcript the router drained into it was written as a loose
  #    object and never repacked. `git fsck --unreachable` found none: all 8340 objects are
  #    reachable, so this is not garbage, it is the same content stored as 5415 files instead of
  #    one pack. `git gc` repacks it: no reachable object is lost, and only unreachable objects
  #    older than gc.pruneExpire (two weeks by default) are pruned. This is the one place the
  #    tier rewrites rather than deletes, and it is why it is measured before and after.
  for repo in $GIT_REPOS; do
    [ -d "$repo/.git" ] || continue
    repo=$(cd "$repo" 2>/dev/null && pwd -P) || continue
    [ -n "$repo" ] || continue
    loose=$(git -C "$repo" count-objects -v 2>/dev/null | awk '$1=="size:"{print $2}')
    case "$loose" in ''|*[!0-9]*) loose=0;; esac
    if [ "$loose" -lt "$REPACK_MIN_KB" ]; then
      echo "  keep   git-repack  $((loose / 1024))M  $repo  (only ${loose}K of loose objects)"; continue
    fi
    if pgrep -f "$GIT_BUSY" >/dev/null 2>&1; then
      echo "  keep   git-repack  $((loose / 1024))M  $repo  (a git gc/repack is already running)"; continue
    fi
    if crit_in_use "$repo/.git"; then
      echo "  keep   git-repack  $((loose / 1024))M  $repo  (a process holds it open)"; continue
    fi
    if [ "$APPLY" = 0 ]; then
      echo "  would  git-repack  $((loose / 1024))M  $repo/.git  (git gc: the same objects, one packed file)"; continue
    fi
    crit_repack git-repack "$repo"
  done

  # 6. cargo's registry: the crates it downloaded. Measured 2026-10-24: ~/.cargo/registry held
  #    1081M (src 1018M, index 59M, cache 4M). `cargo fetch` re-downloads and re-extracts all of
  #    it, so it is a download cache one level up from the build caches the allow-list deletes.
  #    A cargo or rustc process running means a build may be writing into it: it stays.
  if [ -d "$CARGO_REGISTRY" ]; then
    if pgrep -f "$CARGO_PROC" >/dev/null 2>&1; then
      echo "  keep   cargo-registry  $(size_m "$CARGO_REGISTRY")M  $CARGO_REGISTRY  (a cargo/rustc process is running)"
    elif crit_in_use "$CARGO_REGISTRY"; then
      echo "  keep   cargo-registry  $(size_m "$CARGO_REGISTRY")M  $CARGO_REGISTRY  (a process holds it open)"
    else
      crit_reclaim cargo-registry "$CARGO_REGISTRY" "cargo fetch"
    fi
  fi

  # 7. the Go module cache: the modules it downloaded. Measured 2026-10-24: ~/go/pkg/mod held
  #    774M (golang.org 341M, github.com 222M, the download cache 212M). `go mod download`
  #    re-fetches every one of them.
  if [ -d "$GO_MODCACHE" ]; then
    if pgrep -f "$GO_PROC" >/dev/null 2>&1; then
      echo "  keep   go-modcache  $(size_m "$GO_MODCACHE")M  $GO_MODCACHE  (a go build is running)"
    elif crit_in_use "$GO_MODCACHE"; then
      echo "  keep   go-modcache  $(size_m "$GO_MODCACHE")M  $GO_MODCACHE  (a process holds it open)"
    else
      crit_reclaim go-modcache "$GO_MODCACHE" "go mod download"
    fi
  fi

  # 8. THE ESTATE'S TOOL CACHE IS NOT A RECLAIM TIER (measured 2026-10-28; the tier was REMOVED).
  #    It looked like 2210M of regenerable tooling: py312-venv 654M, kyverno 257M, temporal
  #    153M, flux 76M, conftest 62M, helm 59M, kustomize 15M, kubeconform 14M, yamllint-venv
  #    11M, nsvee-venv 23M, wheelhouse 3M -- the rest LIVE (litellm-venv 555M, sherpa-models
  #    211M, sops 52M, bin 45M, nats-server 19M, voice-talk 11M).
  #    The cleaner deleted the regenerable half, and the estate's own gate then reported
  #    "helm or kyverno CLI not installed" and ran its tests against a missing python
  #    (~/.cache/estate-tools/py312-venv). Every one of those binaries IS the estate's
  #    workflow: bin/idp-ci needs kyverno, helm, kustomize, kubeconform, flux, conftest and
  #    py312-venv, and the sovereign session door needs temporal. Reclaiming a tool the
  #    estate's own doors use is not reclaiming; it is an outage with a download attached.
  #    A tier that can only delete the estate's own tooling is a tier that must not exist,
  #    so it is gone. The weight is reclaimed where it is genuinely reclaimable: the caches
  #    above, the uv cache, the Go module cache, the npm globals nothing names, and the
  #    superseded claude builds.
  if [ -d "$TOOL_CACHE" ]; then
    echo "  keep   estate-tool  $(size_m "$TOOL_CACHE")M  $TOOL_CACHE  (the estate's own tooling: the gate, the doors and the router need it)"
  fi
}

now_mb=$(( $(free_k) / 1024 ))
# The tier fires on the space as it stands now, after the caches, the worktrees and the Chrome
# clones above have had their turn: a floor that was crossed by them is no longer a floor.
# 2026-10-28: it also fires when a TARGET was set and not met. CRIT_MB is the estate's own
# emergency line; the target is the caller's goal, and the two are not the same number.
crit_wanted=0
[ "$CRIT_MB" -gt 0 ] && [ "$now_mb" -lt "$CRIT_MB" ] && crit_wanted=1
[ "$TARGET_MB" -gt 0 ] && [ "$now_mb" -lt "$TARGET_MB" ] && crit_wanted=1
# The gate: the tier needs room to finish a delete and report it. In the guardian's mode the
# step is small and bounded, so the gate is smaller.
crit_min="${DISK_CLEANUP_CRIT_MIN_S:-25}"
[ "$INCREMENTAL" = 1 ] && crit_min=8
if [ "$crit_wanted" = 1 ] && phase_gate critical "$crit_min"; then
  crit_tier "$now_mb"
fi
docker_on=0; phase_gate docker 12 && docker_on=1
if [ "$docker_on" = 1 ] && [ -x "$DOCKER" ] && [ -x "$RDCTL" ] && tmo "$T_INFO" "$DOCKER" --context rancher-desktop info >/dev/null 2>&1; then
  if [ "$APPLY" = 0 ]; then
    echo "  would  docker  $(tmo 30 "$DOCKER" --context rancher-desktop system df --format '{{.Type}} {{.Reclaimable}}' 2>/dev/null | tr '\n' ';')  then fstrim"
  elif pgrep -f "$BUILDING" >/dev/null 2>&1; then
    echo "  SKIP   docker  an image build is running"
  else
    d0=$(free_k)
    for step in "image prune -f" "builder prune -af --filter until=24h"; do
      # $step is one of the two fixed argument lists above; it is split on purpose.
      # shellcheck disable=SC2086
      if ! out=$(tmo "$T_STEP" "$DOCKER" --context rancher-desktop $step 2>&1); then
        echo "  !! docker $step failed or timed out: ${out:0:200}"; fails=$((fails + 1)); fi
    done
    if ! out=$(tmo "$T_STEP" "$RDCTL" shell sudo fstrim /mnt/data 2>&1); then
      echo "  !! docker fstrim failed or timed out: ${out:0:200}"; fails=$((fails + 1)); fi
    echo "  freed  docker  $((($(free_k) - d0) / 1024))M on the host (prune + fstrim, measured)"
  fi
elif [ "$docker_on" = 1 ] && [ -x "$DOCKER" ]; then
  echo "  -      docker  engine not answering within ${T_INFO}s: skipped"
fi

# Settled worktrees (worktrees=true). Measured 2026-09-27: 0M of caches left to free while ~9G sat
# in agent worktrees, each new one 260-560M, and the volume hit 160M free. A worktree is only a
# checkout: its branch and commits live in the shared repository and survive `git worktree
# remove`, so `git worktree add <path> <branch>` brings it back. It is removed only when ALL hold:
#   - no modified, staged or untracked file (git status), and no ignored file outside the
#     rebuildable set below (an ignored .env or notes file is someone's, and stays);
#   - every commit reachable from a branch, tag or remote ref (the branch itself counts: removing
#     the checkout leaves the branch and all its commits in the repository);
#   - not locked; no process has its working directory inside it (a live session or server);
#   - its index, HEAD and reflog untouched for WT_IDLE_MIN minutes (default 6h);
#   - and, merged to origin/main or not, not created or touched in the last WT_FRESH_MIN (60m): a
#     fresh `worktree add` of origin/main is clean, merged and has no process in it yet (agent
#     shells do not keep their cwd there), and was removed minutes after it was made (2026-10-14,
#     idp-wt-kyv, twice, mid-fetch).
# Leftovers are archived, not a reason to keep the checkout. Measured 2026-10-14: the volume at
# 323M free while ~24 worktrees (~6.6G) were all kept, most for 0-4M of logs/, estate.db or
# .estate/ state, or for a change nobody had touched in days. So a worktree that passes every check
# above except these has them saved under $QUAR/<utc>-<name>/ first, then is removed with --force:
#   - ignored files outside the rebuildable set -> ignored.tgz (unless one was written in the
#     last WT_IDLE_MIN: a live server's log or db);
#   - uncommitted or untracked work, only once the git dir AND every changed file are untouched
#     for WT_STALE_MIN (3 days) -> work.patch (git diff --binary HEAD) + untracked.tgz;
#   - a detached HEAD's own commits, after the same 3 days -> refs/estate/kept/<utc>-<name>.
# An archive over WT_ARCHIVE_MAX_MB (64M) is dropped and the worktree kept. The quarantine and its
# refs are deleted after WT_QUARANTINE_DAYS (30). Otherwise removal is `git worktree remove`
# WITHOUT --force, so git re-checks cleanliness itself, except when the only changes are
# rebuildable output (then --force, once; a lock still refuses). No process is signalled and
# nothing outside the worktree directory and the quarantine is touched.
REBUILDABLE='(^|/)(node_modules|target|dist|dist-types|build|__pycache__|\.pytest_cache|\.ruff_cache|\.mypy_cache|\.venv|venv|\.tox|coverage|\.coverage|\.turbo|\.next|\.cache|htmlcov)(/|$)|\.pyc$|\.tsbuildinfo$'
# recent_in MIN DIR < paths relative to DIR: is any of them (or anything under one) newer than MIN?
recent_in() {
  local min=$1 dir=$2 p
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    [ -n "$(find "$dir/${p%/}" -mmin -"$min" -print 2>/dev/null | head -1)" ] && return 0
  done
  return 1
}
GITDIR_FILES='index
HEAD
logs/HEAD'
# Prints the reason to keep the worktree; nothing to remove it; "~<kinds>" to archive the
# leftovers named by <kinds> (work, ignored, commits) and then remove it.
unsettled() {
  local repo=$1 wt=$2 out gd work ign salvage=
  out=$(git -C "$wt" status --porcelain --ignored=matching 2>/dev/null) || { echo "git status failed"; return; }
  # A change confined to rebuildable output (a branch cut before target/ was untracked, then
  # cargo-cleaned: 1669 " D .../target/..." lines) is build output, not work.
  work=$(printf '%s\n' "$out" | grep -v '^!! ' | cut -c4- | grep -Ev "$REBUILDABLE")
  ign=$(printf '%s\n' "$out" | sed -n 's/^!! //p' | grep -Ev "$REBUILDABLE")
  # Every commit must stay reachable from a ref once the checkout is gone. A branch keeps its own
  # commits (pushed or not, squash-merged or not); a detached HEAD's commits must be on a branch,
  # tag or remote, or `git gc` would eventually take them.
  out=$(git -C "$wt" rev-list -n1 HEAD --not --branches --tags --remotes 2>/dev/null) || { echo "git rev-list failed"; return; }
  git -C "$wt" rev-parse -q --verify HEAD >/dev/null || { echo "commits reachable only from this checkout's HEAD"; return; }
  gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null) || { echo "no git dir"; return; }
  [ -n "$work" ] && salvage="$salvage work"
  [ -n "$out" ] && salvage="$salvage commits"
  if [ -n "$salvage" ] && { printf '%s\n' "$GITDIR_FILES" | recent_in "$WT_STALE_MIN" "$gd" ||
       printf '%s\n' "$work" | sed 's/.* -> //' | recent_in "$WT_STALE_MIN" "$wt"; }; then
    if [ -n "$work" ]; then echo "uncommitted or untracked files"; else echo "commits reachable only from this checkout's HEAD"; fi
    return
  fi
  [ -n "$ign" ] && salvage="$salvage ignored"
  if git -C "$repo" worktree list --porcelain | awk -v w="$wt" '$1=="worktree"{c=($2==w)} c&&$1=="locked"{f=1} END{exit !f}'; then
    echo "locked"; return; fi
  # lsof reports resolved paths (/private/tmp), git the path it was given (/tmp): compare both.
  if [ "$CWDS_BLIND" = 1 ]; then
    echo "the busy check was blind: the cwd listing did not complete, so this worktree is kept"; return; fi
  if printf '%s\n' "$CWDS" | awk -v w="$wt" -v r="$(cd "$wt" && pwd -P)" \
       'index($0, w"/")==1 || $0==w || index($0, r"/")==1 || $0==r {f=1} END{exit !f}'; then
    echo "a process is working inside it"; return; fi
  if [ "$WT_FRESH_MIN" -gt 0 ] && printf '%s\n' "$GITDIR_FILES" | recent_in "$WT_FRESH_MIN" "$gd"; then
    echo "created or used in the last ${WT_FRESH_MIN}m"; return; fi
  # A checkout whose HEAD is already in origin/main holds nothing that is not on main: past the
  # fresh floor it needs no idle wait (the wait only guards work in progress, and there is none).
  if ! git -C "$wt" merge-base --is-ancestor HEAD origin/main 2>/dev/null &&
     [ "$WT_IDLE_MIN" -gt 0 ] && printf '%s\n' "$GITDIR_FILES" | recent_in "$WT_IDLE_MIN" "$gd"; then
    echo "used in the last ${WT_IDLE_MIN}m"; return; fi
  if [ -n "$ign" ] && [ "$WT_IDLE_MIN" -gt 0 ] && printf '%s\n' "$ign" | recent_in "$WT_IDLE_MIN" "$wt"; then
    echo "ignored files that are not build output, written in the last ${WT_IDLE_MIN}m"; return; fi
  [ -z "$salvage" ] || echo "~${salvage# }"
}
# archive REPO WT KINDS: save the leftovers, print where; non-zero (and nothing left behind) when
# a step fails or the archive is over the cap.
archive() {
  local repo=$1 wt=$2 kinds=" $3 " q out list
  q="$QUAR/$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$wt")"
  mkdir -p "$q" && chmod 700 "$QUAR" "$q" || { echo "cannot create $q"; return 1; }
  { echo "$wt"; git -C "$wt" branch --show-current; git -C "$wt" rev-parse HEAD; } >"$q/origin"
  out=$(git -C "$wt" status --porcelain --ignored=matching)
  case "$kinds" in *" work "*)
    git -C "$wt" diff --binary HEAD >"$q/work.patch" || { rm -rf "$q"; echo "git diff failed"; return 1; }
    list=$(printf '%s\n' "$out" | sed -n 's/^?? //p' | grep -Ev "$REBUILDABLE")
    if [ -n "$list" ] && ! printf '%s\n' "$list" | tar -czf "$q/untracked.tgz" -C "$wt" -T - 2>/dev/null; then
      rm -rf "$q"; echo "tar of untracked files failed"; return 1; fi;;
  esac
  case "$kinds" in *" ignored "*)
    list=$(printf '%s\n' "$out" | sed -n 's/^!! //p' | grep -Ev "$REBUILDABLE")
    if ! printf '%s\n' "$list" | tar -czf "$q/ignored.tgz" -C "$wt" -T - 2>/dev/null; then
      rm -rf "$q"; echo "tar of ignored files failed"; return 1; fi;;
  esac
  if [ "$(size_m "$q")" -gt "$WT_ARCHIVE_MAX_MB" ]; then
    out=$(size_m "$q"); rm -rf "$q"; echo "${out}M of leftovers, over the ${WT_ARCHIVE_MAX_MB}M archive cap"; return 1; fi
  case "$kinds" in *" commits "*)
    git -C "$repo" update-ref "refs/estate/kept/$(basename "$q")" "$(git -C "$wt" rev-parse HEAD)" ||
      { rm -rf "$q"; echo "update-ref failed"; return 1; };;
  esac
  echo "$q"
}
if [ "$WORKTREES" = 1 ] && phase_gate worktrees 15; then
  # `git status` refreshes and rewrites the index when it can, which would reset the very idle
  # clock read above: every run would keep the worktree it looked at.
  export GIT_OPTIONAL_LOCKS=0
  # A BLIND BUSY-CHECK MUST NOT DELETE A LIVE WORKTREE (2026-10-28). `lsof -a -d cwd` walks
  # every open file on the machine; on a loaded machine it takes longer than the bound, the
  # listing comes back TRUNCATED, and a worktree with an agent's working directory inside it
  # looks idle. The worktree test that proves this failed under load exactly that way, and the
  # consequence in production is an agent's checkout vanishing under it. So the listing's exit
  # status is read: the timeout (142) or an empty listing means the check could not be made,
  # and a check that could not be made keeps every worktree.
  cwds_rc=0
  cwf=$(mktemp "${TMPDIR:-/tmp}/cwds.XXXXXX" 2>/dev/null || echo)
  CWDS=""
  if [ -n "${DISK_CLEANUP_CWDS_FILE:-}" ]; then
    # A SEAM (2026-10-28): the listing comes from a file instead of a live lsof. It makes the
    # busy check deterministic for a test, and it lets a caller that already holds a listing
    # hand it over instead of paying for another walk of every open file on the machine.
    CWDS=$(sed -n 's/^n//p' "$DISK_CLEANUP_CWDS_FILE" 2>/dev/null)
    [ -s "$DISK_CLEANUP_CWDS_FILE" ] || cwds_rc=1
  elif [ -n "$cwf" ]; then
    tmo 20 lsof -a -d cwd -Fn >"$cwf" 2>/dev/null || cwds_rc=$?
    CWDS=$(sed -n 's/^n//p' "$cwf")
    rm -f "$cwf"
  else
    cwds_rc=1
  fi
  CWDS_BLIND=0
  if [ "$cwds_rc" -ne 0 ] || [ -z "$CWDS" ]; then CWDS_BLIND=1; fi
  [ "$CWDS_BLIND" = 1 ] && echo "  note   worktrees  the busy check is blind (the cwd listing rc=$cwds_rc): no worktree is removed on a guess"
  # A CLAIMED WORKTREE IS NEVER REMOVED (2026-10-25). Measured 2026-10-24: the governed
  # disk-cleanup intent (worktrees=true) removed a live agent's worktree at
  # ~/.estate/worktrees/deps-zod-mlflow while that agent was working in it -- the checkout is
  # disposable, so the cleaner judged it settled, and the agent's working directory vanished under
  # it and every job it then ran failed. The cleaner asks git; a claim is a GitHub comment. So the
  # estate's own focus register decides: platform/estate/libexec/claimed-worktrees.py prints the
  # worktrees a live claim covers (a `Claim: owner/repo#N` trailer in the branch's commits and N
  # live in the register). A worktree on that list is kept, with the reason printed, whatever else
  # the checks below say -- a claim is a stronger signal than an idle clock.
  CLAIMED=$(tmo 20 python3 "$(dirname "$0")/claimed-worktrees.py" $WT_REPOS 2>/dev/null)
  [ -n "$CLAIMED" ] && echo "  keep   worktrees  $(printf '%s\n' "$CLAIMED" | wc -l | tr -d ' ') claimed by a live claim"
  if [ "$APPLY" = 1 ] && [ -d "$QUAR" ]; then
    find "$QUAR" -mindepth 1 -maxdepth 1 -type d -mtime +"$WT_QUARANTINE_DAYS" 2>/dev/null | while IFS= read -r q; do
      for repo in $WT_REPOS; do git -C "$repo" update-ref -d "refs/estate/kept/${q##*/}" 2>/dev/null; done
      rm -rf "$q" && echo "  freed  quarantine  ${q##*/}  (over ${WT_QUARANTINE_DAYS}d)"
    done
  fi
  for repo in $WT_REPOS; do
    # Said, not skipped: under a launchd job that macOS will not let into ~/Documents (TCC), both
    # checks fail, and a silent `continue` read as "nothing to free" on every tick (2026-10-14).
    [ -d "$repo" ] || { echo "  BLIND  worktrees  cannot see $repo"; fails=$((fails + 1)); continue; }
    main=$(git -C "$repo" rev-parse --show-toplevel 2>&1) || {
      echo "  BLIND  worktrees  cannot read $repo: ${main:0:120}"; fails=$((fails + 1)); continue; }
    # The list is taken once, into a variable, and the walk runs in THIS shell -- not
    # `git ... | sed | while`. Measured 2026-10-25: as a pipeline, the walk sometimes never
    # returned after printing its last worktree (`disk-free` sat at 100s with the whole worktree
    # phase's output already on screen), because the loop waits for EOF from a git process that
    # has finished talking but has not exited in a worktree it just stat'ed. Two other things were
    # wrong with the pipeline too: `break` and `budget_hit=1` set inside it died in the subshell,
    # so a budget stop there was invisible to the exit status. A variable fixes all three.
    wts=$(tmo 15 git -C "$repo" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p')
    while IFS= read -r wt; do
      [ "$wt" = "$main" ] && continue
      [ -d "$wt" ] || continue
      # the walk costs a size_m and a status per worktree, so under a budget it stops cleanly
      # between worktrees instead of being killed inside one.
      if [ "$(remaining)" -lt 6 ]; then
        echo "  SKIP   worktree  $(remaining)s left of a ${BUDGET}s budget: stopped before $wt, run again"
        break
      fi
      under=
      case "$wt" in "$HOME"/?*|/private/tmp/?*|/tmp/?*) under=1;; esac
      if [ -n "$TMP_ROOT" ]; then case "$wt" in "$TMP_ROOT"/?*) under=1;; esac; fi
      if [ -z "$under" ]; then echo "  keep   worktree  $wt  (not under HOME, /tmp or \$TMPDIR)"; continue; fi
      claimed=$(printf '%s\n' "$CLAIMED" | awk -v w="$wt" -F'\t' '$1==w {print $2; exit}')
      if [ -n "$claimed" ]; then echo "  keep   worktree  $wt  ($claimed)"; continue; fi
      why=$(unsettled "$repo" "$wt")
      m=$(size_m "$wt")
      salvage=; case "$why" in "~"*) salvage=${why#\~}; why=;; esac
      if [ -n "$why" ]; then echo "  keep   worktree  ${m}M  $wt  ($why)"; continue; fi
      b=$(git -C "$wt" branch --show-current); b=${b:-detached $(git -C "$wt" rev-parse --short HEAD)}
      if [ "$APPLY" = 0 ]; then echo "  would  worktree  ${m}M  $wt  ($b${salvage:+; archive: $salvage}; restore: git worktree add $wt ${b#detached })"; continue; fi
      # A WORKTREE REMOVAL IS NOT INTERRUPTIBLE (2026-10-25): killing `git worktree remove` half way
      # leaves a directory git still lists and a checkout that is neither here nor there. So it
      # starts only with enough time to finish, and says so when it cannot -- the same rule this
      # script already applies to a toolchain rm -rf.
      if [ "$(remaining)" -lt 20 ]; then
        echo "  SKIP   worktree  ${m}M  $wt  ($(remaining)s left of a ${BUDGET}s budget, under the 20s a removal needs: run again)"
        budget_hit=1; continue
      fi
      kept=
      if [ -n "$salvage" ]; then
        kept=$(archive "$repo" "$wt" "$salvage") || { echo "  keep   worktree  ${m}M  $wt  (archive refused: $kept)"; continue; }
      fi
      # --force only when unsettled() found nothing but rebuildable output, or the leftovers are
      # archived; git still refuses a locked worktree (that needs --force twice).
      force=; { [ -n "$kept" ] || git -C "$wt" status --porcelain 2>/dev/null | grep -q .; } && force=--force
      if tmo "$(remaining)" git -C "$repo" worktree remove $force "$wt" >/dev/null 2>&1 && [ ! -e "$wt" ]; then
        echo "  freed  worktree  ${m}M  $wt  (restore: git worktree add $wt ${b#detached }${kept:+; leftovers ($salvage): $kept})"
      else
        echo "  !! worktree $wt: git refused to remove it"; fi
    done <<EOF
$wts
EOF
  done
fi

# Stale temp (worktrees=true). Measured 2026-10-14: 2.1G in the user's $TMPDIR older than 6h --
# go's go-build* dirs, mktemp -d / tempfile dirs, jest caches -- that nothing deletes (macOS clears
# it only at reboot). An entry goes when it is ours, has a tool's temp name, nothing under it was
# written in TMP_IDLE_MIN (6h), it holds no git checkout (the pass above judges those) and no
# process has a file open or its cwd under it. Only top-level entries of $TMPDIR, never $TMPDIR.
# The estate's own scratch shares $TMPDIR with everyone else's. Measured 2026-10-28 on this
# machine: idp-ci-site.<pid> -- 237MB of built mkdocs site, one directory per gate run, left
# behind by the runs the executor's 100s ceiling killed before their own rm could run; xfs-<hex>
# -- 2684 directories holding a node_modules archive.zip each, 997MB, written by a runaway in a
# single burst; pip-build-env-<hex> -- pip's build environments, 63MB in 10 of them. None of
# these is a checkout and none of them is a cache anything reads again; they are what fills the
# volume until the executor refuses every door but the cleaner's own.
TMP_NAMES='^(go-build[0-9]+|tmp\.[A-Za-z0-9]{6,}|tmp[a-z0-9_]{8}|jest_[a-z0-9]+|pytest-of-[A-Za-z0-9_-]+|idp-ci-site\.[0-9]+|xfs-[A-Za-z0-9]+|pip-build-env-[A-Za-z0-9_]+)$'
if [ -n "$TMP_ROOT" ] && phase_gate temp 8; then
  cands=$(tmo 15 find "$TMP_ROOT" -mindepth 1 -maxdepth 1 -user "$(id -u)" -mmin +"$TMP_IDLE_MIN" 2>/dev/null |
          while IFS= read -r p; do printf '%s\n' "${p##*/}" | grep -Eq "$TMP_NAMES" && printf '%s\n' "$p"; done)
  if [ -n "$cands" ]; then
    # ONE du for the whole candidate set, and the size rides along with the path. Measured
    # 2026-10-28: du per candidate cost 33ms and the set held 2684 directories -- 88s of an 78s
    # budget, so the tier never got to the deletions. One du over the set is 3.8s.
    sizef=$(mktemp "${TMPDIR:-/tmp}/tmpsz.XXXXXX" 2>/dev/null || echo)
    namesf=$(mktemp "${TMPDIR:-/tmp}/tmpnames.XXXXXX" 2>/dev/null || echo)
    freed_kb=0; freed_n=0
    if [ -n "$sizef" ] && [ -n "$namesf" ]; then
      # ONE list of names, NUL separated: the same list feeds the du and the find, so the two
      # measurements cannot disagree about which paths are candidates.
      printf '%s\n' "$cands" | tr '\n' '\0' > "$namesf"
      du_rc=0
      tmo 40 xargs -0 du -sk <"$namesf" >"$sizef.raw" 2>/dev/null || du_rc=$?
      if [ "$du_rc" != 0 ]; then
        echo "  BLIND  tmp  the size measurement did not finish (rc=$du_rc): only the candidates that were measured are reclaimed, the rest wait for the next cycle"
      fi
      awk '{p=$0; sub(/^[ \t]*[0-9]+[ \t]*/,"",p); print p "\t" $1}' "$sizef.raw" > "$sizef"
    else
      cands=""
    fi
    # ONE WALK ANSWERS EVERY CANDIDATE'S THREE QUESTIONS (2026-10-28). Measured on this machine:
    # the per-candidate form -- two finds and one scan of the whole open-file listing per
    # candidate -- is O(candidates x open-files), and with 2684 candidates and a whole-machine
    # lsof listing it ran past the door's own ceiling with nothing printed. The three facts are
    # now collected once: one find over $TMP_ROOT for everything written recently and every
    # .git under it, one lsof listing mapped to the top-level entry that holds the open file,
    # and the sizes above. The decision is one pass over the candidates with those three sets
    # already in memory.
    setf=$(mktemp "${TMPDIR:-/tmp}/tmpsets.XXXXXX" 2>/dev/null || echo)
    openf=$(mktemp "${TMPDIR:-/tmp}/open.XXXXXX" 2>/dev/null || echo)
    decf=$(mktemp "${TMPDIR:-/tmp}/tmpdec.XXXXXX" 2>/dev/null || echo)
    find_rc=0; open_rc=0
    if [ -n "$setf" ] && [ -n "$openf" ] && [ -n "$decf" ]; then
      # The walk covers the CANDIDATES, not $TMPDIR: a walk of the whole temp root reads every
      # directory in it -- including the estate's own pytest scratch, which is not a candidate
      # but is the biggest thing in there -- and the depth is measured from each candidate, so
      # a checkout or a fresh file three levels under a candidate is found exactly as before.
      # find takes its paths BEFORE its expression, so the paths are handed to it by a shell
      # that puts them first; 500 candidates per invocation keeps it to a handful of walks.
      tmo 25 xargs -0 -n 500 sh -c 'find "$@" -maxdepth 3 \( -name .git -o -mmin -'"$TMP_IDLE_MIN"' \) -print' sh \
        <"$namesf" >"$setf.raw" 2>/dev/null || find_rc=$?
      tmo 20 lsof -Fn >"$openf" 2>/dev/null || open_rc=$?
    else
      find_rc=1; open_rc=1
    fi
    # Each set holds the TOP-LEVEL entry under $TMP_ROOT, because that is the unit the loop
    # decides about. "G" is a git checkout, "R" was written recently, "O" has a file open.
    if [ "$find_rc" = 0 ] && [ "$open_rc" = 0 ]; then
      {
        awk -v root="$TMP_ROOT" '{p=$0; if (index(p, root"/")==1) p=substr(p, length(root)+2);
          split(p,a,"/"); top=root"/"a[1];
          if (a[length(a)]==".git") print "G\t" top; else print "R\t" top}' "$setf.raw"
        sed -n 's/^n//p' "$openf" | awk -v root="$TMP_ROOT" 'index($0, root"/")==1 {
          p=substr($0, length(root)+2); split(p,a,"/"); print "O\t" root"/"a[1]}'
      } | sort -u > "$setf"
      awk -F'\t' -v idle="$TMP_IDLE_MIN" '
        FILENAME==ARGV[1] { if ($1=="G") g[$2]=1; else if ($1=="R") r[$2]=1; else o[$2]=1; next }
        FILENAME==ARGV[2] { p=$1; k=$2;
          if (g[p]) print "keep\t" p "\t" k "\tholds a git checkout";
          else if (r[p]) print "keep\t" p "\t" k "\twritten in the last " idle "m";
          else if (o[p]) print "keep\t" p "\t" k "\ta process has a file open under it";
          else print "go\t" p "\t" k "\t" }
      ' "$setf" "$sizef" > "$decf"
    else
      # A BLIND LISTING KEEPS EVERY CANDIDATE (2026-10-28): the listing is what says "a process
      # has this open", and a check that could not be made must not be the reason something
      # another process is using gets deleted.
      echo "  keep   tmp  the open-file listing did not complete (open rc=$open_rc, find rc=$find_rc): no temp directory is deleted on a guess"
      : > "$decf"
    fi
    while IFS="$(printf '\t')" read -r act p k reason; do
      [ -n "$p" ] || continue
      # the step is bounded: a step that cannot finish inside the budget says so and leaves the
      # rest for the next cycle, instead of running past the door's own ceiling.
      if [ "$BUDGET" != 0 ] && [ "$(remaining)" -lt 5 ]; then
        echo "  SKIP   tmp  $(remaining)s left of a ${BUDGET}s budget: stopped before the rest of $TMP_ROOT, run again"
        budget_hit=1; break
      fi
      m=$((k / 1024))
      case "$act" in
        keep) echo "  keep   tmp  ${m}M  $p  ($reason)"; continue;;
        go) ;;
        *) continue;;
      esac
      if [ "$APPLY" = 0 ]; then echo "  would  tmp  ${m}M  $p"; continue; fi
      rm -rf "$p"
      if [ -e "$p" ]; then echo "  !! tmp $p still there after delete"; fails=$((fails + 1))
      else freed_kb=$((freed_kb + k)); freed_n=$((freed_n + 1)); fi
    done <"$decf"
    for f in "$sizef" "$sizef.raw" "$namesf" "$setf" "$setf.raw" "$openf" "$decf"; do
      [ -n "$f" ] && rm -f "$f"
    done
    if [ "$freed_n" -gt 0 ]; then
      echo "  freed  tmp  $((freed_kb / 1024))M in $freed_n directories under $TMP_ROOT"
    fi
  fi
fi

# Chrome code-sign clones. Measured 2026-10-19: 6.3G in three 2.1G clones of Chrome.app under
# $TMPDIR/../X/com.google.Chrome.code_sign_clone, one held by the running Chrome, two left by
# earlier launches -- the largest single thing on the volume this script could not see, while its
# log said every target was empty and the volume sat at 249M free. Chrome makes a fresh clone at
# launch and only ever opens its own, so a clone no process holds open is a leftover. Kept: any
# clone a process has open, any touched in the last CLONE_FRESH_MIN (a launch mid-copy), and all of
# them when lsof cannot answer (a guess is not a verdict).
#
# One listing of every open file, filtered by path here, never `lsof +D`: +D stats each file under
# the tree, and 2026-10-20 ten clones (15G of Chrome.app copies) took it past the 60s cut-off on
# nearly every run, so the step went BLIND, kept them all, and the volume refilled to 0G. The full
# listing took 0.2s on the same laptop. lsof prints physical paths, so the tree is resolved first
# ($TMPDIR says /var/folders, lsof says /private/var/folders).
if [ -n "$CLONES" ] && [ -d "$CLONES" ] && phase_gate clones 12; then
  CLONES=$(cd "$CLONES" && pwd -P)
  held=$(tmo 60 lsof -nPw -Fn 2>/dev/null); rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "  BLIND  chrome-clones  lsof could not answer (exit $rc): all kept"; fails=$((fails + 1))
  else
    for c in "$CLONES"/code_sign_clone.*; do
      [ -d "$c" ] || continue
      m=$(size_m "$c")
      if printf '%s\n' "$held" | sed -n 's/^n//p' | awk -v w="$c" 'index($0, w"/")==1 || $0==w {f=1} END{exit !f}'; then
        echo "  keep   chrome-clone  ${m}M  $c  (held open: the running Chrome's)"; continue; fi
      if [ -n "$(find "$c" -maxdepth 0 -mmin -"$CLONE_FRESH_MIN" -print 2>/dev/null)" ]; then
        echo "  keep   chrome-clone  ${m}M  $c  (made in the last ${CLONE_FRESH_MIN}m)"; continue; fi
      if [ "$APPLY" = 0 ]; then echo "  would  chrome-clone  ${m}M  $c"; continue; fi
      rm -rf "$c"
      if [ -e "$c" ]; then echo "  !! chrome-clone $c still there after delete"; fails=$((fails + 1))
      else echo "  freed  chrome-clone  ${m}M  $c"; fi
    done
  fi
fi


if [ "$APPLY" = 1 ]; then
  after=$(free_k)
  echo "free after: $((after / 1024))M (measured delta $(((after - before) / 1024))M; other writers move this too)"
fi

# Report-only: the big things a human decides about. Sizes measured now, nothing deleted.
# (The toolchain paths are listed here too: under the critical floor above they are reclaimed,
# and only then -- this list is what the founder reads when the floor is not reached.)
# The guardian's mode skips this: six du walks of multi-gigabyte trees, and a walk of every
# worktree, cost more than the step is worth. The "blocked by" rows below carry the same
# information when it matters.
if [ "$INCREMENTAL" != 1 ]; then
echo "not touched (owner decides):"
for p in "$HOME/.cache/estate-tools" "$HOME/.nvm/versions/node" "$HOME/.ollama" "$HOME/.rustup" \
         "$HOME/Library/Caches/Google" "$HOME/Library/Application Support/rancher-desktop"; do
  [ -e "$p" ] && echo "  $(size_m "$p")M  $p"
done
[ "$TRASH" = 1 ] || echo "  $(size_m "$HOME/.Trash")M  $HOME/.Trash  (trash=true to empty)"
git -C "$HOME/Documents/code/idp" worktree list 2>/dev/null | awk 'NR>1 {print $1}' | while read -r wt; do
  [ -d "$wt" ] && echo "  $(size_m "$wt")M  worktree $wt"
done
fi

# NOTHING IS DELETED (2026-11-08). The first version of this phase removed candidate trees with
# `rm -rf`, gated on an mtime floor and two git checks. That was an INFERENCE, not a proof: nothing
# in a filesystem says whether a tree is abandoned or merely quiet, so a wrong inference was
# unrecoverable -- there was no record of what had been in the tree and no way back. Naming that
# edge honestly in a comment was not a fix; the reviewer was right to refuse it.
#
# So the phase now follows the estate's recovery law (AGENTS.md section 3a): QUARANTINE, do not
# delete. A candidate is (1) recorded to a manifest with a sha256 per file, (2) COMPRESSED into a
# quarantine archive, (3) the archive is VERIFIED against the manifest, and only then (4) the
# original tree is removed. A restore untars the archive and verifies every file's sha256 against
# the manifest, so a restore either reproduces the tree exactly or says which files it could not.
#
# WHY COMPRESSION, AND WHY NOT A MOVE. The first attempt quarantined with `mv` into a directory on
# the same volume: measured on this machine, ~/.estate/state and ~/Documents/code are both on
# /dev/disk1s1, so `mv` is a RENAME -- it frees zero bytes and the reclaimer would still not
# reclaim. Measured on the real 150M cargo tree: tar+gzip -1 gives 38M in 20s, a 4x reduction, and
# the freed bytes are real because the archive is a different, smaller set of bytes. So the
# quarantine holds a COMPRESSED ARCHIVE, and the space comes back at once instead of at prune time.
#
# The judgement is still an inference -- a filesystem cannot say whether a tree is abandoned or
# merely quiet. What changed is that the inference is now UNDOABLE: the bytes are in the archive,
# hashed, and restorable by one command, so the honest edge is "a mistake has a window measured in
# days to be noticed and put back" rather than "the tree is gone".
ORPHAN_MIN_DAYS="${DISK_CLEANUP_ORPHAN_MIN_DAYS:-2}"
# THE SIZE FLOOR. A tree under this size is not worth a reclaim: the churn of archiving and
# restoring it is bigger than the bytes it frees, and the phase would spend its budget on noise.
# The shipped floor is 100M (measured against the 2390M argon-sync tree that actually happened).
# It is a knob like the others because the floor is a judgement about a volume, and a test that
# has to write 100M to prove a 100M floor is a gate nobody runs.
ORPHAN_MIN_MB="${DISK_CLEANUP_ORPHAN_MIN_MB:-100}"
PRUNE_QUIET_DAYS="${DISK_CLEANUP_PRUNE_QUIET_DAYS:-7}"
QUAR_MB="${DISK_CLEANUP_QUARANTINE_MB:-8192}"
COMPRESS_S="${DISK_CLEANUP_COMPRESS_S:-60}"
# THE HEADROOM AN ARCHIVE NEEDS BEFORE IT STARTS. The archive is written while the original tree
# is still on the volume, so both are held at once; a reclaimer that fills the disk in order to
# archive the disk is the opposite of the job. Measured on the real 150M cargo tree: tar+gzip -1
# gives 38M, a 4x reduction, so 40% of the tree plus a reserve is a measured floor, not a guess.
# Below it the tree is left exactly where it is and the reason is printed.
ARCHIVE_MIN_FREE_PCT="${DISK_CLEANUP_ARCHIVE_MIN_FREE_PCT:-40}"
ARCHIVE_MIN_FREE_RESERVE_MB="${DISK_CLEANUP_ARCHIVE_MIN_FREE_RESERVE_MB:-64}"
# THE FAULT SEAM (tests only, off by default). DISK_CLEANUP_ARCHIVE_FAULT breaks the archive on
# purpose, so the order -- VERIFY BEFORE THE ORIGINAL IS REMOVED -- can be falsified instead of
# assumed. corrupt: the archive is truncated. missing: the archive is deleted. extra: a file
# appears in the tree after the manifest was written, so the archive holds more than the manifest
# describes. slow: the compression outruns its budget and is killed. Every one of them must leave
# the tree exactly where it was.
ARCHIVE_FAULT="${DISK_CLEANUP_ARCHIVE_FAULT:-none}"
QUAR_ROOT="${DISK_CLEANUP_QUARANTINE-$HOME/.estate/state/disk-quarantine}"
claim_worktrees() { git -C "$HOME/Documents/code/idp" worktree list 2>/dev/null | awk 'NR>1 {print $1}'; }
inside_claimed_worktree() {
  local p=$1 wt
  for wt in $(claim_worktrees); do
    case "$p" in "$wt"|"$wt"/*) return 0;; esac
  done
  return 1
}
orphan_candidates() {
  local root
  for root in "$HOME/Documents/code" "$HOME/code"; do
    [ -d "$root" ] || continue
    find "$root" -maxdepth 4 -type d \
         \( -name rustup -o -name cargo -o -name toolchains \
            -o -name '*copy-conflict*' -o -name '*backup-2026*' -o -name '*conflict-2026*' \) \
         -not -path '*/.git/*' -not -path "$QUAR_ROOT/*" 2>/dev/null
  done | sort -u
}
# A manifest is what makes a restore possible and a loss provable: path, size, mode, mtime and a
# sha256 per file, written and fsync'd BEFORE anything moves. A manifest that does not exist yet is
# not a restore record, so nothing else happens.
write_manifest() {
  local src=$1 man=$2 sz=$3
  python3 - "$src" "$man" "$sz" <<'PY' || return 1
import hashlib, json, os, sys, time
src, man, sz = sys.argv[1], sys.argv[2], sys.argv[3]
files, total, skipped = [], 0, 0
# HARD LINKS: a second name for a file already in the tree is recorded with the first name as its
# `linkname`, exactly as the archiver will store it. Without this the restore cannot tell a
# hard-link member (which carries no bytes) from a regular one, and tarfile refuses to extract a
# link member at all ("cannot extract (sym)link as file object").
FIRST_NAME = {}
for root, dirs, names in os.walk(src):
    dirs.sort()
    for nm in sorted(names):
        p = os.path.join(root, nm)
        rel = os.path.relpath(p, src)
        try:
            st = os.lstat(p)
            if os.path.islink(p):
                files.append({"rel": rel, "type": "symlink", "target": os.readlink(p)})
                continue
            if not os.path.isfile(p):
                files.append({"rel": rel, "type": "special"}); skipped += 1; continue
            h = hashlib.sha256()
            with open(p, 'rb') as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b''):
                    h.update(chunk)
            entry = {"rel": rel, "type": "file", "size": st.st_size,
                     "mode": oct(st.st_mode & 0o777), "sha256": h.hexdigest()}
            # (st_dev, st_ino) is the file's identity: the same pair twice is one file with two
            # names, so the second name records the first as its link target.
            ident = (st.st_dev, st.st_ino)
            if st.st_nlink > 1:
                if ident in FIRST_NAME:
                    entry["linkname_rel"] = FIRST_NAME[ident]
                else:
                    FIRST_NAME[ident] = rel
            files.append(entry)
            total += st.st_size
        except OSError as e:
            files.append({"rel": rel, "type": "unreadable", "error": str(e)}); skipped += 1
rec = {"src": src, "root": os.path.basename(src.rstrip("/")),
       "at": time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
       "size_mb": int(sz), "file_count": len(files), "bytes": total, "skipped": skipped,
       "files": files}
os.makedirs(os.path.dirname(man), exist_ok=True)
tmp = man + ".tmp"
with open(tmp, 'w') as fh:
    json.dump(rec, fh, indent=1); fh.flush(); os.fsync(fh.fileno())
os.replace(tmp, man)
print(f"    manifest {len(files)} files, {total >> 20}M, sha256 each -> {man}")
PY
}
# The archive must PROVE it holds what the manifest says before the original is touched: gzip
# integrity, the same set of files, and the same total bytes. A mismatch aborts the reclaim and
# leaves the tree exactly where it was.
#
# HARD LINKS. bsdtar stores a second name for a file already in the archive as a link entry that
# carries no bytes of its own, so counting only the regular members under-counts a tree that is
# perfectly whole. A link member therefore counts the size of the member it points at -- the same
# bytes the manifest recorded for it -- and the comparison stays exact.
verify_archive() {
  local arc=$1 man=$2
  gzip -t "$arc" 2>/dev/null || { echo "    archive failed its gzip integrity check" >&2; return 1; }
  python3 - "$arc" "$man" <<'PY' || return 1
import json, sys, tarfile
arc, man = sys.argv[1], sys.argv[2]
rec = json.load(open(man))
want = {f["rel"] for f in rec["files"] if f.get("type") == "file"}
known = want | {f["rel"] for f in rec["files"] if f.get("type") in ("unreadable", "special")}
root = rec.get("root") or ""
def rel(name):
    # The archive holds the tree under its own name, so every member's first path component is
    # the tree root and the rest is the path the manifest recorded. A LINK member's linkname is
    # not always written with that root in front of it, so a name that does not start with the
    # root is taken as already relative -- stripping its first component anyway would turn
    # "toolchains/blob" into "blob" and the hard link would be counted as zero bytes.
    if root:
        if name.startswith(root + "/"):
            return name[len(root) + 1:]
        return name
    return name.split("/", 1)[1] if "/" in name else ""
with tarfile.open(arc, "r:gz") as tf:
    members = tf.getmembers()
    sizes, links = {}, {}
    for m in members:
        r = rel(m.name)
        if m.islnk():
            links[r] = rel(m.linkname)
        elif m.isreg():
            sizes[r] = m.size
    for r in list(links):
        t, seen = links[r], set()
        while t in links and t not in seen:
            seen.add(t); t = links[t]
        sizes[r] = sizes.get(t, 0)
missing = want - set(sizes)
if missing:
    print(f"    archive is missing {len(missing)} file(s) the manifest lists, e.g. {sorted(missing)[:3]}", file=sys.stderr)
    sys.exit(1)
extra = set(sizes) - known
if extra:
    print(f"    archive holds {len(extra)} file(s) the manifest does not describe, e.g. {sorted(extra)[:3]}", file=sys.stderr)
    sys.exit(1)
got_bytes = sum(sizes[r] for r in want)
if got_bytes != rec["bytes"]:
    print(f"    archive holds {got_bytes} bytes, the manifest says {rec['bytes']}", file=sys.stderr)
    sys.exit(1)
print(f"    archive verified: {len(want)} files, {got_bytes >> 20}M, matching the manifest")
PY
}
# Quarantine a candidate: manifest -> archive -> verify -> remove the original. The original is the
# LAST thing to go, and only after the archive has proved it holds the bytes.
quarantine_tree() {
  local src=$1 sz=$2 stamp dest man arc need_k have_k
  # THE HEADROOM, BEFORE ANYTHING IS WRITTEN. The archive lands on the same volume as the tree,
  # so for a while the volume holds both. If it cannot hold both, the tree is left alone.
  need_k=$(( (sz * 1024 * ARCHIVE_MIN_FREE_PCT) / 100 + ARCHIVE_MIN_FREE_RESERVE_MB * 1024 ))
  have_k=$(free_k 2>/dev/null); have_k=${have_k:-0}
  if [ "$have_k" -lt "$need_k" ]; then
    echo "    not enough free space to archive it safely ($((have_k / 1024))M free, needs about $((need_k / 1024))M): the tree stays where it is" >&2
    return 1
  fi
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  dest="$QUAR_ROOT/$stamp"
  man="$dest/manifest.json"
  arc="$dest/tree.tar.gz"
  mkdir -p "$dest" || return 1
  write_manifest "$src" "$man" "$sz" || { rm -rf "$dest"; return 1; }
  # THE FAULT SEAM. See ARCHIVE_FAULT above: the archive is broken on purpose so the order
  # (verify, THEN remove) can be falsified. The `extra` fault adds a file to the tree after the
  # manifest was written, so the archive holds a file the manifest does not describe.
  [ "$ARCHIVE_FAULT" = "extra" ] && : > "$src/.quarantine-fault-extra"
  # tar preserves the tree's own name inside the archive, so a restore puts it back at the same
  # path. pipefail: a tar that fails half way must not be hidden by gzip's success -- the verify
  # below is the backstop, but the pipeline has to say so too. The compression is BOUNDED: a tree
  # too big for the budget is left alone, not half-archived.
  # COPYFILE_DISABLE=1: bsdtar on macOS otherwise emits AppleDouble sidecars (`._name`) for every
  # file carrying extended attributes, and those members exist ONLY inside the archive. A tree that
  # is perfectly whole then fails verification with thousands of "file(s) the manifest does not
  # describe" -- MEASURED on the live argon-sync cargo tree: 3676 real files, 4926 phantom members.
  # The fix belongs in the archiver (archive what is on disk), never in the verifier: a verifier
  # that ignores unknown members cannot notice a real extra one.
  if ! COPYFILE_DISABLE=1 tmo "$COMPRESS_S" bash -c 'set -o pipefail; if [ "$3" = slow ]; then sleep 5; fi; cd "$(dirname "$1")" && COPYFILE_DISABLE=1 tar cf - "$(basename "$1")" | gzip -1 > "$2"' _ "$src" "$arc" "$ARCHIVE_FAULT"; then
    echo "    could not archive it within ${COMPRESS_S}s: the tree stays where it is" >&2
    rm -rf "$dest"; return 1
  fi
  case "$ARCHIVE_FAULT" in
    corrupt) : > "$arc" ;;
    missing) rm -f "$arc" ;;
  esac
  if ! verify_archive "$arc" "$man"; then
    echo "    the archive did not verify against the manifest: the tree stays where it is" >&2
    rm -rf "$dest"; return 1
  fi
  # The manifest is updated with the archive's own path and hash, so a restore knows where the
  # bytes are AND can prove the archive is the one that was made.
  python3 - "$man" "$arc" <<'PY' || { rm -rf "$dest"; return 1; }
import hashlib, json, os, sys
man, arc = sys.argv[1], sys.argv[2]
h = hashlib.sha256()
with open(arc, "rb") as fh:
    for chunk in iter(lambda: fh.read(1 << 20), b""):
        h.update(chunk)
rec = json.load(open(man)); rec["archive"] = arc
rec["archive_bytes"] = os.path.getsize(arc)
rec["archive_sha256"] = h.hexdigest()
tmp = man + ".tmp"
with open(tmp, "w") as fh:
    json.dump(rec, fh, indent=1); fh.flush(); os.fsync(fh.fileno())
os.replace(tmp, man)
PY
  if ! tmo "$DELETE_S" rm -rf "$src" 2>/dev/null; then
    echo "    could not remove the original: the archive still holds the bytes" >&2
    return 1
  fi
  local arc_mb; arc_mb=$(size_m "$arc")
  echo "  quarantined  ${sz}M  $src"
  echo "               archive ${arc_mb}M, net +$((sz - arc_mb))M, restorable: disk-cleanup.sh --restore $stamp"
}
restore_quarantine() {
  local stamp=$1
  local man="$QUAR_ROOT/$stamp/manifest.json"
  if [ ! -f "$man" ]; then echo "no quarantine run '$stamp' under $QUAR_ROOT" >&2; return 2; fi
  python3 - "$man" "$QUAR_ROOT/$stamp" <<'PY' || return 2
import hashlib, json, os, shutil, sys, tarfile
man, rundir = sys.argv[1], sys.argv[2]
rec = json.load(open(man))
arc = rec.get("archive") or os.path.join(rundir, "tree.tar.gz")
src = rec["src"]
if not os.path.exists(arc):
    print(f"no archive for run '{os.path.basename(rundir)}'"); sys.exit(2)
# THE ARCHIVE IS HASH-CHECKED BEFORE IT IS UNPACKED. The manifest recorded the hash of the
# archive that was verified when the tree was quarantined, so a truncated or tampered archive is
# refused instead of being unpacked over anything.
want_arc = rec.get("archive_sha256")
if want_arc:
    h = hashlib.sha256()
    with open(arc, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != want_arc:
        print(f"the archive does not match the hash the manifest recorded: {arc}"); sys.exit(2)
work = os.path.join(rundir, "extracted")
# BOUNDED RESTORE (measured 2026-11-08: extractall of 3676 files exceeded a door's 100s ceiling).
# A door runs this under a hard time ceiling, so the restore must not need one unbounded step to
# reach its first copied file. Members are read ONE AT A TIME, straight out of the archive, in
# manifest order: a run that is killed part-way has still restored a whole prefix of files (each
# hash-checked on the way in), and a re-run finishes the rest because a restore never overwrites.
tf = None
try:
    # STREAMED, NOT SEEKED (root cause, measured 2026-11-08). In "r:gz" mode both getmembers()
    # and extractfile() re-read the gzip stream from its start, so indexing plus N per-file
    # extractions decompressed this 37M archive dozens of times: 13 of 3676 files were restored
    # per 100s door run. "r|gz" reads the members ONCE, forward, in the order the archiver wrote
    # them -- and the manifest is written in that same order, so one pass serves every file.
    # Python before 3.12 has no extraction filter; the archive is hash-checked above, and no
    # member is extracted to a path derived from the archive -- only by manifest name -- so
    # there is nothing for a filter to sanitise here.
    tf = tarfile.open(arc, "r|gz")
except Exception as e:
    print(f"the archive could not be opened: {e}"); sys.exit(2)

# ONE FORWARD PASS OVER THE ARCHIVE, and the manifest is the index into it. A per-file lookup into
# a compressed tar cannot be cheap: "r:gz" re-reads the stream from its start for every
# getmember()/extractfile() (measured 2026-11-08: 13 of 3676 files per 100s door run, and an
# on-disk index that made 3643 files spuriously "differ"), and "r|gz" is forward-only so a
# per-file scan silently skips members it has already consumed. So the loop is inverted: members
# arrive once, in archive order, and each is matched against the manifest by name.
root = rec.get("root") or os.path.basename(src.rstrip("/"))
want = {}
for f in rec.get("files", []):
    if f.get("type") == "file":
        want["/".join([root, f["rel"]])] = f
restored = skipped = diff = 0
seen = set()
# Only the members some link in this manifest points at can ever be needed twice, and each is
# dropped once its last link has used it -- so the held set stays small instead of being a copy of
# the tree.
NEEDED_BY = {}
for _f in rec.get("files", []):
    _ln = _f.get("linkname_rel")
    if _ln:
        _m = "/".join([root, _ln])
        NEEDED_BY[_m] = NEEDED_BY.get(_m, 0) + 1
HELD = {}
for m in tf:
    f = want.get(m.name)
    if f is None:
        continue
    seen.add(m.name)
    d = os.path.join(src, f["rel"])
    # lexists, not exists: a broken symlink at the destination is still a path somebody put
    # there, and a restore writes only where NOTHING is.
    if os.path.lexists(d):
        h = hashlib.sha256()
        try:
            with open(d, 'rb') as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b''):
                    h.update(chunk)
            same = h.hexdigest() == f["sha256"]
        except OSError:
            same = False
        print(f"  {'ON-DISK-SAME' if same else 'ON-DISK-DIFFERS'}  {d}")
        skipped += 1; diff += (0 if same else 1)
        continue
    # A HARD LINK IS A MEMBER WITH NO BYTES OF ITS OWN: bsdtar writes it as a link to the member
    # already in the archive, and extractfile() refuses a link member outright ("cannot extract
    # (sym)link as file object"). Its content is its target's content. A forward-only stream
    # cannot go back for that target, so the bytes of every manifest member are held in memory as
    # it passes (HELD) and a link is satisfied from there. Bounded by one tree's worth of bytes
    # held one file at a time, and only for the tree being restored.
    if m.islnk():
        # The archive names the target its own way; the manifest names it tree-relative. Prefer the
        # manifest's record, and fall back to whatever name the archiver used.
        tname = m.linkname
        want_t = "/".join([root, f["linkname_rel"]]) if f.get("linkname_rel") else tname
        blob = HELD.get(want_t) if HELD.get(want_t) is not None else HELD.get(tname)
        if blob is None:
            print(f"  MISSING-UNRECOVERABLE  {d}  (its link target has no bytes in this archive)")
            diff += 1; continue
        payload = blob
        h = hashlib.sha256(payload)
        for _k in {want_t, tname}:
            if NEEDED_BY.get(_k):
                NEEDED_BY[_k] -= 1
                if NEEDED_BY[_k] <= 0:
                    HELD.pop(_k, None)
    else:
        src_f = tf.extractfile(m)
        if src_f is None:
            print(f"  MISSING-UNRECOVERABLE  {d}  (the archive has no bytes for this path)")
            diff += 1; continue
        payload = src_f.read()
        h = hashlib.sha256(payload)
        if NEEDED_BY.get(m.name):
            HELD[m.name] = payload
    os.makedirs(os.path.dirname(d) or ".", exist_ok=True)
    with open(d, "wb") as out:
        out.write(payload)
    try:
        os.utime(d, (m.mtime, m.mtime))
    except OSError:
        pass
    # The manifest is the oracle: the bytes written must hash to what was recorded.
    if h.hexdigest() == f["sha256"]:
        restored += 1
    else:
        print(f"  MISSING-PARTIAL  {d}  (restored, but the hash does not match the manifest)")
        diff += 1

tf.close()
# A manifest path the archive never yielded: named, never assumed absent-so-fine.
for name, f in want.items():
    if name not in seen:
        d = os.path.join(src, f["rel"])
        print(f"  MISSING-UNRECOVERABLE  {d}  (the archive has no member for this path)")
        diff += 1

# Symlinks are not file members with bytes of their own: recreate them by name, never overwriting.
for f in rec.get("files", []):
    if f.get("type") != "symlink":
        continue
    d = os.path.join(src, f["rel"])
    if os.path.lexists(d):
        print(f"  ON-DISK-SAME  {d}  (the link is already there; a restore never overwrites)")
        skipped += 1; continue
    os.makedirs(os.path.dirname(d) or ".", exist_ok=True)
    try:
        os.symlink(f["target"], d); restored += 1
    except OSError as e:
        print(f"  MISSING-PARTIAL  {d}  (could not recreate the link: {e})"); diff += 1

print(f"restored {restored} file(s); {skipped} already present (not overwritten); {diff} differ")
try:
    tf.close()
except Exception:
    pass
# NOTHING WAS UNPACKED TO A SCRATCH TREE: members are streamed out of the archive one at a time,
# so the volume never holds an uncompressed copy of the quarantined tree. An `extracted` dir left
# by an older restore (the pre-2026-11-08 shape) is removed here, because its whole point was to
# be disposable and leaving it would double the space the quarantine was for.
try:
    if os.path.isdir(work):
        shutil.rmtree(work)
except OSError as e:
    print(f"note: the scratch copy at {work} could not be removed ({e})")
print(f"the archive is still in the quarantine ({arc}); remove the run when you no longer need it")
sys.exit(1 if diff else 0)
PY
}
# The quarantine is bounded, or it becomes the new leak. Oldest-first, and only runs quiet for
# PRUNE_QUIET_DAYS: that window is the whole safety margin of an inference-based reclaimer, and it
# is the number a reader should judge. A run that is still inside the window is SHELTERED, and
# saying so is the point: a reader can see that the bytes are still there.
prune_quarantine() {
  local used run
  [ -d "$QUAR_ROOT" ] || return 0
  used=$(size_m "$QUAR_ROOT")
  [ "$used" -gt "$QUAR_MB" ] || return 0
  echo "quarantine budget ${QUAR_MB}M exceeded (${used}M): pruning runs quiet for ${PRUNE_QUIET_DAYS}d, oldest first"
  for run in $(ls -1 "$QUAR_ROOT" 2>/dev/null | sort); do
    [ "$used" -gt "$QUAR_MB" ] || break
    [ -f "$QUAR_ROOT/$run/manifest.json" ] || continue
    if [ -n "$(find "$QUAR_ROOT/$run" -maxdepth 0 -mtime -"$PRUNE_QUIET_DAYS" -print 2>/dev/null)" ]; then
      echo "  shelter  $run  (younger than ${PRUNE_QUIET_DAYS}d: still restorable)"; continue
    fi
    echo "  prune    $run  ($(size_m "$QUAR_ROOT/$run")M, quarantined over ${PRUNE_QUIET_DAYS}d ago)"
    tmo "$DELETE_S" rm -rf "$QUAR_ROOT/$run" >/dev/null 2>&1
    used=$(size_m "$QUAR_ROOT")
  done
}
reclaim_orphan_trees() {
  local p sz age_days keep_why repo live_rustup live_cargo
  live_rustup="${RUSTUP_HOME:-$HOME/.rustup}"
  live_cargo="${CARGO_HOME:-$HOME/.cargo}"
  echo "measured reclaim (orphaned duplicate toolchain under checkouts; quarantined, never deleted):"
  # NOT A PIPELINE: `cmd | while read` runs the body in a subshell, so `budget_hit=1` set inside it
  # never reached the caller and the run reported success (exit 0) after skipping work for want
  # of budget. The loop reads from a process substitution instead, so the flag survives and the
  # exit code says the run was unfinished.
  while IFS= read -r p; do
    [ -d "$p" ] || continue
    case "$p" in "$live_rustup"|"$live_rustup"/*|"$live_cargo"|"$live_cargo"/*) continue;; esac
    case "$p" in "$HOME/.rustup"*|"$HOME/.nvm"*|"$HOME/.cache/estate-tools"*) continue;; esac
    sz=$(size_m "$p")
    [ "$sz" -ge "$ORPHAN_MIN_MB" ] || continue
    age_days=$(( ($(date +%s) - $(stat -f %m "$p" 2>/dev/null || echo 0)) / 86400 ))
    keep_why=""
    if lsof -nP +d "$p" 2>/dev/null | tail -n +2 | grep -q .; then keep_why="a process holds it open"; fi
    [ -z "$keep_why" ] && inside_claimed_worktree "$p" && keep_why="inside a worktree a live claim covers"
    if [ -z "$keep_why" ]; then
      repo=$(git -C "$p" rev-parse --show-toplevel 2>/dev/null)
      if [ -n "$repo" ]; then
        # A candidate is a DIRECTORY, and a directory is never itself a tracked path: "git
        # ls-files --error-unmatch cargo" fails for a directory whose files are all tracked, so
        # the guard could never fire and a tracked tree would have been quarantined. The
        # pathspec therefore carries the trailing slash -- "cargo/" matches the files under it.
        rel_p="${p#$repo/}"
        if [ "$rel_p" = "$p" ]; then
          keep_why="git tracks it"
        elif git -C "$repo" ls-files --error-unmatch -- "$rel_p/" >/dev/null 2>&1; then
          keep_why="git tracks it"
        fi
      fi
    fi
    [ -z "$keep_why" ] && [ "$age_days" -lt "$ORPHAN_MIN_DAYS" ] && keep_why="touched ${age_days}d ago (< ${ORPHAN_MIN_DAYS}d)"
    if [ -n "$keep_why" ]; then echo "  keep     ${sz}M  $p  ($keep_why)"; continue; fi
    if [ "$APPLY" = 0 ]; then echo "  would    ${sz}M  $p  (${age_days}d old, orphaned duplicate; dry run moves nothing)"; continue; fi
    # The archive must be able to FINISH inside the budget. A compression killed half way leaves
    # the tree in place -- safe, but it spends the budget for nothing -- so the gate asks for the
    # time the archive really needs, and falls back to the floor (the delete plus a margin) when
    # the budget cannot hold a full-size compression. tmo caps the compression at whatever is
    # left, so a short budget still gets a bounded attempt.
    left=$(remaining)
    need=$(( COMPRESS_S + DELETE_S + 5 ))
    [ "$left" -lt "$need" ] && need=$(( DELETE_S + 15 ))
    if [ "$left" -lt "$need" ]; then
      echo "  SKIP     ${sz}M  $p  (${left}s left of the budget, quarantining it needs about ${need}s: run again)"
      budget_hit=1; continue
    fi
    if ! quarantine_tree "$p" "$sz"; then
      echo "  KEPT     ${sz}M  $p  (could not quarantine it safely: no archive, or the archive did not verify against the manifest, so it stays)"
      continue
    fi
  done < <(orphan_candidates)
  echo "measured reclaim: done"
}
if [ "${1:-}" = "--restore" ]; then shift; restore_quarantine "${1:?usage: disk-cleanup.sh --restore <stamp>}"; exit $?; fi
if [ "$INCREMENTAL" != 1 ]; then prune_quarantine; reclaim_orphan_trees; fi

# WHERE THE SPACE IS (2026-10-20). The list above is fixed, so on 2026-10-19 the log read "nothing
# left to free" at 249M free while 6.3G of Chrome clones, an 8.6G staged macOS update and 0.8G of
# ~/.estate logs and ledgers sat outside it -- the owner could not tell from the log what to decide
# about. So whenever a run ends under the floor (and on every dry run) the log ends with a
# measurement: the largest directories one and two levels under HOME, every file over BIG_FILE_MB under
# HOME (a log or ledger with no rotation), and the system spots du can read. A du of HOME takes
# minutes, so it is measured at most every SCAN_EVERY_MIN and the last measurement re-printed with
# its time in between; nothing here deletes anything.
scan() {
  local out rc rel k p
  echo "measured $(date -u +%Y-%m-%dT%H:%MZ)"
  echo "  largest directories under HOME (one and two levels; a parent includes its children):"
  out=$(tmo "$T_SCAN" du -xk -d 2 "$HOME" 2>/dev/null); rc=$?
  [ "$rc" = 142 ] && echo "    BLIND  du of HOME did not finish in ${T_SCAN}s"
  printf '%s\n' "$out" | sort -rn | while IFS=$'\t' read -r k p; do
    rel=${p#"$HOME"/}
    [ "$rel" != "$p" ] || continue
    case "$rel" in */*/*) continue;; esac
    echo "    $((k / 1024))M  $p"
  done | head -"$SCAN_TOP"
  echo "  files over ${BIG_FILE_MB}M under HOME (logs and ledgers grow until rotated):"
  tmo "$T_SCAN" find "$HOME" -xdev \( -name node_modules -o -name .git \) -prune -o \
      -type f -size +"$((BIG_FILE_MB * 2048))" -print 2>/dev/null | while IFS= read -r p; do
    echo "    $(size_m "$p")M  $p"
  done | sort -rn | head -"$SCAN_TOP"
  for p in $SYSTEM_SPOTS; do
    [ -e "$p" ] || continue
    k=$(tmo "$T_SPOTS" du -sk "$p" 2>/dev/null)
    rc=$?
    k=$(printf '%s\n' "$k" | awk '{print $1}')
    if [ "$rc" = 142 ]; then echo "  BLIND  spots  du of $p did not finish in ${T_SPOTS}s"
    elif [ -n "$k" ]; then echo "  system  $((k / 1024))M  $p"
    else echo "  system  unreadable  $p"; fi
  done
}
# The guardian's mode does not scan: a du of HOME takes minutes, and the last measurement is
# already in $SCAN_FILE for whoever reads it.
if [ "$INCREMENTAL" != 1 ] && { [ "$APPLY" = 0 ] || [ "$(($(free_k) / 1024))" -lt "$ONLY_BELOW_MB" ]; }; then
  echo "where the space is (nothing here is deleted; owner decides):"
  # A du of HOME takes minutes, so under a budget the scan either fits in what is left or is not
  # started: T_SCAN is narrowed to the remaining seconds (du then says BLIND if that was not
  # enough) and a run with less than 20s left says so instead of being killed inside du.
  scan_left=$(remaining)
  if [ "$BUDGET" != 0 ] && [ "$scan_left" -lt 20 ]; then
    echo "  SKIP   scan  ${scan_left}s left of a ${BUDGET}s budget: run again (the last measurement is in $SCAN_FILE)"
    budget_hit=1
  elif [ -f "$SCAN_FILE" ] && [ -n "$(find "$SCAN_FILE" -mmin -"$SCAN_EVERY_MIN" -print 2>/dev/null)" ]; then
    cat "$SCAN_FILE"
  else
    [ "$BUDGET" != 0 ] && T_SCAN=$(( scan_left > 20 ? scan_left - 5 : scan_left ))
    mkdir -p "$(dirname "$SCAN_FILE")"
    scan | tee "$SCAN_FILE.tmp" && mv "$SCAN_FILE.tmp" "$SCAN_FILE"
  fi
fi
# THE MEASURED RESULT (2026-10-28). One machine-readable line, so a caller that cannot read the
# prose still knows what happened: the resident guardian parses THIS line and nothing else.
after_mb=$(( $(free_k) / 1024 ))
before_mb=$(( before / 1024 ))
met=n/a
if [ "$TARGET_MB" -gt 0 ]; then
  if [ "$after_mb" -ge "$TARGET_MB" ]; then met=yes; else met=no; fi
fi
mode=full
[ "$INCREMENTAL" = 1 ] && mode=incremental
result_line

# BLOCKED BY (2026-10-28). When a target was set and the run did not reach it, the run says what
# stands in the way, ranked, with each thing measured and the reason it was kept.
if [ "$TARGET_MB" -gt 0 ] && [ "$after_mb" -lt "$TARGET_MB" ]; then
  if [ "$INCREMENTAL" = 1 ]; then
    # The ranked table measures whole trees: measured 2026-10-28, the worktrees row alone is a
    # 14.8s walk over 5.4GB and the tool cache a 6.0s walk over 2.2GB. In the guardian's
    # incremental cycle that is the budget the reclaiming phases need, so the table is the FULL
    # run's report (the door's disk-free intent) and the incremental cycle answers with its
    # RESULT line and the keep lines, which already name every target that was not reclaimed.
    echo "blocked by: the keep lines above name every target that was not reclaimed (the ranked, measured table is the full run's)"
  else
    echo "blocked by (nothing below was deleted; each row is measured):"
    blocked_row "$HOME/.nvm/versions/node" "the node runtime: the estate's own code names a version inside it"
    blocked_row "$HOME/.rustup" "rustup: the default toolchain is kept"
    blocked_row "$TOOL_CACHE" "the estate's tool cache: the live components are kept"
    blocked_row "${GOPATH:-$HOME/go}/pkg/mod" "the Go module cache: a running go build holds it"
    blocked_row "$HOME/.ollama" "ollama's weights: an ollama server is running"
    blocked_row "$HOME/Documents/code/idp-worktrees" "agent worktrees: each is claimed, dirty or in use"
    blocked_row "$HOME/Library/Application Support/rancher-desktop" "the container engine's VM disk"
  fi
fi

[ "$fails" = 0 ] || exit 3
# 4, not 0: the phases that did not run are work still owed, and a caller that reads 0 would
# report a disk it never finished clearing. The output above names every phase that was skipped.
if [ "$budget_hit" = 1 ]; then
  echo "budget: $(( $(date +%s) - T_START ))s of ${BUDGET}s used; some phases were skipped -- run it again to continue"
  exit 4
fi
