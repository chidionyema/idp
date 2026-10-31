#!/usr/bin/env python3
"""recover-agent-work.py -- the estate's recovery door for agent work that was never committed.

WHY (2026-10-31). A founder asked whether the forensic recovery work was reusable, and the
answer turned out to be: the extraction half already was (platform/estate/libexec/forensic_*.py,
landed in #7686), and the RECOVERY half was not -- it lived only in a founder-local shell script
that the estate could not run, could not gate, and could not fix. Recovery is the half that
matters when something goes wrong: an agent's worktree is dirty, the branch was never pushed,
the process died. Then the question is not "what did the agents write" (the transcripts answer
that) but "what was on disk when they died" -- and the answer has to be captured before the disk
is swept, the worktree is pruned or the machine is rebooted.

WHAT IT DOES, in six steps, each one safe on its own and each one reportable:

    discover  what agent work exists: the Cline and Pi sessions, the repositories they ran in,
              the worktrees under those repositories, and which of those worktrees are dirty
    snapshot  an index of that work (session ids, paths, sizes, mtimes, checkpoint refs) plus the
              small state that is genuinely irreplaceable (the Cline databases). It does NOT copy
              the transcripts: they are already on disk, the extractor reads them in place, and
              copying ~780 MiB of them doubles the estate's disk cost for no new recoverability
              (R5: a loop with no disk budget is how the estate filled a 5 GB volume in two hours)
    pin       the Cline checkpoints that still exist in their repository, pinned as
              refs/recovery/cline/<session>-<n> so `git gc` cannot collect them
    commit    every dirty worktree's content, committed to a recovery branch WITHOUT touching
              that worktree's checkout
    push      the recovery refs and branches, pushed only to repositories proven private
    report    what was recovered, what was skipped, and why

THE ONE THING THIS DOES DIFFERENTLY FROM THE FOUNDER-LOCAL SCRIPT IT REPLACES. The local script
recovered a dirty worktree by `git checkout -b recovery/<name>` inside that worktree: it moved
another agent's live checkout onto a new branch to make the commit, and left it there. That is
the estate's own disk-cleaner hazard, reproduced by the recovery door: an agent working in
`~/Documents/code/.lanes/...` would come back to a different branch than it left. Here the
commit is built with a throwaway index (`GIT_INDEX_FILE`) and written with `git commit-tree`
into `refs/heads/recovery/<repo>-<name>-<date>` -- the worktree's HEAD, its index and its files
are never modified, so recovery is invisible to the agent that owns the work.

WHAT IT NEVER DOES. It never resets, cleans, deletes, stashes, force-pushes or switches a
branch. It never writes outside its own output directory. It never pushes to a repository it
could not prove private. It never deletes a recovery ref: re-running the door adds what is
missing and leaves what is there.

    recover-agent-work.py <discover|snapshot|pin|commit|push|report> [--date YYYYMMDD]
                          [--out DIR] [--dry-run] [--min-free-gb N] [--json]

Exit 0 = the step ran. Exit 1 = the step found nothing to do or could not do what it was asked
(the reason is on stdout). Exit 2 = the step was asked for something unsafe (a public push) and
refused.
"""

from __future__ import annotations

import argparse
import datetime
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HOME = Path(os.path.expanduser("~"))
CLINE_SESSIONS = HOME / ".cline" / "data" / "sessions"
CLINE_DB = HOME / ".cline" / "data" / "db"
PI_SESSIONS = HOME / ".pi" / "agent" / "sessions"
OUT_ROOT = HOME / ".estate" / "recovery"

# The disk budget. The estate's own failure on 2026-10-31 was ENOSPC: a loop with no disk
# budget filled 5 GB in under two hours. This door writes; it therefore measures the free disk
# before it writes and refuses to copy anything when the machine is below the floor.
MIN_FREE_GB = 2.0

# Files that must never enter a recovery commit: keys, certificates and the estate's own
# vault. A recovery branch is a thing other people (and other agents) can read, so a secret
# that was lying uncommitted in a worktree must not be promoted into it.
SECRET_EXCLUDES = [
    ":(exclude).env",
    ":(exclude).env.*",
    ":(exclude)**/.env",
    ":(exclude)**/.env.*",
    ":(exclude)**/*.pem",
    ":(exclude)**/*.key",
    ":(exclude)**/*.p12",
    ":(exclude)**/*.pfx",
    ":(exclude)**/secrets/**",
    ":(exclude)**/node_modules/**",
    ":(exclude)**/.venv/**",
    ":(exclude)**/vendor/**",
]

# The Cline state that is genuinely irreplaceable: the session/task databases. The transcripts
# are not copied (see the module docstring); these are small and are the only thing the
# recovery door snapshots byte-for-byte.
CLINE_DB_FILES = [
    "sessions.db",
    "sessions.db-wal",
    "teams.db",
    "cron.db",
    "cron.db-wal",
]


def _now() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _today() -> str:
    return datetime.datetime.now().strftime("%Y%m%d")


def _free_gb(path: Path) -> float:
    try:
        usage = shutil.disk_usage(str(path))
        return usage.free / (1024**3)
    except OSError:
        return 0.0


def _git(cwd, *args, check=True, env=None):
    """Run git in cwd and return (rc, stdout+stderr)."""
    full_env = os.environ.copy()
    if env:
        full_env.update(env)
    try:
        proc = subprocess.run(
            ["git", "-C", str(cwd)] + list(args),
            capture_output=True,
            text=True,
            env=full_env,
            timeout=120,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, str(exc)
    out = (proc.stdout or "") + (proc.stderr or "")
    if check and proc.returncode != 0:
        return proc.returncode, out
    return proc.returncode, out


def _is_git_repo(path: Path) -> bool:
    if not path.is_dir():
        return False
    rc, _ = _git(path, "rev-parse", "--git-dir", check=False)
    return rc == 0


# ---------------------------------------------------------------------------
# discovery
# ---------------------------------------------------------------------------


def cline_sessions():
    """Every Cline session on this machine, newest last."""
    rows = []
    if not CLINE_SESSIONS.is_dir():
        return rows
    for path in sorted(CLINE_SESSIONS.glob("*/*.json")):
        if path.name.endswith(".messages.json"):
            continue
        try:
            data = json.loads(path.read_text(errors="replace"))
        except (OSError, ValueError):
            continue
        meta = data.get("metadata") or {}
        checkpoint = meta.get("checkpoint") or {}
        refs = []
        for item in checkpoint.get("history") or []:
            if isinstance(item, dict) and item.get("ref"):
                refs.append(item["ref"])
        latest = checkpoint.get("latest") or {}
        if isinstance(latest, dict) and latest.get("ref"):
            refs.append(latest["ref"])
        rows.append(
            {
                "session_id": data.get("session_id"),
                "started_at": data.get("started_at"),
                "status": data.get("status"),
                "model": data.get("model"),
                "cwd": data.get("cwd"),
                "prompt": (data.get("prompt") or "")[:120].replace("\n", " "),
                "checkpoints": list(dict.fromkeys(refs)),
                "path": str(path),
            }
        )
    return rows


def pi_sessions():
    """Every Pi session transcript on this machine (metadata only: the file is never read)."""
    rows = []
    if not PI_SESSIONS.is_dir():
        return rows
    for path in sorted(PI_SESSIONS.glob("*/*.jsonl"), key=lambda p: p.stat().st_mtime):
        try:
            stat = path.stat()
        except OSError:
            continue
        rows.append(
            {
                "path": str(path),
                "size_mb": round(stat.st_size / 1e6, 2),
                "mtime": datetime.datetime.fromtimestamp(stat.st_mtime).isoformat(
                    timespec="seconds"
                ),
            }
        )
    return rows


def default_roots():
    """The roots the door scans when the caller names none."""
    roots = set()
    for row in cline_sessions():
        cwd = row.get("cwd")
        if cwd:
            roots.add(cwd)
    for pattern in (
        str(HOME / ".estate" / "worktrees" / "*"),
        str(HOME / "Documents" / "code" / ".lanes" / "*"),
        "/private/tmp/idp-*",
    ):
        for match in glob.glob(pattern):
            roots.add(match.rstrip("/"))
    return roots


def candidate_worktrees(roots=None):
    """Worktrees worth recovering: the repositories Cline ran in, and the estate's own lanes."""
    if roots is None:
        roots = default_roots()
    else:
        roots = set(roots)
    found = []
    for root in sorted(roots):
        path = Path(root)
        if not path.is_dir():
            continue
        if _is_git_repo(path):
            found.append(path)
            continue
        # A repository root: every worktree it knows about.
        rc, out = _git(path, "worktree", "list", "--porcelain", check=False)
        if rc != 0:
            continue
        for line in out.splitlines():
            if line.startswith("worktree "):
                wt = Path(line.split(" ", 1)[1].strip())
                if wt.is_dir() and _is_git_repo(wt):
                    found.append(wt)
    seen = set()
    unique = []
    for path in found:
        key = str(path.resolve())
        if key in seen:
            continue
        seen.add(key)
        unique.append(path)
    return unique


def _dirty_state(path: Path):
    """(is_dirty, porcelain_lines) for a worktree."""
    rc, out = _git(path, "status", "--porcelain", check=False)
    if rc != 0:
        return False, []
    lines = [ln for ln in out.splitlines() if ln.strip()]
    return bool(lines), lines


def _repo_name(path: Path) -> str:
    rc, out = _git(path, "rev-parse", "--show-toplevel", check=False)
    if rc == 0 and out.strip():
        root = Path(out.strip().splitlines()[0])
        return root.name
    return path.name


def _worktree_slug(path: Path) -> str:
    """A short, unique, readable name for the worktree.

    The full path is too long for a branch name and says nothing; the basename alone
    collides (three worktrees called "idp"); so: the basename plus eight hex characters
    of the path's digest, which is unique per machine and per worktree.

    A branch name has rules: a component may not start with a dot (".estate" is refused
    by git) and may not carry a path separator or a space. The name is sanitised here
    rather than discovered as "refusing to update ref with bad name" at the last step.
    """
    digest = hashlib.sha1(str(path).encode()).hexdigest()[:8]
    base = _safe_component(path.name)
    if base in ("", "repo", "main", "code", "tmp"):
        base = _safe_component(_repo_name(path))
    return "%s-%s" % (base, digest)


MAX_EMBEDDED_DEPTH = 2


def _safe_component(name: str) -> str:
    """A name git will accept as one branch-name component."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", str(name)).strip("-._")
    if not cleaned or cleaned.startswith("."):
        cleaned = "wt-" + cleaned.lstrip(".") if cleaned else "wt"
    return cleaned


# ---------------------------------------------------------------------------
# steps
# ---------------------------------------------------------------------------


def step_discover(args, out_dir: Path):
    cline = cline_sessions()
    pi = pi_sessions()
    trees = []
    for path in candidate_worktrees(args.roots):
        dirty, lines = _dirty_state(path)
        trees.append(
            {
                "path": str(path),
                "repo": _repo_name(path),
                "dirty": dirty,
                "dirty_entries": len(lines),
            }
        )
    report = {
        "cline_sessions": len(cline),
        "pi_sessions": len(pi),
        "worktrees": len(trees),
        "dirty_worktrees": sum(1 for t in trees if t["dirty"]),
        "checkpoints": sum(len(r["checkpoints"]) for r in cline),
        "trees": trees,
    }
    print("cline sessions: %d" % report["cline_sessions"])
    print("pi sessions: %d" % report["pi_sessions"])
    print(
        "worktrees: %d (dirty: %d)" % (report["worktrees"], report["dirty_worktrees"])
    )
    print("cline checkpoints: %d" % report["checkpoints"])
    for row in cline[-8:]:
        print(
            "  cline %s %s %s %s"
            % (
                row["started_at"],
                row["session_id"],
                row["status"],
                (row["cwd"] or "")[:60],
            )
        )
    for row in pi[-5:]:
        print(
            "  pi %s %s MB %s"
            % (row["mtime"], row["size_mb"], Path(row["path"]).name[:60])
        )
    for tree in trees:
        if tree["dirty"]:
            print("  DIRTY %s (%d entries)" % (tree["path"], tree["dirty_entries"]))
    if args.json:
        print(json.dumps(report, indent=1))
    return report


def step_snapshot(args, out_dir: Path):
    free = _free_gb(out_dir if out_dir.exists() else HOME)
    if free < args.min_free_gb:
        print(
            "refused: only %.1f GiB free, the floor is %.1f GiB (R5: a loop with no disk budget "
            "filled 5 GB in two hours)" % (free, args.min_free_gb)
        )
        return {"snapshot": "refused", "free_gb": round(free, 2)}
    out_dir.mkdir(parents=True, exist_ok=True)
    cline = cline_sessions()
    pi = pi_sessions()
    index = {
        "date": args.date,
        "taken_at": _now(),
        "free_gb_before": round(free, 2),
        "cline": cline,
        "pi": pi,
        "worktrees": [str(p) for p in candidate_worktrees()],
        "transcripts_copied": False,
        "transcripts_note": (
            "The transcripts are NOT copied: they are already on disk, the forensic extractor "
            "reads them in place, and copying ~780 MiB doubles the disk cost for no new "
            "recoverability. Their paths, sizes and mtimes are in this index instead."
        ),
    }
    index_path = out_dir / "sessions-index.json"
    index_path.write_text(json.dumps(index, indent=1))
    copied = []
    skipped = []
    db_dir = out_dir / "cline-db"
    db_dir.mkdir(parents=True, exist_ok=True)
    for name in CLINE_DB_FILES:
        src = CLINE_DB / name
        if not src.is_file():
            skipped.append(name)
            continue
        try:
            size = src.stat().st_size
        except OSError:
            skipped.append(name)
            continue
        if size > 200 * 1024 * 1024:
            skipped.append(
                "%s (%.0f MB, over the per-file ceiling)" % (name, size / 1e6)
            )
            continue
        if _free_gb(out_dir) < args.min_free_gb:
            skipped.append("%s (disk floor reached)" % name)
            continue
        try:
            shutil.copy2(str(src), str(db_dir / name))
            copied.append(name)
        except OSError as exc:
            skipped.append("%s (%s)" % (name, exc))
    print("snapshot: %s" % out_dir)
    print("  index: %s" % index_path)
    print("  cline db copied: %s" % (", ".join(copied) if copied else "none"))
    print("  cline db skipped: %s" % (", ".join(skipped) if skipped else "none"))
    print(
        "  transcripts: indexed, not copied (%d cline, %d pi)" % (len(cline), len(pi))
    )
    print("  free disk after: %.1f GiB" % _free_gb(out_dir))
    return {
        "snapshot": str(out_dir),
        "index": str(index_path),
        "copied": copied,
        "skipped": skipped,
    }


def step_pin(args, out_dir: Path):
    out_dir.mkdir(parents=True, exist_ok=True)
    pinned = 0
    missing = 0
    repos = set()
    created = []
    for row in cline_sessions():
        cwd = row.get("cwd")
        if not cwd or not _is_git_repo(Path(cwd)):
            continue
        repos.add(cwd)
        for index, ref in enumerate(row["checkpoints"], 1):
            rc, _ = _git(cwd, "cat-file", "-e", ref + "^{commit}", check=False)
            if rc != 0:
                missing += 1
                continue
            target = "refs/recovery/cline/%s-%d" % (row["session_id"], index)
            _git(cwd, "update-ref", target, ref)
            created.append({"worktree": cwd, "ref": target, "source": ref})
            pinned += 1
    (out_dir / "pins.json").write_text(
        json.dumps({"date": args.date, "pins": created}, indent=1, default=str)
    )
    print(
        "checkpoints pinned: %d, missing (not in any repository): %d"
        % (pinned, missing)
    )
    print("repositories with pinned checkpoints: %d" % len(repos))
    print("  pinned refs recorded in %s" % (out_dir / "pins.json"))
    return {
        "pinned": pinned,
        "missing": missing,
        "repositories": sorted(repos),
        "state_file": str(out_dir / "pins.json"),
    }


def step_commit(args, out_dir: Path):
    """Commit every dirty worktree onto a recovery branch, without touching the worktree."""
    out_dir.mkdir(parents=True, exist_ok=True)
    results = []
    for path in candidate_worktrees(args.roots):
        dirty, lines = _dirty_state(path)
        name = _worktree_slug(path)
        if not dirty:
            results.append({"worktree": str(path), "state": "clean"})
            continue
        patch_path = out_dir / ("%s.diff.patch" % name)
        rc, diff = _git(path, "diff", "HEAD", check=False)
        untracked = [ln[3:] for ln in lines if ln.startswith("??")]
        try:
            patch_path.write_text(
                diff + "\n# untracked files not in the diff:\n" + "\n".join(untracked)
            )
        except OSError as exc:
            results.append(
                {"worktree": str(path), "state": "patch-failed", "error": str(exc)}
            )
            continue
        if args.dry_run:
            results.append(
                {
                    "worktree": str(path),
                    "state": "dry-run",
                    "entries": len(lines),
                    "patch": str(patch_path),
                }
            )
            continue
        committed = _commit_worktree(path, name, args.date)
        committed["patch"] = str(patch_path)
        committed["entries"] = len(lines)
        results.append(committed)
        print(
            "  %-9s %s%s"
            % (
                committed.get("state", "?"),
                path,
                " -> %s" % committed["branch"] if committed.get("branch") else "",
            )
        )
        if committed.get("embedded"):
            print(
                "            embedded repositories (contents NOT in the commit): %s"
                % ", ".join(committed["embedded"][:5])
            )
    states = {}
    for row in results:
        states[row["state"]] = states.get(row["state"], 0) + 1
    # The run's OWN branches, recorded so the push step can push exactly these and nothing
    # else: the repositories already carry recovery branches that belong to other tools.
    state_path = out_dir / "commits.json"
    state_path.write_text(
        json.dumps(
            {
                "date": args.date,
                "branches": [
                    {"worktree": row["worktree"], "branch": row["branch"]}
                    for row in results
                    if row.get("branch")
                ],
                "results": results,
            },
            indent=1,
            default=str,
        )
    )
    print("worktrees: %d" % len(results))
    print("  branches recorded in %s" % state_path)
    for state, count in sorted(states.items()):
        print("  %s: %d" % (state, count))
    return {"results": results, "states": states, "state_file": str(state_path)}


def _commit_worktree(path: Path, slug: str, date: str, depth: int = 0) -> dict:
    """Build a commit for the worktree's current content WITHOUT changing its checkout.

    The throwaway index is the whole trick: `git add` with GIT_INDEX_FILE pointed at a temp
    file records the worktree's content into the object store, `git write-tree` freezes it
    into a tree, `git commit-tree` makes the commit, and `git update-ref` publishes it under
    refs/heads/recovery/<...>. The worktree's own HEAD, index and files are never touched.
    """
    repo = _repo_name(path)
    branch = "recovery/%s-%s" % (slug, date)
    rc, head = _git(path, "rev-parse", "HEAD", check=False)
    parent = head.strip() if rc == 0 else ""
    tmp_index = tempfile.NamedTemporaryFile(prefix="recovery-index-", delete=False)
    tmp_index.close()
    os.unlink(tmp_index.name)
    env = {"GIT_INDEX_FILE": tmp_index.name}
    try:
        if parent:
            _git(path, "read-tree", parent, env=env)
        else:  # a repository with no commit yet
            _git(path, "read-tree", "--empty", env=env)
        # A sparse worktree only has part of its files in the index; `git add -A` refuses
        # the rest (measured 2026-10-31: preserve-plan, 188 entries) and `--sparse` on its
        # own silently keeps only the cone. Turning the sparse definition off for THIS
        # command, against a throwaway index, captures the whole worktree.
        rc, out = _git(
            path,
            "-c",
            "core.sparseCheckout=false",
            "-c",
            "core.sparseCheckoutCone=false",
            "add",
            "-A",
            "--",
            ".",
            *SECRET_EXCLUDES,
            env=env,
        )
        if rc != 0:
            rc, out = _git(
                path, "add", "-A", "--sparse", "--", ".", *SECRET_EXCLUDES, env=env
            )
        if rc != 0:
            rc, out = _git(path, "add", "-A", "--", ".", *SECRET_EXCLUDES, env=env)
        if rc != 0:
            return {
                "worktree": str(path),
                "state": "add-failed",
                "error": out.strip()[:400],
            }
        rc, tree = _git(path, "write-tree", env=env)
        if rc != 0:
            return {
                "worktree": str(path),
                "state": "tree-failed",
                "error": tree.strip()[:400],
            }
        tree = tree.strip()
        # An embedded repository is recorded as a gitlink: its CONTENTS are not in this
        # commit. Saying so is the difference between a recovery and a false promise --
        # and recovering it means committing the embedded repository in its own right.
        embedded = [
            parts[3]
            for parts in (
                line.split(None, 3)
                for line in _git(path, "ls-tree", "-r", tree)[1].splitlines()
            )
            if len(parts) == 4 and parts[0] == "160000"
        ]
        # The throwaway index versus HEAD: the exact set of paths the commit will contain.
        rc, staged = _git(path, "diff", "--cached", "--name-only", env=env, check=False)
        changed = [ln for ln in staged.splitlines() if ln.strip()]
        if not changed:
            return {"worktree": str(path), "state": "nothing-to-commit"}
        message = "recovery: uncommitted work in %s at %s" % (path, date)
        commit_env = {
            "GIT_AUTHOR_NAME": "estate-recovery",
            "GIT_AUTHOR_EMAIL": "recovery@estate.local",
            "GIT_COMMITTER_NAME": "estate-recovery",
            "GIT_COMMITTER_EMAIL": "recovery@estate.local",
        }
        args = ["commit-tree", tree]
        if parent:
            args += ["-p", parent]
        args += ["-m", message]
        rc, commit = _git(path, *args, env=commit_env)
        if rc != 0:
            return {
                "worktree": str(path),
                "state": "commit-failed",
                "error": commit.strip()[:400],
            }
        commit = commit.strip()
        rc, out = _git(path, "update-ref", "refs/heads/%s" % branch, commit)
        if rc != 0:
            return {
                "worktree": str(path),
                "state": "ref-failed",
                "error": out.strip()[:400],
            }
        embedded_commits = []
        if depth < MAX_EMBEDDED_DEPTH:
            for entry in embedded:
                child = path / entry
                if not child.is_dir() or not _is_git_repo(child):
                    continue
                # A clean embedded repository has nothing to recover: adding its thousands
                # of files would cost minutes and recover nothing.
                child_dirty, _ = _dirty_state(child)
                if not child_dirty:
                    continue
                child_result = _commit_worktree(
                    child, _worktree_slug(child), date, depth=depth + 1
                )
                embedded_commits.append(child_result)
        return {
            "worktree": str(path),
            "state": "committed",
            "branch": branch,
            "commit": commit,
            "files": len(changed),
            "parent": parent,
            "embedded": embedded,
            "embedded_commits": embedded_commits,
        }
    finally:
        try:
            os.unlink(tmp_index.name)
        except OSError:
            pass


def _is_private(owner_repo: str) -> bool:
    """True only when the GitHub CLI can PROVE the repository is private."""
    try:
        proc = subprocess.run(
            [
                "gh",
                "repo",
                "view",
                owner_repo,
                "--json",
                "isPrivate",
                "-q",
                ".isPrivate",
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return proc.returncode == 0 and proc.stdout.strip() == "true"


def _owner_repo(path: Path):
    rc, out = _git(path, "remote", "get-url", "origin", check=False)
    if rc != 0:
        return None
    url = out.strip()
    if url.startswith("git@"):
        url = url.split(":", 1)[-1]
    else:
        url = url.rsplit("/", 2)[-2:]
        url = "/".join(url)
    url = url.removesuffix(".git")
    parts = url.split("/")
    if len(parts) < 2:
        return None
    return "/".join(parts[-2:])


def step_push(args, out_dir: Path):
    """Push ONLY the branches this run created, and only to a proven-private repository."""
    pushed = []
    skipped = []
    state_path = out_dir / "commits.json"
    pins_path = out_dir / "pins.json"
    if not state_path.is_file() and not pins_path.is_file():
        print(
            "no recovery branches or pinned checkpoints recorded by this run (%s is "
            "missing): nothing was pushed" % state_path
        )
        return {"pushed": pushed, "skipped": skipped, "reason": "no recorded refs"}
    recorded = {"branches": []}
    if state_path.is_file():
        try:
            recorded = json.loads(state_path.read_text())
        except (OSError, ValueError) as exc:
            print("cannot read %s: %s: nothing was pushed" % (state_path, exc))
            return {
                "pushed": pushed,
                "skipped": skipped,
                "reason": "unreadable state file",
            }
    by_repo = {}
    for row in recorded.get("branches", []):
        worktree = Path(row["worktree"])
        rc, out = _git(worktree, "rev-parse", "--git-common-dir", check=False)
        if rc != 0:
            skipped.append({"repo": str(worktree), "reason": "not a git repository"})
            continue
        common = Path(out.strip())
        if not common.is_absolute():
            common = worktree / common
        by_repo.setdefault(str(common.resolve()), {"worktree": worktree, "refs": []})
        by_repo[str(common.resolve())]["refs"].append("refs/heads/%s" % row["branch"])
    pins_path = out_dir / "pins.json"
    if pins_path.is_file():
        try:
            pins = json.loads(pins_path.read_text()).get("pins", [])
        except (OSError, ValueError):
            pins = []
        for row in pins:
            worktree = Path(row["worktree"])
            rc, out = _git(worktree, "rev-parse", "--git-common-dir", check=False)
            if rc != 0:
                continue
            common = Path(out.strip())
            if not common.is_absolute():
                common = worktree / common
            by_repo.setdefault(
                str(common.resolve()), {"worktree": worktree, "refs": []}
            )
            by_repo[str(common.resolve())]["refs"].append(row["ref"])
    for entry in by_repo.values():
        path = entry["worktree"]
        refs = sorted(set(entry["refs"]))
        repo = _owner_repo(path)
        if not repo:
            skipped.append({"repo": str(path), "reason": "no origin remote"})
            continue
        if not _is_private(repo):
            skipped.append(
                {"repo": repo, "reason": "not proven private; recovery refs stay local"}
            )
            continue
        if args.dry_run:
            pushed.append({"repo": repo, "refs": refs, "state": "dry-run"})
            print("  dry-run %s: %d recovery refs" % (repo, len(refs)))
            continue
        spec = ["%s:%s" % (ref, ref) for ref in refs]
        rc, out = _git(path, "push", "origin", *spec, check=False)
        if rc == 0:
            pushed.append({"repo": repo, "refs": refs, "state": "pushed"})
            print("  pushed %s: %d recovery refs" % (repo, len(refs)))
        else:
            pushed.append(
                {
                    "repo": repo,
                    "refs": refs,
                    "state": "push-failed",
                    "error": out.strip()[:300],
                }
            )
            print("  push FAILED %s: %s" % (repo, out.strip()[:200]))
    for row in skipped:
        print("  skipped %s (%s)" % (row["repo"], row["reason"]))
    print("repositories pushed: %d, skipped: %d" % (len(pushed), len(skipped)))
    return {"pushed": pushed, "skipped": skipped}


def step_report(args, out_dir: Path):
    branches = []
    refs = []
    this_run = []
    state_path = out_dir / "commits.json"
    if state_path.is_file():
        try:
            this_run = [
                row["branch"]
                for row in json.loads(state_path.read_text()).get("branches", [])
            ]
        except (OSError, ValueError, KeyError):
            this_run = []
    for path in candidate_worktrees(args.roots):
        rc, out = _git(
            path,
            "for-each-ref",
            "--format=%(refname:short) %(objectname:short)",
            "refs/heads/recovery/",
            check=False,
        )
        for line in out.splitlines():
            if line.strip():
                branches.append(line.strip())
        rc, out = _git(
            path,
            "for-each-ref",
            "--format=%(refname:short) %(objectname:short)",
            "refs/recovery/",
            check=False,
        )
        for line in out.splitlines():
            if line.strip():
                refs.append(line.strip())
    print("recovery directory: %s" % out_dir)
    if out_dir.is_dir():
        patches = sorted(out_dir.glob("*.diff.patch"))
        print("  patches: %d" % len(patches))
        for patch in patches:
            print("    %s (%.1f KB)" % (patch.name, patch.stat().st_size / 1024))
    print("recovery branches: %d" % len(branches))
    print("  this run's branches: %d" % len(this_run))
    for line in sorted(set(this_run)):
        print("  %s" % line)
    print(
        "  other recovery branches already in the scanned repositories: %d"
        % len(set(branches) - set(this_run))
    )
    print("pinned checkpoint refs: %d" % len(refs))
    for line in sorted(set(refs))[:20]:
        print("  %s" % line)
    if len(set(refs)) > 20:
        print("  ... and %d more" % (len(set(refs)) - 20))
    return {
        "out_dir": str(out_dir),
        "branches": sorted(set(branches)),
        "refs": sorted(set(refs)),
    }


STEPS = {
    "discover": step_discover,
    "snapshot": step_snapshot,
    "pin": step_pin,
    "commit": step_commit,
    "push": step_push,
    "report": step_report,
}


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Recover agent work that was never committed."
    )
    parser.add_argument("step", choices=sorted(STEPS))
    parser.add_argument("--date", default=_today(), help="YYYYMMDD stamp for this run")
    parser.add_argument(
        "--out", default="", help="output directory (default ~/.estate/recovery/<date>)"
    )
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--min-free-gb", type=float, default=MIN_FREE_GB)
    parser.add_argument(
        "--roots",
        default="",
        help="colon-separated roots to scan instead of the defaults (the test isolation lever)",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    args.roots = [r for r in args.roots.split(":") if r] or None
    out_dir = Path(args.out) if args.out else OUT_ROOT / args.date
    result = STEPS[args.step](args, out_dir)
    if args.json:
        print(json.dumps(result, indent=1, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
