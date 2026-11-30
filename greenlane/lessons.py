"""Lessons the machine records, so no agent has to remember to.

Founder, 2026-11-30: "why do we leave it to agents to record learning", "why can't the machine force
it", "I don't want anything risked in agents forgetting", "must enforce across all agents and
harness now", "machine driven".

Until this file, a lesson existed only if the agent that learned it chose to call `remember`, and
that memory lived in one SQLite file on one laptop. #6161 (estate events become memory
automatically) was designed on NATS, which died with OKE.

What the machine records. When a lane lands, every commit on it that a check failed, and that a
later commit on the same lane fixed, is one lesson: what failed (the failing check run's own
failure annotations, which lane-tests writes per failing test), the commit that fixed it, the paths
the fix touched, the claim and the agent (from the commit's own trailers). The engine writes them
to refs/greenlane/lessons (lessons.jsonl) after the land, from GitHub Actions, so a lesson exists
whether or not any agent remembered, whichever harness the agent ran in, and with the laptop off.

Shape. `derive` and `merge` are pure; `record` is the thin I/O. A lesson append that fails never
blocks or undoes a land (the land is the proven thing); the caller prints it as
FM:greenlane.lessons-not-recorded, never swallowed. The ref is written compare-and-swap, like
refs/greenlane/state: a concurrent writer costs a retry, never a lost lesson. A lesson's identity
is (lane, red commit), so replaying a land appends nothing (AGENTS.md section 9 principle 12).
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Callable, Optional

LESSONS_REF = "refs/greenlane/lessons"
LESSONS_FILE = "lessons.jsonl"
SCHEMA = "estate-lesson.v1"
# Budgets (AGENTS.md section 9 principle 7): a lane longer than this records its newest commits
# only, and a red commit keeps at most this many failure lines. Both are counted in the lesson.
MAX_COMMITS = 40
MAX_FAILURES = 10
MAX_MESSAGE = 400
PUSH_TRIES = 3

# Annotations that say a job failed without saying why: they are not a lesson.
_NOISE = (
    re.compile(r"^Process completed with exit code \d+\.?$"),
    re.compile(r"^the selected tests failed"),
)
_TRAILER = re.compile(r"^(Claim|Agent):[ \t]*(\S[^\n]*)$", re.M)


def lesson_id(lane: str, red_sha: str) -> str:
    return hashlib.sha256(f"{lane}\n{red_sha}".encode()).hexdigest()[:16]


def trailers(message: str) -> dict[str, str]:
    """The Claim and Agent trailers a lane commit carries (lane-push-api stamps both); last wins."""
    out: dict[str, str] = {}
    for key, value in _TRAILER.findall(message or ""):
        out[key.lower()] = value.strip()
    return out


def is_noise(message: str) -> bool:
    text = (message or "").strip()
    return not text or any(p.search(text) for p in _NOISE)


def derive(
    lane: str,
    commits: list[dict],
    failures: dict[str, list[dict]],
    paths: dict[str, list[str]],
    landed: str,
    landed_at: str,
) -> list[dict]:
    """One lesson per red commit that a later commit on the lane fixed.

    commits: the lane's own commits, oldest first, each {"sha", "message"}.
    failures: sha -> the failures its checks reported ({"check", "message", "url"}); a commit with
      none is not red.
    paths: sha -> the paths that commit changed.
    The fix of a red commit is the first later commit that is not red, else the lane's last commit
    (the one that landed). Its fix_paths are every path changed after the red commit up to and
    including the fix, because each of those commits is part of what made it green.
    """
    shas = [c["sha"] for c in commits]
    messages = {c["sha"]: c.get("message") or "" for c in commits}
    lessons: list[dict] = []
    for i, sha in enumerate(
        shas[:-1]
    ):  # the last commit is the landed head: nothing after it
        red = failures.get(sha) or []
        if not red:
            continue
        j = next(
            (k for k in range(i + 1, len(shas)) if not failures.get(shas[k])),
            len(shas) - 1,
        )
        fix = shas[j]
        touched = sorted(
            {p for k in range(i + 1, j + 1) for p in paths.get(shas[k], [])}
        )
        meta = trailers(messages[sha])
        meta.update(trailers(messages[fix]))
        lessons.append(
            {
                "schema": SCHEMA,
                "id": lesson_id(lane, sha),
                "lane": lane,
                "claim": meta.get("claim", ""),
                "agent": meta.get("agent", ""),
                "red_sha": sha,
                "red_subject": messages[sha].splitlines()[0] if messages[sha] else "",
                "failed": red[:MAX_FAILURES],
                "failed_dropped": max(0, len(red) - MAX_FAILURES),
                "fixed_by": fix,
                "fix_subject": messages[fix].splitlines()[0] if messages[fix] else "",
                "fix_paths": touched,
                "landed": landed,
                "landed_at": landed_at,
            }
        )
    return lessons


def merge(existing: str, new: list[dict]) -> tuple[str, int, int]:
    """Append the lessons not already recorded. Returns (text, added, duplicates).

    A line this code cannot parse is kept byte for byte: history is evidence, never rewritten.
    """
    lines = [ln for ln in (existing or "").splitlines() if ln.strip()]
    seen: set[str] = set()
    for ln in lines:
        try:
            seen.add(str(json.loads(ln).get("id", "")))
        except (ValueError, AttributeError):
            continue
    added = duplicates = 0
    for lesson in new:
        if lesson["id"] in seen:
            duplicates += 1
            continue
        seen.add(lesson["id"])
        lines.append(json.dumps(lesson, sort_keys=True, separators=(",", ":")))
        added += 1
    return ("\n".join(lines) + "\n") if lines else "", added, duplicates


def failures_of(gh: Callable, sha: str) -> list[dict]:
    """What the checks on sha reported failing, from each failing run's own annotations."""
    runs = (gh(f"commits/{sha}/check-runs?per_page=100") or {}).get("check_runs") or []
    out: list[dict] = []
    for run in runs:
        if run.get("conclusion") not in ("failure", "timed_out"):
            continue
        name, url = str(run.get("name") or ""), str(run.get("html_url") or "")
        notes = gh(f"check-runs/{run['id']}/annotations?per_page=50") or []
        lines = [
            str(a.get("message") or "").strip()
            for a in notes
            if a.get("annotation_level") == "failure"
            and not is_noise(str(a.get("message") or ""))
        ]
        for msg in lines or [f"{name} failed (no annotation named the cause)"]:
            out.append({"check": name, "message": msg[:MAX_MESSAGE], "url": url})
    return out


def collect(
    git: Callable, gh: Callable, lane: str, head: str, landed: str, landed_at: str
) -> list[dict]:
    """The lessons of one landed lane: its commits not on main, oldest first."""
    shas = git(
        "rev-list",
        "--reverse",
        "--no-merges",
        f"--max-count={MAX_COMMITS}",
        f"{landed}..{head}",
    ).split()
    if len(shas) < 2:
        return []  # a one-commit lane has no red-then-fixed pair
    commits = [{"sha": s, "message": git("log", "-1", "--format=%B", s)} for s in shas]
    failures = {s: f for s in shas[:-1] if (f := failures_of(gh, s))}
    if not failures:
        return []
    paths = {
        s: [
            p
            for p in git(
                "diff-tree", "--no-commit-id", "--name-only", "-r", s
            ).splitlines()
            if p
        ]
        for s in shas
    }
    return derive(lane, commits, failures, paths, landed, landed_at)


def write(git: Callable, run: Callable, lessons: list[dict]) -> tuple[int, int]:
    """Append lessons to LESSONS_REF on origin, compare-and-swap. Returns (added, duplicates).

    With nothing to add the ref is still created when it does not exist, empty: its existence is
    the machine proof that the recorder ran and the App can push it, which an all-green landing
    would otherwise never show (the ship contract's acceptance probe reads it)."""
    last: Optional[Exception] = None
    for _ in range(PUSH_TRIES):
        remote = git("ls-remote", "--refs", "origin", LESSONS_REF).split()
        lease = remote[0] if remote else ""
        existing = ""
        if lease:
            git("fetch", "-q", "origin", f"+{LESSONS_REF}:{LESSONS_REF}")
            existing = git("show", f"{LESSONS_REF}:{LESSONS_FILE}", check=False)
        text, added, duplicates = merge(existing, lessons)
        if not added and lease:
            return 0, duplicates
        blob = run("git", "hash-object", "-w", "--stdin", input=text)
        tree = run("git", "mktree", input=f"100644 blob {blob}\t{LESSONS_FILE}\n")
        parent = ["-p", lease] if lease else []
        commit = run("git", "commit-tree", tree, *parent, "-m", f"lessons: +{added}")
        try:
            git(
                "push",
                "-q",
                f"--force-with-lease={LESSONS_REF}:{lease}",
                "origin",
                f"{commit}:{LESSONS_REF}",
            )
            return added, duplicates
        except RuntimeError as exc:  # another writer moved the ref: re-read and retry
            last = exc
    raise RuntimeError(
        f"lessons: {LESSONS_REF} kept moving across {PUSH_TRIES} tries: {last}"
    )


def record(
    git: Callable,
    run: Callable,
    gh: Callable,
    members: list[tuple[str, str, str]],
    landed_at: str,
) -> tuple[int, int]:
    """Record the lessons of every lane a land just put on main. Returns (added, duplicates)."""
    lessons: list[dict] = []
    for lane, head, landed in members:
        lessons.extend(collect(git, gh, lane, head, landed, landed_at))
    return write(git, run, lessons)
