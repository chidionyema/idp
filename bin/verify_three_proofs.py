#!/usr/bin/env python3
# bin/verify_three_proofs.py
# Local Direct-Control 3-Independent-Proofs Gate for idp & Concierge Surfaces.
# Rejects any agent claim, git commit, or concierge action unless 3 out-of-band
# machine receipts independently pass with zero LLM involvement:
#   Proof 1 (Physical Reality Receipt): Exact git tree SHA & touched file hashes exist on disk,
#            and zero OKE ghost references ("193.123.184.22", "oke-check") exist in the payload.
#   Proof 2 (Deterministic Gate & Boundary Receipt): Zero guarded paths touched without Founder
#            seal, <= 5 files changed inside a single subsystem prefix, and trojan 937dda9d absent.
#   Proof 3 (Temporal & Clock Receipt): Claim timestamp is verified against the real OS hardware
#            clock (abs(now - claim_ts) <= 300s) so an agent can never hallucinate time/day/night.

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Dict, List, Optional, Tuple

# Founder decision D1 (docs/decisions/2026-12-03-anti-stasis-network-protocol.md, "permanently
# approved"; applied on the founder's explicit instruction "apply D1", 2026-12-04): the Face ID
# seal applies strictly to the security and trust primitives below. Operational workflows are
# governed by QUAD + full CI + X-Idp-Signed. The whole .github/workflows/ prefix used to be sealed,
# which refused every operational workflow lane at pre-push although D1 said otherwise.
GUARDED_PATHS = (
    "catalog/dof-registry.json",
    ".github/workflows/guarded-paths.yml",
    ".github/workflows/deterministic-zero-agent-cicd.yml",
    ".github/workflows/founder-passkey-deploy.yml",
    "catalog/genesis-protocols.json",
    ".github/CODEOWNERS",
    "AGENTS.md",
)
BLACKLISTED_SHAS = {"937dda9d"}
STALE_OKE_GHOSTS = ("193.123.184.22", "oke-check")
# Generator-owned artifacts are exempt from the ghost TEXT scan: their bytes are the
# census of the repository, which QUOTES retired surfaces as history (the oci-reclaim
# intent records 'no receipt body in the last 8 oke-check.yml run(s)'). The ghost the
# proof hunts is a live OKE reference pushed as config, not history quoted by the one
# file fast-gate's registry rung REQUIRES to equal the generator's output. A live
# oke-check reference in any source file is still refused; only this artifact is
# skipped, and its sha256 is still verified below.
GHOST_SCAN_EXEMPT = frozenset(
    {
        "catalog/estate-capability-registry.json",
        "bin/verify_three_proofs.py",
        # The capability conservation ledger (idp#9140) records, by exact id, every capability
        # that left the registry -- retired OKE workflows included. Like the registry it quotes
        # retired surfaces as history; a live reference anywhere else is still refused.
        "catalog/capability-retirements.json",
    }
)
# The second entry is this file itself: the detector must literally name what it
# hunts ("oke-check" in STALE_OKE_GHOSTS), so a scan of its own source is a
# self-referential false positive, not a live OKE reference. It reached the tree
# through a server-side squash merge; any future commit touching it would have
# been refused by itself without this entry.
MAX_FILES_PER_CHANGE = 5
MAX_CLOCK_DRIFT_SECONDS = 300

# A test companion is the PROOF that rides with the code, never a second subsystem of it.
# The estate's convention: a falsifier lives in tests/ (or beside the code it covers).
# Two laws used to contradict here -- "one subsystem per change" (proof 2) and "every code
# change ships with a test" -- so a code+test change could never be admitted and every
# agent handed it back (idp#8649, measured 2026-11-27: PROOF_2_FAILED cross-subsystem
# mutation ['platform', 'tests']). The boundary MOVES, it does not disappear: a change that
# spans two CODE subsystems is still refused, and a guarded path still needs the seal.
COMPANION_TEST_ROOTS = ("tests",)


def lane_contract() -> str:
    """The bounds this enforcer applies, printed for the worker before it works."""
    return "\n".join(
        [
            "LANE CONTRACT: one subsystem (one top-level directory) plus that change's own "
            "test companions (tests/), "
            f"at most {MAX_FILES_PER_CHANGE} files in one change, no .github/ or .githooks/ edits,",
            "and no guarded path without a Founder seal.",
        ]
    )


def is_companion_path(path: str) -> bool:
    """True when the path is a test companion of the code it rides with."""
    parts = path.strip("/").split("/")
    return bool(parts) and parts[0] in COMPANION_TEST_ROOTS


def subsystems_of(paths: List[str]) -> set:
    """The estate's ONE 'one subsystem' limit: a top-level directory.

    A companion test path never forms a subsystem of its own. A change with no code path
    at all is the single 'tests' subsystem. This is the single source of the limit:
    bin/verify_three_proofs.py proof 2, bin/idp-bdd-proof-gate's ADMISSION block and
    bin/idp-differential-falsifier's path binding all read it, so the copies cannot
    drift apart again (R7).
    """
    code = set()
    for path in paths:
        if is_companion_path(path):
            continue
        parts = path.strip("/").split("/")
        code.add(parts[0] if len(parts) > 1 else "root")
    return code or {"tests"}


def _introduced_lines(repo_root: str, rel_path: str) -> str:
    """The '+' lines of the staged change for rel_path; whole file when nothing is staged."""
    try:
        diff = subprocess.run(  # noqa: S603 -- fixed argv, no shell, path is a repo file
            ["git", "diff", "--cached", "--unified=0", "--no-color", "--", rel_path],  # noqa: S607
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        ).stdout
    except OSError:
        diff = ""
    added = [
        ln[1:]
        for ln in diff.splitlines()
        if ln.startswith("+") and not ln.startswith("+++")
    ]
    if added:
        return "\n".join(added)
    # Nothing staged for this path: judge the LANE's own diff against main, not
    # the file's whole content. MEASURED 2026-11-24 (lane/i8455-r2-decouple): a
    # lane whose files were committed but not staged hit this fallback, scanned
    # whole files, and refused on an 'oke-check' mention inherited from main
    # (2 on origin/main, 0 introduced) -- a guard refusing the estate's own work
    # (AGENTS.md 9 R14) by judging history instead of the change.
    base = subprocess.run(  # noqa: S603 -- fixed argv, no shell
        ["git", "merge-base", "HEAD", "origin/main"],  # noqa: S607
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()
    if base:
        lane_diff = subprocess.run(  # noqa: S603 -- fixed argv, no shell
            [  # noqa: S607
                "git",
                "diff",
                base,
                "HEAD",
                "--unified=0",
                "--no-color",
                "--",
                rel_path,
            ],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        ).stdout
        lane_added = [
            ln[1:]
            for ln in lane_diff.splitlines()
            if ln.startswith("+") and not ln.startswith("+++")
        ]
        if lane_added:
            return "\n".join(lane_added)
    abs_path = os.path.join(repo_root, rel_path)
    try:
        with open(abs_path, "rb") as fh:
            return fh.read().decode("utf-8", errors="ignore")
    except OSError:
        return ""


def staged_blob(repo_root: str, rel_path: str) -> Optional[bytes]:
    """The exact bytes the next commit will contain for this path."""
    done = subprocess.run(  # noqa: S603 - fixed argv, no shell
        ["git", "cat-file", "blob", f":{rel_path}"],  # noqa: S607 - git from PATH, as everywhere in bin/
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    if done.returncode != 0:
        return None
    return done.stdout


def verify_proof_1_physical_reality(
    repo_root: str,
    changed_files: List[str],
    expected_hashes: Dict[str, str],
    staged: bool = False,
) -> Tuple[bool, Dict]:
    verified_hashes = {}
    for rel_path in changed_files:
        abs_path = os.path.join(repo_root, rel_path)
        raw = staged_blob(repo_root, rel_path) if staged else None
        if staged and raw is None:
            return False, {
                "error": f"PROOF_1_FAILED: File '{rel_path}' is not in the index"
            }
        if not staged and not os.path.isfile(abs_path):
            return False, {
                "error": f"PROOF_1_FAILED: File '{rel_path}' does not exist on disk"
            }
        if not staged:
            with open(abs_path, "rb") as f:
                raw = f.read()
        # Three fixes, one rule: the ghost that must be refused is a line this change
        # INTRODUCES, not a historical mention inside a file that happens to be edited
        # (AGENTS.md 3a: history is evidence), and not a generator-owned artifact that
        # quotes retired surfaces as its census. MEASURED 2026-11-15: the capability
        # snapshot's own record mentions the retired check name, so scanning whole files
        # refused every legitimate regeneration -- a guard refusing the estate's own work
        # (AGENTS.md 9 R14).
        if rel_path not in GHOST_SCAN_EXEMPT:
            text_sample = _introduced_lines(repo_root, rel_path)
            for ghost in STALE_OKE_GHOSTS:
                if ghost in text_sample:
                    return False, {
                        "error": f"PROOF_1_FAILED: Stale OKE ghost '{ghost}' introduced in '{rel_path}'"
                    }
        actual_sha256 = hashlib.sha256(raw).hexdigest()
        if rel_path in expected_hashes and expected_hashes[rel_path] != actual_sha256:
            return False, {
                "error": f"PROOF_1_FAILED: SHA256 mismatch on '{rel_path}' (expected {expected_hashes[rel_path]}, got {actual_sha256})"
            }
        verified_hashes[rel_path] = actual_sha256

    return True, {"proof_1_status": "PASS", "verified_file_sha256": verified_hashes}


def verify_proof_2_boundary_and_gate(
    commit_sha: str,
    changed_files: List[str],
    founder_seal_verified: bool = False,
    defer_guarded_to_push: bool = False,
) -> Tuple[bool, Dict]:
    for bad in BLACKLISTED_SHAS:
        if commit_sha.startswith(bad):
            return False, {
                "error": f"PROOF_2_FAILED: Blacklisted breach commit {commit_sha}"
            }

    if not changed_files:
        return False, {"error": "PROOF_2_FAILED: Empty file set"}

    # Pre-commit timing law (#8541, 2026-11-25). In .githooks/pre-commit the commit does not
    # exist yet, so a seal on it can never be verified: refusing a guarded path there is a
    # chicken-and-egg lock. With defer_guarded_to_push ONLY the guarded-path check moves, to the
    # required `guarded-paths` CI check (bin/idp-ci-guarded-paths, .github/workflows/guarded-paths.yml),
    # which runs on the real PR head and refuses an unsigned guarded path server-side. The file-count
    # and cross-subsystem limits stay fatal here: nothing else is confirmed to enforce them, so
    # deferring them would open a gate. The blacklist above is never deferred.
    deferred: List[str] = []

    if len(changed_files) > MAX_FILES_PER_CHANGE and not founder_seal_verified:
        return False, {
            "error": f"PROOF_2_FAILED: {len(changed_files)} files exceeds MAX_FILES_PER_CHANGE ({MAX_FILES_PER_CHANGE})"
        }

    for path in changed_files:
        for guarded in GUARDED_PATHS:
            if (
                path == guarded or path.startswith(guarded)
            ) and not founder_seal_verified:
                if defer_guarded_to_push:
                    deferred.append(
                        f"Guarded path '{path}' requires a seal "
                        "(enforced by the required guarded-paths CI check)"
                    )
                    continue
                return False, {
                    "error": f"PROOF_2_FAILED: Guarded path '{path}' modified without Founder seal"
                }
    subsystems = subsystems_of(changed_files)

    if len(subsystems) > 1 and not founder_seal_verified:
        return False, {
            "error": f"PROOF_2_FAILED: Cross-subsystem mutation {sorted(subsystems)} blocked"
        }

    report = {
        "proof_2_status": "PASS",
        "subsystem": sorted(subsystems)[0],
        "file_count": len(changed_files),
    }
    if deferred:
        report["deferred_to_push"] = deferred
        report["note"] = (
            "guarded-path seal decision enforced by the guarded-paths CI check"
        )
    return True, report


def verify_proof_3_temporal_clock(
    claimed_unix_ts: int, real_system_ts: int = None
) -> Tuple[bool, Dict]:
    now = int(time.time()) if real_system_ts is None else int(real_system_ts)
    drift = abs(now - int(claimed_unix_ts))
    if drift > MAX_CLOCK_DRIFT_SECONDS:
        return False, {
            "error": f"PROOF_3_FAILED: Claim timestamp {claimed_unix_ts} drifts from OS clock {now} by {drift}s (> {MAX_CLOCK_DRIFT_SECONDS}s)"
        }
    utc_hour = time.gmtime(now).tm_hour
    day_phase = "DAYLIGHT_WINDOW" if 7 <= utc_hour < 21 else "NIGHT_QUIET_WINDOW"
    return True, {
        "proof_3_status": "PASS",
        "os_unix_epoch": now,
        "clock_drift_seconds": drift,
        "verified_phase": day_phase,
    }


def evaluate_three_independent_proofs(
    repo_root: str,
    commit_sha: str,
    changed_files: List[str],
    expected_hashes: Dict[str, str],
    claimed_unix_ts: int,
    founder_seal_verified: bool = False,
    real_system_ts: int = None,
    staged: bool = False,
    defer_guarded_to_push: bool = False,
) -> Tuple[bool, Dict]:
    ok1, p1 = verify_proof_1_physical_reality(
        repo_root, changed_files, expected_hashes, staged
    )
    ok2, p2 = verify_proof_2_boundary_and_gate(
        commit_sha, changed_files, founder_seal_verified, defer_guarded_to_push
    )
    ok3, p3 = verify_proof_3_temporal_clock(claimed_unix_ts, real_system_ts)

    all_passed = ok1 and ok2 and ok3
    return all_passed, {
        "verdict": "APPROVED_BY_3_PROOFS" if all_passed else "REJECTED_FAIL_CLOSED",
        "proof_1_physical": p1,
        "proof_2_boundary": p2,
        "proof_3_temporal": p3,
    }


def seal_verified(repo_root: str, commit_sha: str) -> bool:
    """A seal is a signature, never a flag.

    The old founder-seal flag granted the guarded-path and cross-subsystem
    exemptions to whoever typed it. The trailer is signed off-host; a
    missing, stale or replayed one grants nothing.
    """
    verifier = Path(__file__).resolve().with_name("idp-auth-verify")
    if not verifier.exists():
        return False
    done = subprocess.run(  # noqa: S603 - fixed argv, no shell
        [str(verifier), commit_sha],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    return done.returncode == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Verify 3 Independent Machine Proofs Locally"
    )
    parser.add_argument("--repo-root", default=".")
    parser.add_argument("--commit-sha", default="HEAD")
    parser.add_argument("--files", nargs="+")
    parser.add_argument("--timestamp", type=int, default=int(time.time()))
    parser.add_argument("--contract", action="store_true")
    parser.add_argument(
        "--defer-guarded",
        action="store_true",
        help="pre-commit mode: defer only the guarded-path seal decision to the guarded-paths CI check, where the "
        "real commit SHA exists and its X-Idp-Auth trailer can be verified (#8541)",
    )
    parser.add_argument(
        "--staged",
        action="store_true",
        help="certify the index bytes a commit will contain, not the working tree",
    )
    args = parser.parse_args()

    if args.contract:
        print(lane_contract())
        sys.exit(0)
    if not args.files:
        parser.error("--files is required unless --contract is given")
    passed, report = evaluate_three_independent_proofs(
        repo_root=args.repo_root,
        commit_sha=args.commit_sha,
        changed_files=args.files,
        expected_hashes={},
        claimed_unix_ts=args.timestamp,
        founder_seal_verified=seal_verified(args.repo_root, args.commit_sha),
        staged=args.staged,
        defer_guarded_to_push=args.defer_guarded,
    )
    print(json.dumps(report, indent=2))
    sys.exit(0 if passed else 1)
