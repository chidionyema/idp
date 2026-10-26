#!/usr/bin/env python3
"""work-inflight -- the board of work in flight that is not operational yet.

WHY (founder, 2026-10-26). "we need to track all work zealously ... a lot of critical work needs
to be driven to fully operational ... this exercise if possible should be a reusable intent so easy
to track all work ... in case we have these failures mid session and on place to reason about work
in flight not yet operational."

The estate already has two halves of this answer and no join. `bin/estate-work-status` knows who
holds what (the CLAIM comment, its heartbeat, its paths). `estate-execute work-audit` knows what
never reached main (LOST / PARTIAL / LANDED over branches, worktrees, stashes, PRs). Neither one
answers the question a lead engineer actually asks at 18:00 on the day the laptop died: *what is
still in flight, how close is it to running, and what is the next move for each piece?*

So this joins them and writes the answer down where a later session can pick it up:

  LIVE        a claim with a heartbeat inside 2h -- another agent is holding it right now
  RECOVERABLE the content is not on main, but it still exists somewhere (a branch, a worktree, a
              stash, a preserved backup/* ref) and can be finished
  LANDED      the content is on main (patch-equivalent, or an ancestor of origin/main)
  DEAD        not on main and not recoverable: the content is gone (audit LOST / REMOVED)

For every unlanded item it also measures the distance to operational -- the smallest honest
description of what is still missing -- because "what is still missing" is the only thing a
session can act on.

READ-ONLY apart from `git fetch` and the files it writes under ~/.estate/results/work-inflight/.

    python3 work-inflight.py [days] [github] [repos]

    days      window in days (default 2)
    github    comma separated repos for claims (default chidionyema/idp)
    repos     comma separated local repo names under ~/Documents/code (default idp)

Output: ~/.estate/results/work-inflight/latest.json, <stamp>.json and latest.md; the board is also
printed to stdout so the caller can reason from it without opening a file.
"""

from __future__ import annotations

import datetime
import fnmatch
import json
import pathlib
import re
import shutil
import subprocess
import sys
import time

HOME = pathlib.Path.home()
RESULTS = HOME / ".estate" / "results" / "work-inflight"
TRACKER = HOME / ".estate" / "runtime" / "idp" / "bin" / "estate-work-status"
AUDIT = HOME / ".estate" / "work-audit" / "latest.json"
CLAIM_LIVE_S = 7200  # two hours: after that a claim is stale and may be taken over
CLAIM_CACHE_S = (
    120  # the tracker costs about half a minute; a rerun should not pay it again
)
BUDGET_S = 85.0  # the executor's door is 100s; leave room for the print
RUNTIME_REPO = (
    HOME / ".estate" / "runtime" / "idp"
)  # the estate's own checkout of the platform
INSTALLED_INTENTS = (
    HOME / ".estate" / "intents"
)  # the intents the executor can actually run
INSTALLED_LIBEXEC = HOME / ".estate" / "libexec"  # the helpers the intents call


def run(args, cwd=None, timeout=25):
    """(rc, out) for a command. Never raises: a missing tool is a fact, not a crash."""
    try:
        p = subprocess.run(
            args,
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except FileNotFoundError:
        return 127, f"{args[0]}: not found"
    except subprocess.TimeoutExpired:
        return 124, f"{args[0]}: timed out after {timeout}s"


def git(repo, *args, timeout=25):
    return run(["git", "-C", str(repo)] + list(args), timeout=timeout)


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc)


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat()


def parse_ts(text):
    try:
        return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def parse_date(text):
    """A bare date (the audit's `closed` field) as a UTC timestamp."""
    try:
        return (
            datetime.datetime.fromisoformat(str(text)[:10])
            .replace(tzinfo=datetime.timezone.utc)
            .timestamp()
        )
    except Exception:
        return None


# --------------------------------------------------------------------------- repos


def repo_paths(names):
    out = {}
    for name in names:
        for cand in (HOME / "Documents" / "code" / name, HOME / name):
            if (cand / ".git").exists():
                out[name] = cand
                break
    return out


# --------------------------------------------------------------------------- claims


def load_claims():
    """The estate's own claim table, if the tracker is installed.

    The tracker reads GitHub and costs about half a minute; a short cache keeps a rerun cheap
    without going stale enough to mislead (a claim's heartbeat is measured in hours).
    """
    cache = RESULTS / "claims-cache.json"
    try:
        if cache.exists() and time.time() - cache.stat().st_mtime < CLAIM_CACHE_S:
            claims = json.loads(cache.read_text()).get("claims") or []
            return claims, _by_issue(claims)
    except Exception:
        pass
    exe = shutil.which("estate-work-status") or (TRACKER if TRACKER.exists() else None)
    if not exe:
        return [], {}
    rc, out = run([exe, "--json"], timeout=60)
    if rc != 0:
        return [], {}
    try:
        data = json.loads(out)
    except Exception:
        return [], {}
    claims = data.get("claims") or []
    try:
        RESULTS.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps({"at": time.time(), "claims": claims}))
    except OSError:
        pass
    return claims, _by_issue(claims)


def _by_issue(claims):
    by_issue = {}
    for c in claims:
        num = int(c.get("issue", 0))
        old = by_issue.get(num)
        # One issue can carry several claims; the freshest heartbeat is the live one.
        if old is None or _age(c) < _age(old):
            by_issue[num] = c
    return by_issue


def _age(c):
    age = c.get("heartbeat_age_s")
    try:
        return float(age)
    except (TypeError, ValueError):
        return 10**9


def claim_state(c):
    """LIVE / STALE from the claim's own heartbeat, not from its label."""
    if not c:
        return "NONE"
    age = c.get("heartbeat_age_s")
    if age is None:
        return "STALE"
    return "LIVE" if float(age) < CLAIM_LIVE_S else "STALE"


# --------------------------------------------------------------------------- audit


def load_audit():
    """The estate's own lost-work measurement: (by name, pull requests)."""
    if not AUDIT.exists():
        return {}, []
    try:
        data = json.loads(AUDIT.read_text())
    except Exception:
        return {}, []
    items = data.get("items") or data.get("work") or []
    out = {}
    prs = []
    for it in items:
        if not isinstance(it, dict):
            continue
        v = it.get("verdict") or it.get("state") or ""
        for key in (
            it.get("ref"),
            it.get("branch"),
            it.get("name"),
            it.get("path"),
            it.get("where"),
        ):
            if key:
                out.setdefault(str(key), v)
        if it.get("kind") == "pr" and str(it.get("where", "")).startswith("#"):
            prs.append(it)
    return out, prs


# --------------------------------------------------------------------------- git facts


def origin_refs(repo):
    rc, out = git(
        repo, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"
    )
    if rc != 0:
        return set()
    return {
        line.strip()[len("origin/") :]
        for line in out.splitlines()
        if line.strip().startswith("origin/")
    }


def branch_rows(repo, since_ts, refs):
    """Every local branch touched inside the window, with what is still not on main."""
    rc, out = git(
        repo,
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname:short)|%(committerdate:unix)|%(objectname)|%(contents:subject)",
        "refs/heads",
    )
    if rc != 0:
        return []
    rows = []
    for line in out.splitlines():
        parts = line.split("|", 3)
        if len(parts) < 3:
            continue
        name, ts, sha = parts[0], parts[1], parts[2]
        subject = parts[3] if len(parts) > 3 else ""
        try:
            ts = float(ts)
        except ValueError:
            continue
        if ts < since_ts:
            continue
        rows.append(
            {
                "kind": "branch",
                "name": name,
                "sha": sha[:9],
                "subject": subject,
                "touched": iso(ts),
                "on_origin": name in refs,
                "preserved": name.startswith("backup/"),
            }
        )
    return rows


CHERRY_LIMIT = 300  # beyond this the patch-id walk costs more than the answer is worth
WALK_LIMIT = 80  # beyond this the per-commit file walk is not worth the seconds


def _ephemeral(path):
    """A checkout that is a build artifact rather than somebody's work."""
    p = str(path)
    return (
        "/.estate/harness/" in p
        or p.startswith("/private/tmp/")
        or p.startswith("/tmp/")
        or "/node_modules/" in p
    )


def landed_facts(repo, ref, main):
    """How much of this ref is already on main, and how many lines it still adds.

    `git cherry` compares by patch id, so a squash-merged branch reads as landed even though its
    commit ids differ -- the thing that makes a naive ahead-count lie. It is also the expensive
    walk, so it is only run for refs close enough to main that the answer changes; a ref thousands
    of commits away is UNLANDED by counting alone.
    """
    rc, cnt = git(repo, "rev-list", "--count", f"{main}..{ref}", timeout=40)
    try:
        ahead = int(cnt.strip())
    except ValueError:
        ahead = None
    if ahead == 0:
        return {
            "verdict": "LANDED",
            "unlanded_commits": 0,
            "landed_commits": 0,
            "added": 0,
        }
    if ahead is None:
        return {
            "verdict": "UNKNOWN",
            "unlanded_commits": 0,
            "landed_commits": 0,
            "added": 0,
        }
    if ahead > CHERRY_LIMIT:
        return {
            "verdict": "UNLANDED",
            "unlanded_commits": ahead,
            "landed_commits": 0,
            "added": 0,
        }
    if ahead > WALK_LIMIT:
        return {
            "verdict": "UNLANDED",
            "unlanded_commits": ahead,
            "landed_commits": 0,
            "added": 0,
        }
    rc, out = git(repo, "cherry", main, ref, timeout=40)
    plus = minus = 0
    if rc == 0:
        for line in out.splitlines():
            if line.startswith("+"):
                plus += 1
            elif line.startswith("-"):
                minus += 1
    else:
        return {
            "verdict": "UNKNOWN",
            "unlanded_commits": ahead,
            "landed_commits": 0,
            "added": 0,
        }
    added = 0
    files = []
    rc2, numstat = git(
        repo, "log", "--numstat", "--format=", f"{main}..{ref}", timeout=30
    )
    if rc2 == 0:
        for line in numstat.splitlines():
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            try:
                added += int(parts[0])
            except ValueError:
                pass
            files.append(parts[2])
    if plus == 0 and minus > 0:
        verdict = "LANDED"
    elif minus > 0 and plus > 0:
        verdict = "PARTIAL"
    else:
        verdict = "UNLANDED"
    return {
        "verdict": verdict,
        "unlanded_commits": plus,
        "landed_commits": minus,
        "added": added,
        "files": files[:200],
    }


def worktree_rows(repo, main, since_ts, refs):
    rc, out = git(repo, "worktree", "list", "--porcelain")
    if rc != 0:
        return []
    blocks = []
    cur = {}
    for line in out.splitlines():
        if not line.strip():
            if cur:
                blocks.append(cur)
                cur = {}
            continue
        key, _, val = line.partition(" ")
        if key == "worktree":
            cur = {"path": val}
        elif key == "HEAD":
            cur["sha"] = val
        elif key == "branch":
            cur["branch"] = val.replace("refs/heads/", "")
    if cur:
        blocks.append(cur)
    rows = []
    skipped = []
    for b in blocks:
        path = b.get("path")
        if not path or not pathlib.Path(path).exists():
            continue
        if _ephemeral(path):
            # A CI harness checkout is a build artifact, not work in flight; it is counted, not
            # listed, so the board says how much noise it dropped.
            skipped.append(path)
            continue
        rc2, st = run(["git", "-C", path, "status", "--porcelain"], timeout=30)
        dirty = [ln for ln in st.splitlines() if ln.strip()] if rc2 == 0 else []
        staged = [ln for ln in dirty if ln and ln[0] in "AMRC"]
        untracked = [ln for ln in dirty if ln.startswith("??")]
        modified = [ln for ln in dirty if ln not in staged and ln not in untracked]
        rc3, ts = git(path, "log", "-1", "--format=%ct")
        touched = parse_ts(ts.strip()) if rc3 == 0 and ts.strip() else 0
        facts = {}
        if b.get("branch"):
            facts = landed_facts(repo, b["branch"], main)
        files = [ln[3:] if len(ln) > 3 else ln for ln in dirty][:40]
        files = list(dict.fromkeys(files + facts.get("files", [])[:40]))
        rows.append(
            {
                "kind": "worktree",
                "name": b.get("branch") or pathlib.Path(path).name,
                "path": path,
                "sha": (b.get("sha") or "")[:9],
                "touched": iso(touched) if touched else "",
                "dirty": len(dirty),
                "staged": len(staged),
                "modified": len(modified),
                "untracked": len(untracked),
                "files": files,
                "in_window": bool(touched and touched >= since_ts),
                "on_origin": b.get("branch") in refs if b.get("branch") else False,
                **{
                    k: v
                    for k, v in facts.items()
                    if k in ("verdict", "unlanded_commits", "added")
                },
            }
        )
    return rows, skipped


def stash_rows(repo, since_ts):
    rc, out = git(repo, "stash", "list", "--format=%gd|%ct|%gs")
    if rc != 0:
        return []
    rows = []
    for line in out.splitlines():
        parts = line.split("|", 2)
        if len(parts) < 2:
            continue
        try:
            ts = float(parts[1])
        except ValueError:
            continue
        if ts < since_ts:
            continue
        rows.append(
            {
                "kind": "stash",
                "name": parts[0],
                "touched": iso(ts),
                "subject": parts[2] if len(parts) > 2 else "",
                "on_origin": False,
                "verdict": "UNLANDED",
            }
        )
    return rows


# --------------------------------------------------------------------------- the board


def what_remains(item, claims_by_issue, audit):
    """The smallest honest list of what is still missing before this can operate."""
    missing = []
    kind = item["kind"]
    if kind == "worktree":
        if item.get("dirty"):
            missing.append(f"{item['dirty']} uncommitted change(s) in {item['path']}")
        if not item.get("on_origin") and item.get("name"):
            missing.append(f"branch {item['name']} is not on origin")
    elif kind == "branch":
        if not item.get("on_origin"):
            missing.append(f"branch {item['name']} is not on origin")
    elif kind == "stash":
        missing.append(f"stash {item['name']} is only on this laptop")
    elif kind == "pr":
        if item.get("verdict") == "LOST":
            missing.append(f"PR {item['name']} never landed and no branch holds it")
        elif item.get("verdict") == "REMOVED":
            missing.append(f"PR {item['name']} landed and was later deleted from main")
        elif item.get("verdict") == "PARTIAL":
            missing.append(f"PR {item['name']} is partly on main")
    if item.get("claim_issue"):
        c = claims_by_issue.get(item["claim_issue"])
        st = claim_state(c)
        if st == "STALE":
            missing.append(f"claim #{item['claim_issue']} has no live heartbeat")
        elif st == "NONE":
            missing.append(f"no claim for #{item['claim_issue']}")
    else:
        missing.append("no claim")
    if item.get("verdict") == "PARTIAL":
        missing.append("part of this branch is already on main")
    if item.get("verdict") == "UNLANDED" and item.get("unlanded_commits"):
        missing.append(f"{item['unlanded_commits']} commit(s) not on main")
    return missing


def classify(item, claims_by_issue, audit):
    """LIVE / RECOVERABLE / LANDED / DEAD, measured.

    DEAD is the expensive word: the content is on this machine nowhere, never landed, and no
    agent is holding it. An audit LOST verdict is not DEAD -- LOST means "not on main", and a
    branch that still exists is recoverable, not dead.
    """
    if item.get("verdict") == "LANDED":
        return "LANDED"
    if item.get("claim_issue"):
        c = claims_by_issue.get(item["claim_issue"])
        if c and claim_state(c) == "LIVE":
            return "LIVE"
    if item["kind"] == "pr":
        # A pull request is the one kind that can be gone: its branch may be deleted.
        if item.get("verdict") in ("LOST", "REMOVED") and not item.get("held_locally"):
            return "DEAD"
        return "RECOVERABLE"
    return "RECOVERABLE"


def _matches(glob, path):
    """A claim path is a glob; a file matches it exactly, by suffix, or by bare name."""
    import fnmatch
    import os

    if fnmatch.fnmatch(path, glob):
        return True
    if fnmatch.fnmatch(path, "*/" + glob):
        return True
    if "/" not in glob and fnmatch.fnmatch(os.path.basename(path), glob):
        return True
    return False


def attach_claims(items, claims):
    """Join a branch/worktree/pull request to the claim that holds its paths.

    A claim holds the work when it covers most of what the item changes -- a claim that touches
    one file of a twenty-file branch is noise, not ownership, and the estate keeps exactly one
    claim per agent's files, so the coverage fraction is what separates the two.

    The lookup is indexed, not scanned: a claim path is usually a plain path, so it goes into a
    dictionary, and only the rare wildcard claim is matched by pattern.
    """
    exact = {}
    patterns = []
    for c in claims:
        for g in (c.get("paths") or "").split(","):
            g = g.strip()
            if not g:
                continue
            if any(ch in g for ch in "*?["):
                patterns.append((re.compile(fnmatch.translate(g)), c))
            else:
                exact.setdefault(g, []).append(c)
    by_id = {id(c): c for c in claims}
    for it in items:
        best = None
        best_score = 0.0
        files = it.get("files") or []
        if files:
            hits = {}
            for f in files:
                for c in exact.get(f, []):
                    hits[id(c)] = hits.get(id(c), 0) + 1
                for rx, c in patterns:
                    if rx.match(f):
                        hits[id(c)] = hits.get(id(c), 0) + 1
            for cid, overlap in hits.items():
                c = by_id.get(cid)
                if c is None:
                    continue
                score = overlap / float(len(files))
                if best is None:
                    best, best_score = c, score
                    continue
                if score > best_score + 0.2:
                    best, best_score = c, score
                elif score >= best_score - 0.2:
                    # Near-equal coverage: the live claim wins over the stale one, then the
                    # freshest heartbeat. A claim an agent is holding right now is the truth.
                    live_now = claim_state(c) == "LIVE"
                    live_best = claim_state(best) == "LIVE"
                    if (live_now and not live_best) or (
                        live_now == live_best and _age(c) < _age(best)
                    ):
                        best, best_score = c, score
        if best is None and it["kind"] == "branch":
            tail = it["name"].split("/")[-1]
            for c in claims:
                if c.get("paths") and tail and tail in c["paths"]:
                    if best is None or _age(c) < _age(best):
                        best = c
        if best:
            it["claim_issue"] = int(best["issue"])
            it["claim_agent"] = best.get("agent")
            it["claim_goal"] = best.get("goal")
            it["claim_state"] = claim_state(best)
            it["claim_coverage"] = round(best_score, 2)
        else:
            it["claim_issue"] = None
            it["claim_state"] = "NONE"
            it["claim_coverage"] = 0.0


def changed_files(repo, ref, main, cap=200):
    """The files a ref changes against main -- the attribution handle for a claim."""
    rc, out = git(repo, "diff", "--name-only", f"{main}...{ref}", timeout=40)
    if rc != 0:
        return []
    return [ln.strip() for ln in out.splitlines() if ln.strip()][:cap]


def runtime_state():
    """Where the estate's own runtime checkout stands against origin/main."""
    state = {"path": str(RUNTIME_REPO), "sha": "", "main": "", "at_main": False}
    if not (RUNTIME_REPO / ".git").exists():
        return state
    rc, out = git(RUNTIME_REPO, "rev-parse", "--short", "HEAD")
    state["sha"] = out.strip() if rc == 0 else ""
    rc, out = git(RUNTIME_REPO, "rev-parse", "--short", "origin/main")
    state["main"] = out.strip() if rc == 0 else ""
    state["at_main"] = bool(state["sha"]) and state["sha"] == state["main"]
    return state


def installed_facts(item, runtime_main):
    """How close the item is to the estate actually running it.

    The estate's own runtime is a checkout of the platform repo at ~/.estate/runtime/idp, and
    the executor's intents are installed at ~/.estate/intents. So "is this in use" is a
    question with a file answer, not a judgement call: an intent that is installed and
    identical to the one on main is callable by any agent, and the runtime checkout sitting on
    origin/main means the merged work is what the estate is running.
    """
    facts = {"installed_intents": [], "installed_libexec": [], "runtime_at_main": False}
    files = item.get("files") or []
    for f in files:
        if f.startswith("platform/estate/intents/") and f.endswith(".yaml"):
            src = RUNTIME_REPO / f
            dst = INSTALLED_INTENTS / pathlib.Path(f).name
            if dst.exists() and src.exists() and _same(src, dst):
                facts["installed_intents"].append(f)
        elif f.startswith("platform/estate/libexec/") and f.endswith(".py"):
            src = RUNTIME_REPO / f
            dst = INSTALLED_LIBEXEC / pathlib.Path(f).name
            if dst.exists() and src.exists() and _same(src, dst):
                facts["installed_libexec"].append(f)
    facts["runtime_at_main"] = bool(runtime_main and runtime_main.get("at_main"))
    return facts


def _same(a, b):
    try:
        return a.read_bytes() == b.read_bytes()
    except OSError:
        return False


def distance(item, runtime_main):
    """The ladder from 'a file on this laptop' to 'the estate is running it'."""
    inst = item.get("installed", {})
    if inst.get("installed_intents") or inst.get("installed_libexec"):
        return "in use", "installed and identical to the estate's own copy"
    if item.get("verdict") == "LANDED" or item.get("state") == "LANDED":
        return "on main", "the content is on origin/main"
    if item.get("on_origin"):
        return "pushed", "the branch is on origin, not merged"
    return "local only", "the content exists only on this laptop"


def ticket_rows(payload):
    """One row per ticket: the claim register is the estate's own list of what was being built.

    A ticket is the unit the founder thinks in, so the board states each one: who holds it, how
    fresh their heartbeat is, what the work is, and how far it is from the estate running it.
    """
    by_issue = {}
    for it in payload["items"]:
        iss = it.get("claim_issue")
        if iss:
            by_issue.setdefault(int(iss), []).append(it)
    window_h = payload["window"]["days"] * 24
    grouped = {}
    for c in payload.get("claims_list", []):
        iss = int(c.get("issue", 0))
        g = grouped.setdefault(
            iss,
            {
                "issue": iss,
                "agents": [],
                "claim_states": [],
                "tracker_states": [],
                "goal": c.get("goal", ""),
                "age_h": c.get("hours_since_claim"),
            },
        )
        g["agents"].append(c.get("agent", ""))
        g["claim_states"].append(c.get("claim_state", ""))
        g["tracker_states"].append(str(c.get("state", "")))
        if c.get("hours_since_claim") is not None:
            g["age_h"] = min(g["age_h"] or 1e9, c["hours_since_claim"])
    rows = []
    for iss, g in grouped.items():
        held = by_issue.get(iss, [])
        unlanded = [i for i in held if i["state"] != "LANDED"]
        if not held and (g["age_h"] is None or g["age_h"] > window_h):
            continue  # an old ticket that touched nothing in the window
        if unlanded:
            state = "LIVE" if "LIVE" in g["claim_states"] else "RECOVERABLE"
        elif held:
            state = "LANDED"
        else:
            state = (
                "LANDED"
                if "LANDED" in g["tracker_states"]
                else ("LIVE" if "LOCAL" in g["tracker_states"] else "RECOVERABLE")
            )
        best = "on main"
        for i in unlanded or held:
            d = i.get("distance", "on main")
            order = {"local only": 0, "pushed": 1, "on main": 2, "in use": 3}
            if order.get(d, 0) < order.get(best, 2):
                best = d
        rows.append(
            {
                "issue": iss,
                "agent": ", ".join(sorted(set(a for a in g["agents"] if a))),
                "claim_state": ",".join(sorted(set(g["claim_states"]))),
                "tracker_state": ",".join(sorted(set(g["tracker_states"]))),
                "goal": g["goal"][:90],
                "state": state,
                "items": len(held),
                "distance": best,
                "age_h": g["age_h"],
            }
        )
    rows.sort(
        key=lambda r: (r["state"] != "LIVE", r["state"] == "DEAD", -(r["age_h"] or 0))
    )
    return rows


def board_markdown(payload):
    counts = payload["counts"]
    L = []
    L.append(
        f"# Work in flight -- {payload['window']['days']} day(s), {payload['generated_at']}"
    )
    L.append("")
    L.append(
        "LIVE {live} | RECOVERABLE {recoverable} | LANDED {landed} | DEAD {dead}".format(
            live=counts.get("LIVE", 0),
            recoverable=counts.get("RECOVERABLE", 0),
            landed=counts.get("LANDED", 0),
            dead=counts.get("DEAD", 0),
        )
    )
    L.append("")
    for state in ("LIVE", "RECOVERABLE", "DEAD"):
        rows = [i for i in payload["items"] if i["state"] == state]
        if not rows:
            continue
        # The order of this table is the plan: a live claim first, then the work with the most
        # unlanded content behind it, then the rest.
        rows.sort(
            key=lambda i: (
                0 if i.get("claim_state") == "LIVE" else 1,
                -(i.get("unlanded_commits") or 0),
                -(i.get("dirty") or 0),
                i.get("name") or "",
            )
        )
        L.append(f"## {state} ({len(rows)}) -- not operational yet")
        L.append("")
        L.append("| kind | what | where | claim | distance | what is still missing |")
        L.append("|---|---|---|---|---|---|")
        for r in rows:
            claim = "-"
            if r.get("claim_issue"):
                claim = f"#{r['claim_issue']} {r.get('claim_agent', '')} ({r.get('claim_state', '')})"
            where = r.get("path") or ("origin" if r.get("on_origin") else "local only")
            missing = "; ".join(r.get("missing", [])) or "-"
            dist = f"{r.get('distance', '-')}"
            L.append(
                f"| {r['kind']} | {r.get('name')} | {where} | {claim} | {dist} | {missing} |"
            )
        L.append("")
    tickets = ticket_rows(payload)
    if tickets:
        L.append("## Tickets in the window")
        L.append("")
        L.append(
            "| issue | agent | claim | ticket state | distance | work items | age (h) | what |"
        )
        L.append("|---|---|---|---|---|---|---|---|")
        for t in tickets:
            L.append(
                "| #{i} | {a} | {c} | {s} | {d} | {n} | {age} | {g} |".format(
                    i=t["issue"],
                    a=t["agent"],
                    c=t["claim_state"],
                    s=t["state"],
                    d=t["distance"],
                    n=t["items"],
                    age=t["age_h"],
                    g=t["goal"],
                )
            )
        L.append("")
    landed = [i for i in payload["items"] if i["state"] == "LANDED"]
    if landed:
        L.append(f"## LANDED ({len(landed)}) -- on main; is the estate running it?")
        L.append("")
        L.append("| kind | what | distance | what would make it operational |")
        L.append("|---|---|---|---|")
        for r in landed:
            need = []
            files = r.get("files") or []
            for f in files:
                if f.startswith("platform/estate/intents/") and f.endswith(".yaml"):
                    if not (INSTALLED_INTENTS / pathlib.Path(f).name).exists():
                        need.append(
                            f"install {pathlib.Path(f).name} into ~/.estate/intents"
                        )
                elif f.startswith("platform/estate/libexec/") and f.endswith(".py"):
                    if not (INSTALLED_LIBEXEC / pathlib.Path(f).name).exists():
                        need.append(
                            f"install {pathlib.Path(f).name} into ~/.estate/libexec"
                        )
            if not need:
                runtime = payload.get("runtime", {})
                if runtime.get("at_main"):
                    need.append(
                        "merged; the estate runtime is at origin/main, so the code runs"
                        " -- adoption not measured here"
                    )
                else:
                    need.append(
                        "merged; the estate runtime is at {sha}, not origin/main".format(
                            sha=runtime.get("sha", "?")
                        )
                    )
            L.append(
                "| {k} | {n} | {d} | {need} |".format(
                    k=r["kind"],
                    n=r.get("name"),
                    d=r.get("distance", "-"),
                    need="; ".join(sorted(set(need))[:3]),
                )
            )
        L.append("")
    skipped = payload.get("skipped", {})
    L.append(
        "dropped as noise: {m} mutation branch(es), {e} ephemeral checkout(s), "
        "{p} pull request(s) closed before the window".format(
            m=skipped.get("mutation_branches", 0),
            e=skipped.get("ephemeral_worktrees", 0),
            p=skipped.get("prs_out_of_window", 0),
        )
    )
    L.append("")
    return "\n".join(L)


def main(argv):
    start = time.time()
    days = int(argv[1]) if len(argv) > 1 and argv[1].isdigit() else 2
    github = argv[2] if len(argv) > 2 else "chidionyema/idp"
    names = (argv[3] if len(argv) > 3 else "idp").split(",")
    since = (now_utc() - datetime.timedelta(days=days)).timestamp()

    claims, claims_by_issue = load_claims()
    audit, audit_prs = load_audit()
    items = []
    mutation_skipped = []
    ephemeral_worktrees = []
    repos = repo_paths([n.strip() for n in names if n.strip()])
    local_names = set()
    for name, path in repos.items():
        if time.time() - start > BUDGET_S:
            break
        git(path, "fetch", "--quiet", "origin", timeout=30)
        rc, out = git(path, "rev-parse", "origin/main")
        main_ref = out.strip() if rc == 0 else "main"
        refs = origin_refs(path)
        for row in branch_rows(path, since, refs):
            row["repo"] = name
            if row["name"].startswith("mutation/"):
                # Mutation branches are the estate's fault-injection harness, not work in flight.
                mutation_skipped.append(row["name"])
                continue
            row.update(landed_facts(path, row["name"], main_ref))
            local_names.add(row["name"])
            items.append(row)
        wt_rows, wt_skipped = worktree_rows(path, main_ref, since, refs)
        ephemeral_worktrees.extend(wt_skipped)
        for row in wt_rows:
            row["repo"] = name
            local_names.add(row.get("name") or "")
            items.append(row)
        for row in stash_rows(path, since):
            row["repo"] = name
            items.append(row)

    # Pull requests: the one kind that can be gone. The audit knows which never landed; the
    # machine knows whether a branch still holds them.
    prs_out_of_window = 0
    for pr in audit_prs:
        closed = str(pr.get("closed", "") or "")
        ts = parse_date(closed)
        if ts and ts < since:
            prs_out_of_window += 1
            continue
        num = str(pr.get("where", "")).lstrip("#")
        held = any(num and num in n for n in local_names)
        items.append(
            {
                "kind": "pr",
                "repo": pr.get("repo", ""),
                "name": pr.get("where", ""),
                "title": pr.get("title", ""),
                "url": pr.get("url", ""),
                "closed": pr.get("closed", ""),
                "verdict": pr.get("verdict", ""),
                "added_lines": pr.get("added_lines", 0),
                "landed_pct": pr.get("landed_pct", 0),
                "files": [str(f).split(" ")[0] for f in pr.get("files_short", [])],
                "held_locally": held,
                "on_origin": False,
                "touched": pr.get("closed", ""),
            }
        )

    attach_claims(items, claims)
    for it in items:
        it["state"] = classify(it, claims_by_issue, audit)
        it["missing"] = what_remains(it, claims_by_issue, audit)
        if it["state"] == "LANDED":
            it["missing"] = []
    runtime_main = runtime_state()
    for it in items:
        it["installed"] = installed_facts(it, runtime_main)
        d, why = distance(it, runtime_main)
        it["distance"] = d
        it["distance_why"] = why

    counts = {}
    for it in items:
        counts[it["state"]] = counts.get(it["state"], 0) + 1

    payload = {
        "generated_at": now_utc().isoformat(),
        "window": {"days": days, "since": iso(since)},
        "github": github,
        "repos": {k: str(v) for k, v in repos.items()},
        "main": {
            name: git(path, "rev-parse", "--short", "origin/main")[1].strip()
            for name, path in repos.items()
        },
        "counts": counts,
        "runtime": runtime_main,
        "claims": len(claims),
        "claims_list": [
            {
                "issue": c.get("issue"),
                "agent": c.get("agent"),
                "state": c.get("state"),
                "claim_state": claim_state(c),
                "goal": c.get("goal"),
                "paths": c.get("paths"),
                "hours_since_claim": c.get("hours_since_claim"),
                "heartbeat_age_s": c.get("heartbeat_age_s"),
            }
            for c in claims
        ],
        "skipped": {
            "mutation_branches": len(mutation_skipped),
            "ephemeral_worktrees": len(ephemeral_worktrees),
            "prs_out_of_window": prs_out_of_window,
        },
        "items": items,
    }

    RESULTS.mkdir(parents=True, exist_ok=True)
    stamp = now_utc().strftime("%Y%m%dT%H%M%SZ")
    (RESULTS / f"{stamp}.json").write_text(json.dumps(payload, indent=2))
    (RESULTS / "latest.json").write_text(json.dumps(payload, indent=2))
    md = board_markdown(payload)
    (RESULTS / f"{stamp}.md").write_text(md)
    (RESULTS / "latest.md").write_text(md)
    print(md)
    print(f"\nledger: {RESULTS / 'latest.json'}")
    print(f"claims seen: {len(claims)} | items measured: {len(items)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
