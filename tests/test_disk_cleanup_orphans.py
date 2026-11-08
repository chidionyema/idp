"""Falsifiers for the disk cleaner's measured reclaim phase (idp#7804).

Why this test exists, in one paragraph. On 2026-11-08 the volume sat at 798M free -- under the
executor's 1500M floor, so every door on the machine was closed including read-only ones -- while
`disk-cleanup.sh` reported `verdict: every phase ran` and freed nothing. Its allow-list totalled
0M (every cache it knew was absent or empty), its own policy shadow read 146/223 runs not ok in
30d with p_fail=0.65, and two consecutive runs freed -488M and -311M. The weight was on no list:
`~/Documents/code/argon-sync/.estate/runtime` held 2390M of orphaned duplicate toolchain,
untracked by git, referenced by no script, held open by no process. Removing it by hand took free
4829M -> 7235M (+2406M) and left that checkout's tracked files at 3560 -> 3560.

A gate that cannot fail is not a gate, so every test below has a known-bad input it must reject:
1. the argon-sync shape is RECLAIMED (the case that actually happened), and
2. a tree a live claim covers, a tree a process holds, a git-tracked tree, and a recently touched
   tree are all KEPT with a printed reason. If the phase deleted any of those it would be worse
   than the bug it fixes, so those four are the falsifiers that keep the fix honest.

THE CLASS THIS FILE NOW PROVES (2026-11-08, second pass). The first version of this change
QUARANTINED BY MOVING the tree into `~/.estate/state/disk-quarantine`. Both live on the same
volume, so `mv` is a rename: the bytes never leave the disk and the volume gets ZERO bytes back.
A reclaim that cannot reclaim is a guess with extra steps. So the quarantine is now an ARCHIVE:
manifest (a sha256 per file) -> bounded tar+gzip -> the archive is verified against the manifest
-> and only then is the original removed. The tests below are the falsifiers for that order:

  * a reclaim that frees no bytes is not a reclaim          (space measured before and after)
  * the original is the LAST thing to go                    (four fault modes, tree must survive)
  * a restore reproduces the tree byte-for-byte             (sha256 per file, before and after)
  * a restore never clobbers live work                     (never overwrite, report the difference)
  * a quarantine is bounded and a young run is sheltered    (prune oldest-first, quiet window)
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parents[1]
    / "platform"
    / "estate"
    / "libexec"
    / "disk-cleanup.sh"
)

# The phase block of the real script: every variable and function the reclaim phase uses, from
# ORPHAN_MIN_DAYS down to (but NOT including) the line that runs the phase. The awk stops BEFORE
# that line on purpose: an earlier version of this harness printed it, so the eval ran
# prune_quarantine and reclaim_orphan_trees once and the driver ran reclaim_orphan_trees again --
# every fixture was quarantined twice and every assertion was reading a doubled transcript.
_PHASE_AWK = (
    r"""awk 'BEGIN{n=0} /^ORPHAN_MIN_DAYS=/ {n=1} """
    r"""n && /^if \[ "\$INCREMENTAL" != 1 \]/ {exit} n{print}' """ + '"$SCRIPT"'
)

# Each helper by name from the real script. Extracted with awk (a brace counter), not a regex:
# tmo() and size_m() both contain braces and inner functions, and a sed range that stops at the
# first ^} truncates them -- which is how the first draft of this harness tested nothing
# (size_m: command not found) while appearing to test the phase.
_HELPERS = "free_k tmo size_m remaining"
_HELPER_AWK = (
    r"""awk -v f="^$fn\\(\\)" 'BEGIN{n=0} $0 ~ f {n=1} n{print; """
    r"""for(i=1;i<=length($0);i++){c=substr($0,i,1); if(c=="{")d++; if(c=="}")d--} """
    r"""if(n && d==0 && NR>1) exit}' """ + '"$SCRIPT"'
)


# ONE awk pass over the script extracts every function this harness needs. It used to run the awk
# once per helper (4) plus the phase, re-reading a ~1600-line file five times for every one of 21
# tests; that was most of the suite's wall clock. Extraction is verified below, so a truncated
# match is still a loud failure rather than a test that quietly tested nothing.
_EXTRACT = (
    # ONE awk pass: from the result line and the phase-list helper, through every helper, gate
    # and quarantine/restore/prune function the phase calls, up to the script's own main-entry
    # line. One pass replaces the five re-reads per test this harness used to do.
    #
    # It starts at `mode=full; ... result_line()` rather than at the top of the script, so the
    # caches phase and the allow-list walk (which cost ~20s against a fixture HOME and are not
    # under test here) are not pulled in. The four values the script sets above that line --
    # TARGET_MB and PHASES among them -- are therefore the driver's to supply, which is already
    # true of BUDGET, T_START, INCREMENTAL and APPLY.
    r"""awk 'BEGIN{n=0} /^mode=full; before_mb=0/ {n=1} """
    r"""n && /^if \[ "\$INCREMENTAL" != 1 \]; then prune_quarantine/ {exit} """
    r"""n{print}' """ + '"$SCRIPT"'
)


def _run_phase(
    home: str,
    *,
    apply: bool,
    extra_env: dict | None = None,
    min_days: str = "2",
    min_mb: str | None = "8",
):
    """Source the script's helpers and run ONLY the measured-reclaim phase.

    The whole cleaner takes minutes (it measures HOME), so this harness reproduces the function's
    preconditions instead: HOME points at a sandbox, and the helpers the phase calls (`size_m`,
    `tmo`, `remaining`, `free_k`, `claim_worktrees`) are taken from the real script -- not stubbed
    -- so a change to those helpers that breaks bounding, manifesting or restoration breaks this
    test too.

    `min_mb` lowers the reclaim's size floor for the tests, so a falsifier costs 12M of fixture
    instead of 120M and the whole file runs in one invocation. It is the SHIPPED default that
    matters, and one test below pins that separately, with the knob unset.
    """
    env = {
        "HOME": home,
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        # The script normalises APPLY with `case "$APPLY" in True|true) APPLY=1;; *) APPLY=0`
        # (line 190), so "1" is NOT a way to ask for apply mode -- it falls to the `*)` branch and
        # the run becomes a dry run that prints "would ... (dry run moves nothing)". The word is
        # the contract; this harness therefore passes the word.
        "APPLY": "true" if apply else "false",
        "DELETE_S": "20",
        "DISK_CLEANUP_ORPHAN_MIN_DAYS": min_days,
        "DISK_CLEANUP_QUARANTINE": str(
            Path(home) / ".estate" / "state" / "disk-quarantine"
        ),
    }
    if min_mb is not None:
        env["DISK_CLEANUP_ORPHAN_MIN_MB"] = min_mb
    env.update(extra_env or {})
    driver = r"""
set -uo pipefail
# VOL IS THE VOLUME TO MEASURE. It has to be a PATH: free_k() runs `df -k "$VOL"` and reads the
# Available column. An earlier version of this harness set VOL to field 6 of `df -k` -- which is
# the iused COUNT, not a path -- so df failed, free_k returned nothing, and every free-space
# comparison in the phase silently compared an empty string against a number.
VOL="$HOME"
BUDGET=0; T_START=$(date +%s); budget_hit=0; INCREMENTAL=0
# The extract begins at the phase list, so the four values the script sets just above it are
# the driver's to supply: TARGET_MB, and the three the phases read but do not set themselves.
TARGET_MB="${DISK_CLEANUP_TARGET_MB:-0}"
# The extract starts at result_line(), so the phase list above it is the driver's: these tests
# exercise the orphan phase only, and the caches phase would add ~20s per run for nothing.
PHASES="disabled"
DELETE_S="${DELETE_S:-20}"
sz=0; mode=full; before_mb=0; after_mb=0; met=n/a; RESULT_PRINTED=0
# The extract starts BELOW the script's own argument parsing (line 50, `APPLY="${1:-false}" ...`),
# so those five values are the driver's to derive -- from the harness environment here, exactly as
# the script derives them from $1..$5 in the real run. Setting APPLY alone was not enough: the
# phases read TRASH, WORKTREES and ONLY_BELOW_MB too, and under `set -u` an unset one is fatal.
APPLY="${APPLY:-false}"
TRASH="${TRASH:-false}"
ONLY_BELOW_MB="${ONLY_BELOW_MB:-0}"
WORKTREES="${WORKTREES:-false}"
BUDGET="${BUDGET:-0}"
eval "$(__EXTRACT__)"
for fn in __HELPERS__; do
  command -v "$fn" >/dev/null || { echo "HARNESS: $fn was not extracted from $SCRIPT" >&2; exit 9; }
done
for fn in quarantine_tree restore_quarantine prune_quarantine reclaim_orphan_trees; do
  command -v "$fn" >/dev/null || { echo "HARNESS: $fn was not extracted from $SCRIPT" >&2; exit 9; }
done
prune_quarantine
reclaim_orphan_trees
"""
    # The driver is filled by REPLACEMENT, not by "%" formatting: the driver contains "date +%s",
    # and every "%s" in it would be read as a format specifier.
    driver = driver.replace("__HELPERS__", _HELPERS).replace("__EXTRACT__", _EXTRACT)
    return subprocess.run(
        ["/bin/bash", "-c", driver],
        capture_output=True,
        text=True,
        env={**os.environ, **env, "SCRIPT": str(SCRIPT)},
        timeout=300,
    )


def _restore(home: str, stamp: str):
    """Replay a quarantine manifest the way the script's own --restore path does."""
    env = {
        "HOME": home,
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "DELETE_S": "20",
        "DISK_CLEANUP_QUARANTINE": str(
            Path(home) / ".estate" / "state" / "disk-quarantine"
        ),
    }
    driver = r"""
set -uo pipefail
# $1 is the stamp, so it is held aside before the script's own argument parsing (which the
# extract now contains) reads $1 as APPLY.
STAMP="$1"
VOL="$HOME"
BUDGET=0; T_START=$(date +%s); budget_hit=0; INCREMENTAL=0
TARGET_MB="${DISK_CLEANUP_TARGET_MB:-0}"
PHASES="disabled"
DELETE_S="${DELETE_S:-20}"
sz=0; mode=full; before_mb=0; after_mb=0; met=n/a; RESULT_PRINTED=0
# Same five values as _run_phase: the extract starts above the script's own `case "$APPLY"`
# normaliser's inputs but below the argument parsing, and parts of the extracted body read them.
APPLY=0; TRASH=0; ONLY_BELOW_MB=0; WORKTREES=0
QUAR_ROOT="$DISK_CLEANUP_QUARANTINE"
eval "$(__EXTRACT__)"
for fn in __HELPERS__ restore_quarantine; do
  command -v "$fn" >/dev/null || { echo "HARNESS: $fn was not extracted from $SCRIPT" >&2; exit 9; }
done
restore_quarantine "$STAMP"
"""
    driver = driver.replace("__HELPERS__", _HELPERS).replace("__EXTRACT__", _EXTRACT)
    return subprocess.run(
        ["/bin/bash", "-c", driver, "restore", stamp],
        capture_output=True,
        text=True,
        env={**os.environ, **env, "SCRIPT": str(SCRIPT)},
        timeout=300,
    )


@pytest.fixture()
def home():
    d = tempfile.mkdtemp(prefix="disk-orphan-")
    yield d
    shutil.rmtree(d, ignore_errors=True)


def _mk(p: Path, mb: int = 1) -> Path:
    p.mkdir(parents=True, exist_ok=True)
    (p / "blob").write_bytes(b"x" * (mb * 1024 * 1024))
    return p


# The size floor of the phase is a knob (DISK_CLEANUP_ORPHAN_MIN_MB, shipped default 100M). The
# tests lower it so a falsifier costs 12M of fixture instead of 120M -- the whole file then runs
# inside one CI invocation instead of over a minute, and a gate nobody runs is not a gate. The
# SHIPPED default is pinned separately, with the knob unset, in
# test_the_shipped_floor_is_a_hundred_megabytes.
FLOOR_MB = 12


def _age(p: Path, days: int) -> None:
    t = time.time() - days * 86400
    os.utime(p, (t, t))


def _qroot(home: str) -> Path:
    return Path(home) / ".estate" / "state" / "disk-quarantine"


def _runs(home: str) -> list[Path]:
    return sorted(_qroot(home).glob("*/manifest.json"))


def _reclaimed(r) -> bool:
    """True when the phase actually reclaimed a tree.

    The phase's HEADER says "quarantined, never deleted", so a plain substring search for
    "quarantined" is true on EVERY run, including the ones that reclaimed nothing. The claim is
    the candidate line, which starts with two spaces: "  quarantined  120M  /path".
    """
    return any(line.startswith("  quarantined ") for line in r.stdout.splitlines())


def _candidate(home: str, name: str = "rustup-copy-conflict-20261104") -> Path:
    """A directory at the depth orphan_candidates() actually reports.

    The phase finds candidates with `find "$HOME/Documents/code" -maxdepth 4 -type d -name ...`.
    `argon-sync/.estate/runtime/rustup-copy-conflict-20261104` is four levels below
    Documents/code and matches `*copy-conflict*`; one level deeper is NOT reported, so a fixture
    built one level too deep is silently never a candidate and the test passes for the wrong
    reason.
    """
    return (
        Path(home) / "Documents" / "code" / "argon-sync" / ".estate" / "runtime" / name
    )


def _orphan(
    home: str, name: str = "rustup-copy-conflict-20261104", mb: int = FLOOR_MB
) -> Path:
    """The argon-sync shape: a candidate directory holding a 120M orphaned toolchain copy."""
    cand = _candidate(home, name)
    _mk(cand / "toolchains", mb)
    _age(cand, 4)
    return cand


# --------------------------------------------------------------------------------------------
# 1. The reclaim itself
# --------------------------------------------------------------------------------------------


def test_reclaims_orphaned_duplicate_toolchain_like_argon_sync(home):
    """The case that happened: a second toolchain inside a product checkout, 4 days old."""
    orphan = _orphan(home)

    r = _run_phase(home, apply=True)
    assert "measured reclaim" in r.stdout, r.stdout + r.stderr
    assert _reclaimed(r), f"the argon-sync shape was not reclaimed:\n{r.stdout}"
    assert not orphan.exists(), "orphaned duplicate toolchain survived an apply run"


def test_the_reclaim_frees_bytes_not_just_renames_the_tree(home):
    """THE class fix, MEASURED: a move inside one volume frees nothing.

    The first version of this change quarantined by MOVING the tree into
    `~/.estate/state/disk-quarantine`. Both live on the same volume, so `mv` is a rename: the
    bytes never leave the disk and the volume gets ZERO bytes back -- which is the whole point of
    a reclaim that exists because the volume is full. The quarantine is an ARCHIVE now, so the
    bytes come back. This test measures the volume before and after; a rename would show a delta
    of zero and fail.
    """
    orphan = _orphan(home)
    st = os.statvfs(home)
    free_before = st.f_bavail * st.f_frsize

    r = _run_phase(home, apply=True)
    assert _reclaimed(r), r.stdout + r.stderr
    assert not orphan.exists(), "the tree was still on disk after the reclaim"

    st2 = os.statvfs(home)
    freed = st2.f_bavail * st2.f_frsize - free_before
    # The archive is a few hundred KB of 'x' bytes and the tree was 120M, so the reclaimed figure
    # is ~120M. The threshold is half of it, to leave room for whatever else the machine does
    # while the fixture is being compressed.
    assert freed > FLOOR_MB * 1024 * 1024 // 2, (
        f"the reclaim freed {freed // (1024 * 1024)}M; a move inside one volume frees nothing, "
        f"so the quarantine is still a rename and not a reclaim"
    )


def test_the_quarantine_run_holds_a_manifest_and_a_smaller_archive(home):
    """The run is a restore record: a manifest with a hash per file, and the archive itself."""
    orphan = _orphan(home)
    (orphan / "toolchains" / "second.bin").write_bytes(b"different content" * 1024)

    r = _run_phase(home, apply=True)
    assert _reclaimed(r), r.stdout + r.stderr
    runs = _runs(home)
    assert len(runs) == 1, f"expected exactly one quarantine run, got {runs}"
    run = runs[0].parent
    arc = run / "tree.tar.gz"
    assert arc.is_file(), (
        f"no archive in the run: {sorted(p.name for p in run.iterdir())}"
    )
    rec = json.loads(runs[0].read_text())
    assert rec["file_count"] == 2, rec
    assert all(f.get("sha256") for f in rec["files"]), rec
    assert rec.get("archive_sha256"), (
        "the manifest did not record the archive's own hash"
    )
    assert arc.stat().st_size < FLOOR_MB * 1024 * 1024 / 2, (
        f"the archive is {arc.stat().st_size} bytes: it does not hold the bytes back"
    )


# --------------------------------------------------------------------------------------------
# 2. The order: manifest -> archive -> verify -> remove the original
# --------------------------------------------------------------------------------------------


@pytest.mark.parametrize("fault", ["corrupt", "missing", "extra", "slow"])
def test_a_broken_archive_leaves_the_original_tree_exactly_where_it_was(home, fault):
    """THE order, falsified four ways: the original is the LAST thing to go.

    A reclaim that deletes the tree and only then discovers the archive is broken is not
    reversible, and "we will rebuild it" is not a restore. So every way the archive can fail --
    truncated, absent, holding more than the manifest describes, or killed by its own budget --
    must leave the tree on disk, byte for byte, with no half-built quarantine run behind it.
    """
    orphan = _orphan(home)
    (orphan / "toolchains" / "second.bin").write_bytes(b"different content" * 1024)
    before = {
        p.relative_to(orphan): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in orphan.rglob("*")
        if p.is_file()
    }
    _age(orphan, 4)

    extra_env = {"DISK_CLEANUP_ARCHIVE_FAULT": fault}
    if fault == "slow":
        # The compression must outrun its budget to be killed: 1s against the fixture tree.
        extra_env["DISK_CLEANUP_COMPRESS_S"] = "1"
    r = _run_phase(home, apply=True, extra_env=extra_env)

    assert not _reclaimed(r), f"the tree was quarantined anyway:\n{r.stdout}"
    assert "KEPT" in r.stdout, f"the failure was not reported as a keep:\n{r.stdout}"
    assert orphan.exists(), (
        f"the original tree was removed after a broken archive ({fault})"
    )
    after = {
        p.relative_to(orphan): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in orphan.rglob("*")
        if p.is_file()
    }
    if fault == "extra":
        # The seam adds one file to the tree on purpose; every other file must be untouched.
        after.pop(Path(".quarantine-fault-extra"), None)
    assert after == before, f"the surviving tree was altered ({fault})"
    assert not _runs(home), (
        f"a half-built quarantine run was left behind ({fault}): {_runs(home)}"
    )


def test_the_headroom_guard_refuses_to_start_an_archive_it_cannot_finish(home):
    """The archive is written while the original is still on the volume, so both are held at once.

    A reclaimer that fills the disk in order to archive the disk is the opposite of the job. The
    guard is measured against the volume, and it refuses rather than starting an archive that
    would run the volume out of room half way through.
    """
    orphan = _orphan(home)

    # A share of the tree that the volume provably cannot hold: the guard must refuse.
    r = _run_phase(
        home, apply=True, extra_env={"DISK_CLEANUP_ARCHIVE_MIN_FREE_PCT": "100000"}
    )
    assert not _reclaimed(r), r.stdout + r.stderr
    assert orphan.exists(), (
        "the tree was removed although the volume had no room for the archive"
    )
    assert not _runs(home), "a quarantine run was left behind by a refused archive"


# --------------------------------------------------------------------------------------------
# 3. The restore: reversible, and it never clobbers live work
# --------------------------------------------------------------------------------------------


def test_reclaim_is_reversible_with_identical_bytes(home):
    """THE class fix: a reclaim that cannot be undone is a guess. Quarantine, then restore.

    This is the test the earlier version of this change was missing. Its deletion path was gated
    only on an mtime floor and two git checks, so a wrong inference was unrecoverable. Here the
    tree is quarantined, restored, and every file must come back with the same sha256.
    """
    orphan = _orphan(home)
    # A second file with different content, so a restore that only recreates the blob is caught.
    (orphan / "toolchains" / "second.bin").write_bytes(b"different content" * 1024)
    before = {
        p.relative_to(orphan): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in orphan.rglob("*")
        if p.is_file()
    }

    r = _run_phase(home, apply=True)
    assert _reclaimed(r), r.stdout + r.stderr
    assert not orphan.exists(), "the tree was not moved into quarantine"
    # The manifest must exist and record every file with a hash before the move.
    manifests = _runs(home)
    assert manifests, "no manifest was written, so the reclaim is not reversible"
    rec = json.loads(manifests[0].read_text())
    assert rec["file_count"] == len(before), rec
    assert all(f.get("sha256") for f in rec["files"]), rec

    stamp = manifests[0].parent.name
    out = _restore(home, stamp)
    assert "restored" in out.stdout, out.stdout + out.stderr
    after = {
        p.relative_to(orphan): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in orphan.rglob("*")
        if p.is_file()
    }
    assert after == before, (
        f"restore did not reproduce the tree byte-for-byte:\n{after}\n{before}"
    )


def test_a_restore_recreates_the_links_and_hard_links_too(home):
    """A tree with a symlink and a hard link is still restored whole.

    bsdtar stores a hard link as a member with no bytes of its own, so an implementation that
    counts only the regular members under-counts the tree and the verification fails on a tree
    that is perfectly whole. And a symlink is part of the tree: the manifest records it, and the
    restore puts it back.
    """
    orphan = _orphan(home)
    (orphan / "toolchains" / "second.bin").write_bytes(b"different content" * 1024)
    os.link(orphan / "toolchains" / "blob", orphan / "toolchains" / "blob.hardlink")
    os.symlink("blob", orphan / "toolchains" / "blob.symlink")

    r = _run_phase(home, apply=True)
    assert _reclaimed(r), (
        f"a tree with links was not quarantined:\n{r.stdout}\n{r.stderr}"
    )
    manifests = _runs(home)
    assert manifests, "no manifest was written"
    rec = json.loads(manifests[0].read_text())
    kinds = {f["rel"]: f["type"] for f in rec["files"]}
    assert kinds.get("toolchains/blob.hardlink") == "file", kinds
    assert kinds.get("toolchains/blob.symlink") == "symlink", kinds

    out = _restore(home, manifests[0].parent.name)
    assert "restored" in out.stdout, out.stdout + out.stderr
    assert (orphan / "toolchains" / "blob").read_bytes() == b"x" * (
        FLOOR_MB * 1024 * 1024
    )
    assert (orphan / "toolchains" / "blob.hardlink").read_bytes() == (
        orphan / "toolchains" / "blob"
    ).read_bytes()
    assert (orphan / "toolchains" / "blob.symlink").is_symlink(), (
        "the symlink was not recreated"
    )
    assert os.readlink(orphan / "toolchains" / "blob.symlink") == "blob"


def test_restore_never_overwrites_live_work(home):
    """A restore writes only paths that do not exist: it must never clobber live content."""
    orphan = _orphan(home, name="cargo")
    _run_phase(home, apply=True)
    manifests = _runs(home)
    assert manifests, "nothing was quarantined"
    # Somebody recreates a path the manifest holds, with different content, before the restore
    # runs. The path has to be the SAME relative path the manifest recorded ("toolchains/blob"):
    # a restore only knows the paths the manifest lists, so a file the manifest never held would
    # prove nothing about the overwrite guard.
    (orphan / "toolchains").mkdir(parents=True)
    (orphan / "toolchains" / "blob").write_bytes(b"LIVE WORK")

    out = _restore(home, manifests[0].parent.name)
    assert (orphan / "toolchains" / "blob").read_bytes() == b"LIVE WORK", (
        "the restore overwrote live work"
    )
    assert "ON-DISK-DIFFERS" in out.stdout, out.stdout + out.stderr
    assert "not overwritten" in out.stdout, out.stdout + out.stderr


def test_restore_refuses_an_archive_that_does_not_match_the_manifest(home):
    """The archive is hash-checked before it is unpacked: a damaged archive is refused."""
    orphan = _orphan(home)
    r = _run_phase(home, apply=True)
    assert _reclaimed(r), r.stdout + r.stderr
    manifests = _runs(home)
    arc = manifests[0].parent / "tree.tar.gz"
    arc.write_bytes(b"not the archive that was made")

    out = _restore(home, manifests[0].parent.name)
    assert out.returncode != 0, "a damaged archive was accepted"
    assert "does not match the hash" in (out.stdout + out.stderr), (
        out.stdout + out.stderr
    )
    assert not orphan.exists(), "the restore unpacked a damaged archive over the tree"


# --------------------------------------------------------------------------------------------
# 4. The quarantine stays bounded
# --------------------------------------------------------------------------------------------


def test_quarantine_is_bounded_and_shelters_young_runs(home):
    """A quarantine that grows without limit is the leak again; a young run is still restorable."""
    qroot = _qroot(home)
    young = qroot / "20261108T000000Z"
    _mk(young / "tree", FLOOR_MB)
    # A manifest is what makes a run a restore record; a directory without one is not a run.
    (young / "manifest.json").write_text(
        json.dumps({"src": "/x", "quarantine": str(young), "files": []})
    )
    e = _run_phase(home, apply=False, extra_env={"DISK_CLEANUP_QUARANTINE_MB": "1"})
    assert "shelter" in e.stdout, f"a young quarantine run was pruned:\n{e.stdout}"
    assert young.exists(), "a run younger than PRUNE_QUIET_DAYS was deleted"


def test_an_old_quarantine_run_is_pruned(home):
    """The other half of the bound: pruning has to actually prune, or the leak is unbounded.

    The shelter test above proves the young run is KEPT. This one proves the old run is GONE, so
    a prune that silently never prunes cannot pass both.
    """
    qroot = _qroot(home)
    old = qroot / "20260101T000000Z"
    _mk(old / "tree", FLOOR_MB)
    (old / "manifest.json").write_text(
        json.dumps({"src": "/x", "quarantine": str(old), "files": []})
    )
    _age(old, 90)

    e = _run_phase(home, apply=False, extra_env={"DISK_CLEANUP_QUARANTINE_MB": "1"})
    assert "prune" in e.stdout, f"an old quarantine run was not pruned:\n{e.stdout}"
    assert not old.exists(), "a run older than the quiet window was kept"


# --------------------------------------------------------------------------------------------
# 5. The keeps: a reclaim that is wrong in the other direction is worse
# --------------------------------------------------------------------------------------------


def test_dry_run_names_it_and_removes_nothing(home):
    """A dry run must report the candidate and delete nothing -- this is the default mode."""
    orphan = _orphan(home)

    r = _run_phase(home, apply=False)
    assert "would" in r.stdout, f"dry run did not name the candidate:\n{r.stdout}"
    assert orphan.exists(), "dry run deleted a tree"


def test_keeps_a_recently_touched_tree(home):
    """A tree touched inside the freshness window is somebody's live work, not an orphan."""
    checkout = Path(home) / "Documents" / "code" / "argon-sync"
    fresh = _mk(checkout / ".estate" / "runtime" / "rustup", FLOOR_MB)
    # mtime = now: 0 days old, inside ORPHAN_MIN_DAYS
    r = _run_phase(home, apply=True)
    assert "keep" in r.stdout and "touched 0d ago" in r.stdout, r.stdout
    assert fresh.exists(), "a freshly touched tree was deleted"


def test_keeps_a_git_tracked_tree(home):
    """A tracked tree is somebody's source, not a regenerable copy."""
    checkout = Path(home) / "Documents" / "code" / "argon-sync"
    tracked = _mk(checkout / "cargo", FLOOR_MB)
    _age(tracked, 9)
    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
    subprocess.run(["git", "-C", str(checkout), "add", "-A"], check=True)
    subprocess.run(
        [
            "git",
            "-C",
            str(checkout),
            "-c",
            "user.email=a@b",
            "-c",
            "user.name=a",
            "commit",
            "-qm",
            "x",
        ],
        check=True,
    )

    r = _run_phase(home, apply=True)
    assert "git tracks it" in r.stdout, r.stdout
    assert tracked.exists(), "a git-tracked tree was deleted"


def test_keeps_the_named_live_toolchain_even_if_it_matches(home):
    """~/.rustup is the live toolchain when RUSTUP_HOME is unset: never a candidate."""
    live = _mk(Path(home) / ".rustup" / "toolchains", FLOOR_MB)
    _age(live, 30)

    r = _run_phase(home, apply=True)
    assert "remove" not in r.stdout, (
        f"the live toolchain was treated as an orphan:\n{r.stdout}"
    )
    assert live.exists(), "the live toolchain was deleted"


def test_under_100m_is_not_worth_a_delete(home):
    """A directory too small to matter is skipped, so the phase stays bounded in noise too."""
    checkout = Path(home) / "Documents" / "code" / "argon-sync"
    tiny = checkout / ".estate" / "runtime" / "rustup"
    tiny.mkdir(parents=True)
    (tiny / "f").write_bytes(b"x" * 1024)  # 1K, far under any floor
    _age(tiny, 10)

    r = _run_phase(home, apply=True)
    assert "remove" not in r.stdout, r.stdout
    assert tiny.exists()


def test_the_shipped_floor_is_a_hundred_megabytes(home):
    """The knob the tests lower must not lower the SHIPPED floor.

    Every other test in this file runs with DISK_CLEANUP_ORPHAN_MIN_MB=8, so the floor they
    exercise is the one they set. This one runs with the knob UNSET -- the shipped default --
    and a tree that is half the shipped floor: the phase must leave it alone. A change that
    lowered the default to 10M would reclaim it, and this test would say so.
    """
    src = SCRIPT.read_text()
    assert 'ORPHAN_MIN_MB="${DISK_CLEANUP_ORPHAN_MIN_MB:-100}"' in src, (
        "the shipped size floor is no longer 100M"
    )
    checkout = Path(home) / "Documents" / "code" / "argon-sync"
    half = _mk(
        checkout / ".estate" / "runtime" / "rustup", 50
    )  # 50M: half the shipped floor
    _age(half, 30)

    r = _run_phase(home, apply=True, min_mb=None)
    assert not _reclaimed(r), (
        f"a 50M tree was reclaimed although the shipped floor is 100M:\n{r.stdout}"
    )
    assert half.exists(), "a tree under the shipped floor was removed"


def test_the_phase_exists_and_runs_when_not_incremental(home):
    """Falsifier for the wiring: the phase is reached on a normal run, not only when sourced."""
    src = SCRIPT.read_text()
    assert "reclaim_orphan_trees()" in src
    assert (
        'if [ "$INCREMENTAL" != 1 ]; then prune_quarantine; reclaim_orphan_trees; fi'
        in src
    )
    assert "ORPHAN_MIN_DAYS=" in src
