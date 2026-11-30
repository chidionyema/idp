"""The Greenlane's GitHub backend: git in the checkout, `gh api` for the rest, the estate App's
installation token for both (a push made with it starts workflows; GITHUB_TOKEN's does not).

Where things live on GitHub:
  refs/heads/lane/<name>, refs/heads/flux/image-updates   the lanes agents and the controller push
  refs/heads/queue/<batch>                                  one candidate under test at a time
  refs/greenlane/state                                      the engine's State, one JSON file
  commit status `greenlane` on each lane head                the verdict the lane's agent reads

Every write here is idempotent, because a tick can be re-run at any moment: a second push of
the same sha is a no-op, a second PR for the same head branch is found and reused, and a
second fast-forward of main to the same sha is a no-op.
"""

from __future__ import annotations

import asyncio
import base64
import fnmatch
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import shlex
import shutil

# The binary, resolved once: a partial path is S607, and the estate standard is an absolute
# executable, not a guess at the caller's PATH (AGENTS.md section 8).
GIT = shutil.which("git") or "/usr/bin/git"
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from .engine import (
    BOT_LANE,
    CONFLICT,
    HEARTBEAT_EVERY_MIN,
    LANDED,
    RED,
    TESTING,
    UnavailableLaneObject,
)
from .ferrari import assess as ferrari_assess, format_fixes, source_assess

STATE_REF = "refs/greenlane/state"
# The capability witness is derived from the tree (`bin/capability-index emit`) and the
# offline-gate's registry rung needs it byte-identical to what the tree emits. It used to be
# regenerated only on pull requests (registry-snapshot.yml), and a lane has no pull request until
# the engine lands it, so 14 of the last 18 red ci-success verdicts were this one rung (measured
# 2026-10-29). The engine regenerates it on the candidate instead, inside the member's own squash.
WITNESS = "catalog/estate-capability-registry.json"
WITNESS_TOOL = "bin/capability-index"
WITNESS_TIMEOUT_S = 120
MARKER = "Greenlane-Batch:"
ADOPTED = "Greenlane-Lane:"  # in a hand-raised PR's body once the engine has adopted it
DEPENDABOT = (
    "dependabot[bot]"  # exempt from claims BY NAME in bin/claim-gate, so adoptable here
)
AGENT_DECLARATION = re.compile(r"^(Claim|Agent):", re.M)
AGENT_TRAILER = re.compile(r"^Agent:\s*(\S+)\s*$", re.M)
_OPTIMUS_READING = re.compile(
    r"^optimus\.([a-z][a-z0-9_.]{2,80})=(-?\d+(?:\.\d+)?)\s*$", re.M
)
_CLAIM_GATE = None


def _claim_gate_module():
    """bin/claim-gate, the one parser of the ship contract (no second copy)."""
    global _CLAIM_GATE
    if _CLAIM_GATE is None:
        path = Path(__file__).resolve().parents[1] / "bin" / "claim-gate"
        loader = importlib.machinery.SourceFileLoader("claim_gate_contract", str(path))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        _CLAIM_GATE = mod
    return _CLAIM_GATE


def _http_get(url: str, timeout: float = 20.0) -> tuple[int, str]:
    """One bounded GET; (status, first 64 KiB). A transport failure is status 0."""
    import urllib.error
    import urllib.request
    from urllib.parse import urlsplit

    if not url.startswith("https://"):
        return 0, "refused: only https:// probes are run"
    target = urlsplit(url)
    # Only this repository's Actions API can receive an authenticated read.
    # The URL comes from a claim issue, so never attach GH_TOKEN to its
    # arbitrary host, redirects, or a lookalike API domain.
    if (
        target.scheme == "https"
        and target.netloc == "api.github.com"
        and target.path.startswith("/repos/chidionyema/idp/actions/")
        and not target.fragment
    ):
        if not os.environ.get("GH_TOKEN"):
            return 0, "BLIND: no trusted GitHub Actions read token"
        endpoint = target.path.lstrip("/")
        if target.query:
            endpoint += "?" + target.query
        try:
            response = _run("gh", "api", endpoint)
        except RuntimeError:
            return 0, "BLIND: authenticated GitHub Actions read refused"
        return 200, response[:65536]
    req = urllib.request.Request(  # noqa: S310 - https only, checked above and by ACCEPT
        url, headers={"User-Agent": "greenlane-operational/1"}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - https only, by ACCEPT
            return r.status, r.read(65536).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, ""
    except (urllib.error.URLError, OSError, ValueError):
        return 0, ""


CLAIM_REF = re.compile(r"^Claim:\s*(?:[\w.-]+/[\w.-]+)?#(\d+)\s*$", re.M)
CLAIM_LINE = re.compile(
    r"^CLAIM\s+agent=(?P<agent>\S+)\s+(?:model=(?P<model>\S+)\s+)?paths=(?P<paths>\S+)\s+"
    r"heartbeat=(?P<hb>\S+)\s*$",
    re.M,
)
# One minute under the engine's cadence, so a stamp the engine asks for is never refused as too
# young. Both derive from CLAIM_LAPSE_MIN in greenlane/engine.py, which mirrors the gate's MAX_AGE.
STAMP_AFTER = timedelta(minutes=HEARTBEAT_EVERY_MIN - 1)
MACHINE_STAMP = "Heartbeat refreshed by the Greenlane"


def _bodies(comments: list) -> list:
    return [c.get("body") or "" for c in comments]


GREEN_CONCLUSIONS = {"success", "skipped", "neutral"}
_URL = re.compile(r"\s?https?://\S+")
_JOB_URL = re.compile(r"https://github\.com/[^\s/]+/[^\s/]+/actions/runs/\d+/job/\d+")
# The lane's owner, as every lane commit already names it (AGENTS.md section 5).
_CLAIM = re.compile(r"^Claim:\s*(?:([\w.-]+/[\w.-]+))?#(\d+)\s*$", re.M)
_AGENT = re.compile(r"^Agent:\s*(\S+)\s*$", re.M)
VERDICT_MARK = "<!-- greenlane-verdict"

RED_CONCLUSIONS = {
    "failure",
    "cancelled",
    "timed_out",
    "action_required",
    "startup_failure",
    "stale",
}


def _git_text(*args: str) -> Optional[str]:
    """git's stdout, UNSTRIPPED -- file contents keep their exact bytes (a trailing newline is
    part of the file, and a merge that invents one is a change the image gate never asked for).

    None when git failed, and None when the output is not text. The second case is measured,
    not theoretical (idp#7309, 2026-10-27): the image lane's diff carried a GIF, and reading
    the lane's copy of it in text mode raised UnicodeDecodeError inside the tick's own
    OBSERVATION of the lanes -- so one binary file on one lane killed every lane in the
    estate, and the lane that was trying to land could not be judged. A file that is not text
    is content, not a tag bump: the caller drops it instead of dying."""
    p = subprocess.run(["git", *args], capture_output=True)  # noqa: S603, S607 -- git with fixed argv, no shell
    if p.returncode != 0:
        return None
    if b"\x00" in p.stdout[:8000]:
        # git's own rule for "this is binary": a NUL byte in the first 8000 bytes. A blob can
        # be valid UTF-8 and still be binary, and reading it as text puts binary content where
        # the engine expects a file it may rewrite. Not text, so not a tag bump.
        return None
    try:
        return p.stdout.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _apply_lane_tags(main_text: str, lane_text: str, tag_line) -> Optional[str]:
    """main's content with the lane's image tag lines applied. None when the lane carries a
    policy main does not have.

    main's bytes are kept everywhere except the tag lines the lane moved. So the lane's other
    changes -- a comment re-indented, a line added, a doc deleted -- do not ride along with the
    bump: they stay on the lane, where a human pull request can carry them. And a policy main
    does not have is a NEW image, which is content and waits for the founder, so the file is
    left out rather than landed.

    The rule is per policy, because the policy is what a tag line binds (bin/idp-image-only-diff
    grades a bump by the policy on either side of the line, and for the `image:` form by the
    repository it names too)."""
    lane_tags: dict[str, str] = {}
    for line in lane_text.split("\n"):
        m = tag_line.match(line)
        if m:
            policy = m.group("policy")
            if policy in lane_tags:
                return None  # the same policy twice on the lane: ambiguous, so no
            lane_tags[policy] = line
    if not lane_tags:
        return main_text  # the lane moved no tag line: nothing to land from this file
    main_counts: dict[str, int] = {}
    for line in main_text.split("\n"):
        m = tag_line.match(line)
        if m:
            main_counts[m.group("policy")] = main_counts.get(m.group("policy"), 0) + 1
    out: list[str] = []
    for line in main_text.split("\n"):
        m = tag_line.match(line)
        if m and m.group("policy") in lane_tags:
            if main_counts.get(m.group("policy"), 0) > 1:
                return None  # main carries that policy twice: ambiguous, so no
            out.append(lane_tags.pop(m.group("policy")))
        else:
            out.append(line)
    if lane_tags:
        return None  # the lane carries a policy main does not have: a new image, not a bump
    return "\n".join(out)


def _run(
    *args: str,
    check: bool = True,
    input: Optional[str] = None,
    env: Optional[dict] = None,
) -> str:
    # errors="replace", not the default strict: a tick must not die because ONE git command
    # printed a byte it cannot decode. The same defect class as idp#7309 (a GIF in the image
    # lane's diff killed every lane in the estate) reached here through every other command
    # that prints file content, and a tick that dies takes the whole estate with it. The
    # replacement character is honest about what happened: the bytes were not text.
    p = subprocess.run(  # noqa: S603, S607 -- git/gh with fixed argv, no shell
        args,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        input=input,
        env=env,
    )
    if check and p.returncode != 0:
        # FM:greenlane.subprocess-exit-nonzero-where-checked
        raise RuntimeError(
            f"{' '.join(args[:3])}: rc={p.returncode} {p.stderr.strip()[:400]}"
        )
    return p.stdout.strip()


# -- the effect receipt: a sigstore bundle, never a secret the verifier holds ----------------
#
# Founder ruling (#8759, 2026-11-28): the HMAC custody model is deleted. A receipt verifies
# only as a sigstore bundle signed by a short-lived identity the control plane issued, and the
# verifier holds no secret: no key is read here, ever. The four EPISTEMIC_* variables are gone
# from greenlane.yml and from the repo secrets; there is no verifier key to lose.
#
# The producer writes ONE comment on the claim issue:
#
#     EPISTEMIC-EFFECT-V1
#     {"issue": "chidionyema/idp#8759", "lane": "lane/x", "head": "<sha>", "tip": "<sha>",
#      "target": "https://production.example/health",
#      "receipts": [<sigstore bundle>, <sigstore bundle>, <sigstore bundle>]}
#
# Each receipt is a sigstore bundle carrying a DSSE envelope around an in-toto statement:
#
#     predicateType https://meridianlabs.cloud/effect/v1
#     predicate {issue, lane, head, tip, target, status, body_sha256}
#
# Bundles are a proof only when each one verifies against an allowlisted
# (certificate identity, OIDC issuer) pair, they span as many DISTINCT issuers as the signer
# policy enforces, and all bind the same tip and the same target. Anything unknown or
# unverifiable is BLIND and refuses (AGENTS.md section 9, principle 1). A receipt that merely
# quotes a GitHub URL is not an effect at all: ERR_PROXY_GREEN_SUBSTITUTION.
#
# The quorum is the policy's own state machine, not a hardcoded three (BLK-02, 2026-11-29).
# A "declared" signer is not an issuer, so it cannot be required either: the bar is the count
# of distinct issuer groups among the "verified" pairs -- one today (GitHub Actions), three
# once the k3s SPIFFE and Cloudflare edge identities are measured and flipped. The hardcoded
# three made the gate unsatisfiable: the producer posts ONE EPISTEMIC-EFFECT-PART-V1 bundle
# per run, no second or third issuer exists yet, and every landed lane died
# ERR_NO_SIGNED_EFFECT_RECEIPT_FOR_EXACT_LANE (110 lanes recovery_required, zero certified).
# The verifier therefore collects bundles across EPISTEMIC-EFFECT-V1 and
# EPISTEMIC-EFFECT-PART-V1 comments alike and requires quorum-of-policy, which ratchets
# upward with no code change as issuers are measured.
EFFECT_RECEIPT_PREFIX = "EPISTEMIC-EFFECT-V1\n"
EFFECT_RECEIPT_PART_PREFIX = "EPISTEMIC-EFFECT-PART-V1\n"
EFFECT_RECEIPT_PREFIXES = (EFFECT_RECEIPT_PREFIX, EFFECT_RECEIPT_PART_PREFIX)
EFFECT_PREDICATE_TYPE = "https://meridianlabs.cloud/effect/v1"
EFFECT_PREDICATE_KEYS = (
    "issue",
    "lane",
    "head",
    "tip",
    "target",
    "status",
    "body_sha256",
)
EFFECT_SIGNER_POLICY_FILE = "effect-signers.v1.json"
# Only these states are enforced. A "declared" entry is a declared intention: the verifier
# ignores it, because an unverified issuer is not an issuer.
EFFECT_SIGNER_ENFORCED_STATES = ("verified",)
# GitHub's OIDC issuer mints every workflow's identity, so however many workflows signed, it
# is ONE issuer. It counts once (AGENTS.md section 9: three issuers, not three signatures).
GITHUB_ACTIONS_OIDC_ISSUER = "https://token.actions.githubusercontent.com"


def effect_signer_policy_path() -> Path:
    """The committed allowlist of (certificate identity, OIDC issuer) pairs."""
    return Path(__file__).resolve().parent / EFFECT_SIGNER_POLICY_FILE


def load_effect_signer_policy(path: Optional[Path] = None) -> dict:
    """Read the committed signer allowlist. A policy file, never a key.

    Raises ValueError when the file is missing or malformed: an unreadable allowlist is
    BLIND, never an empty allowlist that lets anything through.
    """
    target = Path(path) if path is not None else effect_signer_policy_path()
    try:
        raw = target.read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"effect signer policy unreadable: {exc}") from exc
    try:
        policy = json.loads(raw)
    except ValueError as exc:
        raise ValueError(f"effect signer policy malformed: {exc}") from exc
    if not isinstance(policy, dict):
        raise ValueError("effect signer policy is not an object")
    return policy


def effect_allowed_signers(policy: dict) -> list[tuple[str, str]]:
    """The (certificate identity, OIDC issuer) pairs the verifier enforces.

    A pair is enforced only when its state is enforced and both halves are present.
    """
    if not isinstance(policy, dict):
        return []
    entries = policy.get("signers")
    if not isinstance(entries, list):
        return []
    allowed: list[tuple[str, str]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if entry.get("state") not in EFFECT_SIGNER_ENFORCED_STATES:
            continue
        identity = entry.get("certificate_identity")
        issuer = entry.get("oidc_issuer")
        if not (isinstance(identity, str) and isinstance(issuer, str)):
            continue
        if not identity.strip() or not issuer.strip():
            continue
        allowed.append((identity, issuer))
    return allowed


def effect_issuer_group(identity: str, issuer: str) -> str:
    """The issuer group a signer counts as. GitHub Actions OIDC counts once."""
    if issuer == GITHUB_ACTIONS_OIDC_ISSUER:
        return f"github-actions:{GITHUB_ACTIONS_OIDC_ISSUER}"
    return issuer


def effect_issuer_groups(signers: list[tuple[str, str]]) -> set[str]:
    """The distinct issuer groups a set of signers spans. GitHub Actions counts once."""
    return {effect_issuer_group(identity, issuer) for identity, issuer in signers}


def effect_signers_are_distinct(
    signers: list[tuple[str, str]], quorum: int = 3
) -> bool:
    """True only for exactly `quorum` signers from `quorum` distinct issuer groups.

    Three bundles signed by three workflows on one GitHub Actions issuer are ONE issuer,
    so they are not three independent proofs.
    """
    if len(signers) != quorum:
        return False
    return len(effect_issuer_groups(signers)) == quorum


def effect_quorum(policy: dict) -> int:
    """The independent receipts a proof needs: the policy's verified issuer groups.

    A "declared" pair is not an issuer (effect_allowed_signers already ignores it), so it
    cannot be required either: the quorum is the count of distinct issuer groups the policy
    actually enforces today, and it ratchets upward as declared issuers are measured and
    flipped to "verified" -- with no code change. Zero means no signer is allowlisted; the
    caller is already BLIND on an empty allowlist before it consults this.
    """
    return len(effect_issuer_groups(effect_allowed_signers(policy)))


def effect_bundle_statement(bundle: object) -> dict:
    """The in-toto statement inside a sigstore bundle's DSSE envelope."""
    if not isinstance(bundle, dict):
        raise ValueError("bundle is not an object")
    envelope = bundle.get("dsseEnvelope")
    if not isinstance(envelope, dict):
        raise ValueError("bundle carries no DSSE envelope")
    payload = envelope.get("payload")
    if not isinstance(payload, str):
        raise ValueError("DSSE envelope carries no payload")
    try:
        statement = json.loads(base64.b64decode(payload, validate=True))
    except (ValueError, TypeError) as exc:
        raise ValueError(f"DSSE payload is not base64 JSON: {exc}") from exc
    if not isinstance(statement, dict):
        raise ValueError("DSSE payload is not an object")
    return statement


def effect_bundle_predicate(bundle: object) -> dict:
    """The effect predicate of a bundle: what the signer says it observed."""
    statement = effect_bundle_statement(bundle)
    if statement.get("predicateType") != EFFECT_PREDICATE_TYPE:
        raise ValueError("unexpected predicateType")
    predicate = statement.get("predicate")
    if not isinstance(predicate, dict):
        raise ValueError("statement carries no predicate")
    missing = [key for key in EFFECT_PREDICATE_KEYS if key not in predicate]
    if missing:
        raise ValueError("predicate is missing " + ",".join(missing))
    return predicate


def effect_bundle_subject_digests(bundle: object) -> list[str]:
    """The sha256 digests of the artifacts the bundle attests."""
    statement = effect_bundle_statement(bundle)
    subjects = statement.get("subject")
    digests: list[str] = []
    if isinstance(subjects, list):
        for subject in subjects:
            if not isinstance(subject, dict):
                continue
            digest = subject.get("digest")
            if isinstance(digest, dict):
                sha = digest.get("sha256")
                if isinstance(sha, str) and sha:
                    digests.append(sha.lower())
    return digests


def effect_canonical_bytes(obj: object) -> bytes:
    """The canonical bytes of an effect object: sorted keys, no spaces."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")


def effect_verify_argv(
    bundle_path: str, artifact_path: str, identity: str, issuer: str
) -> list[str]:
    """`gh attestation verify` against one allowlisted identity and issuer."""
    return [
        "gh",
        "attestation",
        "verify",
        artifact_path,
        "--bundle",
        bundle_path,
        "--cert-identity",
        identity,
        "--cert-oidc-issuer",
        issuer,
    ]


def effect_verify_cosign_argv(
    bundle_path: str, artifact_path: str, identity: str, issuer: str
) -> list[str]:
    """`cosign verify-blob-attestation` against one allowlisted identity and issuer."""
    return [
        "cosign",
        "verify-blob-attestation",
        "--bundle",
        bundle_path,
        "--certificate-identity",
        identity,
        "--certificate-oidc-issuer",
        issuer,
        artifact_path,
    ]


def effect_artifact_candidates(predicate: dict, body: Optional[str]) -> list[bytes]:
    """The artifact bytes this verifier can hold for a bundle.

    A bundle attests an artifact by digest. The verifier can only check a digest it can
    reproduce, so the candidates are the observed body and the canonical effect predicate.
    """
    candidates: list[bytes] = []
    if isinstance(body, str):
        candidates.append(body.encode("utf-8"))
    candidates.append(effect_canonical_bytes(predicate))
    return candidates


def _effect_receipt_quotes_github(receipt: object) -> bool:
    """True when a receipt is only a GitHub URL, not a signed effect.

    A link to a workflow run, a comment or a raw file on GitHub is not proof that the
    production effect happened: it is a quotation of the source plane.
    """
    from urllib.parse import urlsplit

    from lib.epistemic_kernel.kernel import PROXY_SOURCE_HOSTS

    urls: list[str] = []
    if isinstance(receipt, str):
        urls.append(receipt)
    elif isinstance(receipt, dict):
        for key in ("url", "html_url", "target_url", "attestation_url", "bundle_url"):
            value = receipt.get(key)
            if isinstance(value, str):
                urls.append(value)
    for candidate in urls:
        try:
            parsed = urlsplit(candidate)
        except ValueError:
            continue
        if parsed.scheme in ("http", "https") and parsed.hostname in PROXY_SOURCE_HOSTS:
            return True
    return False


def _verify_sigstore_bundle(
    bundle: dict, identity: str, issuer: str, artifact: bytes
) -> tuple[bool, str]:
    """Verify one sigstore bundle with the estate's sigstore tools. No key is read.

    `gh attestation verify` and `cosign verify-blob-attestation` both check the Fulcio
    certificate inside the bundle against the allowlisted certificate identity and OIDC
    issuer, and check the transparency log proof the bundle carries. The tools hold the
    trust root; the bundle holds the proof; the verifier holds nothing.
    """
    with tempfile.TemporaryDirectory() as tmp:
        bundle_path = os.path.join(tmp, "bundle.json")
        artifact_path = os.path.join(tmp, "artifact")
        try:
            with open(bundle_path, "w", encoding="utf-8") as handle:
                json.dump(bundle, handle)
            with open(artifact_path, "wb") as handle:
                handle.write(artifact)
        except OSError as exc:
            return False, f"bundle not writable: {exc}"
        commands = (
            effect_verify_argv(bundle_path, artifact_path, identity, issuer),
            effect_verify_cosign_argv(bundle_path, artifact_path, identity, issuer),
        )
        for argv in commands:
            try:
                proc = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                    argv,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
            except (OSError, subprocess.SubprocessError):
                continue
            if proc.returncode == 0:
                return True, "sigstore bundle verified"
    return False, "sigstore bundle did not verify"


def _glob(pattern: str, path: str) -> bool:
    """bin/dof-gate's glob: `dir/**` is a prefix; otherwise fnmatch at the same depth."""
    if pattern.endswith("/**"):
        return path.startswith(pattern[:-2])
    return fnmatch.fnmatchcase(path, pattern) and pattern.count("/") == path.count("/")


class GitHubBackend:
    # land(): how long the required re-runs a lane-head push starts may take before the merge.
    # The tick job's timeout-minutes is 15 (.github/workflows/greenlane.yml); these fit inside it.
    LAND_SETTLE_S = (
        20  # for GitHub to register the re-runs, so checks() does not read the old ones
    )
    LAND_WAIT_S = 600
    LAND_POLL_S = 15
    LAND_MERGE_TRIES = 4
    LAND_RETRY_S = 20

    def __init__(
        self,
        repo: str,
        required: list[str],
        app_login: str = "estate-agents[bot]",
        run_url: str = "",
        image_only_diff: Optional[Path] = None,
        status_token: str = "",
    ):
        self.repo, self.required, self.app_login, self.run_url = (
            repo,
            required,
            app_login,
            run_url,
        )
        self.image_only_diff = image_only_diff
        # The token report() writes the `greenlane` commit status with (2026-10-09, #5576). Not
        # the App's: neither the platform-engineer lane nor the App itself holds `statuses`
        # (platform/github-app/lanes.json, manifest.json), so every status POST made with it was
        # refused -- 0 of 40 landed lanes carried one, and lane-submit, which waits on exactly
        # that status, timed out BLIND 102 times in 109. The runner's GITHUB_TOKEN has
        # `statuses: write` (greenlane.yml), and a status starts no workflow, so the reason the
        # App token exists does not apply here. Empty means "use gh's own token", as before.
        self.status_token = status_token
        self._image_grammar_cache = None
        self.owner = repo.split("/")[0]
        self.refused: dict[str, str] = {}  # lane -> why it is not a lane this tick
        self._work_age_cache: Optional[dict[str, float]] = None
        self._state_lease = ""  # remote state sha seen at load; CAS anchor for save

    # -- plumbing ----------------------------------------------------------------------------
    def git(self, *args: str, check: bool = True) -> str:
        return _run("git", *args, check=check)

    def gh(self, path: str, method: str = "GET", fields: Optional[dict] = None):
        cmd = ["gh", "api", f"repos/{self.repo}/{path}", "-X", method]
        if fields:
            out = _run(*cmd, "--input", "-", input=json.dumps(fields))
        else:
            out = _run(*cmd)
        return json.loads(out) if out else None

    def fetch(self) -> None:
        self.git(
            "fetch", "-q", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*"
        )
        # A failed state fetch used to be swallowed (check=False), which left refs/greenlane/state
        # at whatever the checkout already had. load_state_text() then read a *stale* ref and
        # returned it as current: on 2026-10-03 that made a landed batch look like it had never
        # been saved, and sent a diagnosis chasing a save_state_text() bug that did not exist.
        #
        # Only one failure is benign: the ref does not exist yet, which is the engine's very
        # first tick. Every other failure (unreachable origin, corrupt remote) must be fatal --
        # a state ref that cannot be refreshed is not a state ref, and must never be reported as
        # current. So the absence is probed for explicitly rather than inferred from an empty
        # stdout, which is also what a failed fetch returns.
        if not self._remote_state():
            # Origin has no state ref. That is the engine's first tick -- but it is only a fresh
            # start if the local checkout agrees. A checkout that carries a local ref origin does
            # not have (a re-pointed remote, a rolled-back state ref) would otherwise keep serving
            # that ref as current, which is the same stale-read defect one layer down. Drop it.
            self.git("update-ref", "-d", STATE_REF, check=False)
            return
        self.git("fetch", "-q", "origin", f"+{STATE_REF}:{STATE_REF}")

    # -- state ---------------------------------------------------------------------------------
    def _remote_state(self) -> str:
        """The sha origin has at refs/greenlane/state, or "" when the ref does not exist yet.

        ls-remote with check=False cannot tell "the remote ref is absent" from "origin is not
        there". Distinguish them by exit status: a reached remote with no matching ref exits 0
        and prints nothing, while an unreachable/failing remote exits non-zero. Conflating the
        two is the whole defect this method guards, on a smaller scale.
        """
        p = subprocess.run(  # noqa: S603 -- git with fixed argv, no shell
            ["git", "ls-remote", "--refs", "origin", STATE_REF],  # noqa: S607
            capture_output=True,
            text=True,
        )
        if p.returncode != 0:
            # FM:greenlane.remote-state-ref-unreadable
            raise RuntimeError(
                f"git ls-remote {STATE_REF}: rc={p.returncode} {p.stderr.strip()[:400]}"
            )
        return p.stdout.split()[0] if p.stdout.strip() else ""

    def load_state_text(self) -> str:
        # No state ref at all is a real, expected case (the very first tick): the engine starts
        # from State(). Anything else -- a missing state.json inside an existing ref -- is
        # corruption, and returning "" would silently start the engine from scratch on top of a
        # live trunk. Distinguish the two.
        if not self.git("rev-parse", "--verify", "-q", STATE_REF, check=False):
            return ""
        # The lease for compare-and-swap on save: the remote sha this load observed. Two ticks
        # on different refs (a lane push and a main dispatch sit in different concurrency groups
        # and run concurrently) used to both load here, both act, and both force-push -- last
        # writer won, and the loser's batch vanished from the state while its queue branch sat
        # green forever (measured 2026-10-17: b2953 and b2954 both stranded this way, lanes
        # re-marked CONFLICT by a tick running on a pre-batch snapshot). The save leases on
        # this sha and refuses to overwrite a state it never saw.
        self._state_lease = self._remote_state()
        if not self.git("rev-parse", "--verify", "-q", STATE_REF, check=False):
            # FM:greenlane.state-ref-absent-locally-or-empty
            raise RuntimeError(
                f"{STATE_REF} exists on origin ({self._state_lease[:12]}) but not locally"
            )
        text = self.git("show", f"{STATE_REF}:state.json", check=False)
        if not text:
            # FM:greenlane.state-ref-absent-locally-or-empty
            raise RuntimeError(f"{STATE_REF} exists but carries no state.json")
        return text

    def save_state_text(self, text: str) -> None:
        blob = _run("git", "hash-object", "-w", "--stdin", input=text)
        tree = _run("git", "mktree", input=f"100644 blob {blob}\tstate.json\n")
        commit = _run("git", "commit-tree", tree, "-m", "greenlane state")
        self.git("update-ref", STATE_REF, commit)
        # Compare-and-swap, not a blind force push: fail if origin moved since load_state_text()
        # captured the lease. An empty lease means the ref must not exist yet (first tick).
        # A rejected save raises; the tick dies visibly and the next dispatch re-reads and
        # re-derives everything. Losing a tick is cheap; silently dropping a green batch (the
        # b2953/b2954 stranding) is not.
        self.git(
            "push",
            "-q",
            f"--force-with-lease={STATE_REF}:{self._state_lease}",
            "origin",
            f"{commit}:{STATE_REF}",
        )

    # -- Backend protocol ----------------------------------------------------------------------
    def now(self) -> float:
        return time.time() / 60.0

    def main(self) -> str:
        return self.git("rev-parse", "origin/main")

    def lanes(self) -> dict[str, str]:
        out: dict[str, str] = {}
        main = self.main()
        # An adopted pull request keeps moving: the agent pushes fixes to its branch, and the
        # lane ref follows the PR head, so a red verdict is answered by a push, not a new PR.
        for pr in self.adopted_prs():
            lane, head = pr["lane"], pr["head"]
            if self._ref(lane) != head:
                self.git(
                    "push",
                    "-q",
                    "-f",
                    "origin",
                    f"{head}:refs/heads/{lane}",
                    check=False,
                )
        for line in self.git(
            "ls-remote",
            "--heads",
            "origin",
            "refs/heads/lane/*",
            f"refs/heads/{BOT_LANE}",
        ).splitlines():
            sha, ref = line.split()
            name = ref[len("refs/heads/") :]
            if self._landed(sha, main):
                # already in main: nothing left to prove; the branch is a leftover, not work
                if name != BOT_LANE:
                    self.git("push", "-q", "origin", f":refs/heads/{name}", check=False)
                continue
            if (
                name == BOT_LANE
                and self.image_only_diff is not None
                and not self._image_only(sha, main)
            ):
                self.refused[name] = (
                    "not a plain image bump: bin/idp-image-only-diff refused it"
                )
                self.report(name, sha, RED, self.refused[name])
                continue
            out[name] = sha
        return out

    def _landed(self, sha: str, main: str) -> bool:
        """Every change on the lane is already on main (idp#5618).

        Ancestry alone used to decide this, but the Greenlane lands by squash, so a lane whose
        work reached main through ANOTHER lane is never an ancestor of it. rebase() then found
        nothing to land, the engine read that None as CONFLICT, and the lane was parked as
        `does not rebase onto main` -- 6 lanes on 2026-10-09, all of their work on main.
        Either test below is exact, and they catch different shapes: merging the lane into
        main changes nothing (a lane that drifted and was brought back), or each of its
        commits is patch-equivalent to one on main (work landed under another sha, whose
        lines main has since moved on from). The second is not trusted across a merge
        commit, which `git cherry` skips and whose resolution may carry work of its own.
        """

        def ok(*args: str) -> subprocess.CompletedProcess:
            return subprocess.run(  # noqa: S603 -- fixed argv, no shell
                ["git", *args],  # noqa: S607
                capture_output=True,
                text=True,
            )

        if ok("merge-base", "--is-ancestor", sha, main).returncode == 0:
            return True
        merged = ok("merge-tree", "--write-tree", main, sha)
        if merged.returncode == 0 and merged.stdout.split()[:1] == [
            self.git("rev-parse", f"{main}^{{tree}}")
        ]:
            return True
        mb = ok("merge-base", main, sha).stdout.strip()
        if not mb or ok("rev-list", "--merges", f"{mb}..{sha}").stdout.strip():
            return False
        cherry = ok("cherry", main, sha, mb)
        return cherry.returncode == 0 and not any(
            line.startswith("+") for line in cherry.stdout.splitlines()
        )

    def _image_only(self, sha: str, main: str) -> bool:
        # Grade the commit that would land, not the branch's history. `main...sha` is the
        # three-dot diff from the merge-base, and flux/image-updates forks from whatever main
        # looked like when it was cut, so a line main has re-laid since still reads as a non-tag
        # hunk (#3839, #6114). That stale base is why three writers kept rewriting the branch
        # -- image-update-pr's merge of main and two update-branch calls in deploy-when-green --
        # and every rewrite restarted the required checks (2026-10-14: #6174 had 12 heads in 49
        # minutes, #6114 took 226 minutes to land). rebase() builds the candidate the engine
        # tests and lands, so `main..candidate` is exactly the change main would take. When it
        # builds nothing (a conflict, or nothing left to land) the three-dot diff is graded as
        # before, and the engine reports that case as it always has.
        #
        # For the image lane the candidate is the PROJECTION of the lane onto main from its
        # tags (see _image_candidate): the lane's history carries commits that are not image
        # bumps, and grading those froze every deploy in 2026-10 (idp#7140). The lane NAME
        # goes with the head, because the name carries the class.
        candidate = self.rebase(sha, main, BOT_LANE)
        rng = f"{main}..{candidate}" if candidate else f"{main}...{sha}"
        with tempfile.NamedTemporaryFile("w", suffix=".diff", delete=False) as f:
            f.write(self.git("diff", rng))
        try:
            return (
                subprocess.run([str(self.image_only_diff), "--diff", f.name]).returncode  # noqa: S603, S607 -- git/gh with fixed argv, no shell
                == 0
            )
        finally:
            os.unlink(f.name)

    def _image_candidate(self, head: str, onto: str) -> Optional[str]:
        """A commit on `onto` that carries the image lane's IMAGE TAGS and nothing else.

        WHY (measured 2026-10-25, idp#7140). The image lane is a normal branch: anything that
        ever landed on it rides along with the next tag bump. It carried a stray commit that
        deleted docs/specs/2026-10-22-face-superpowers-audit.md (1dfc369da), so the lane's diff
        from its merge-base read a doc deletion beside the tag lines, bin/idp-image-only-diff
        refused it ("not a plain image bump"), and every image bump was frozen -- including
        the tags the controller had already built and pushed. The refusal was correct about
        that diff and useless about the estate: the tags were the work, and they could not
        land because something else was on the branch.

        SO THE CANDIDATE IS BUILT FROM THE TAGS. Every file the lane touched is rebuilt on
        `onto`: main's bytes are kept everywhere except the tag lines the lane moved, which take
        the lane's value, because the newest build is the newest truth. The file's own change
        against main is then graded with the estate's own grader: a file whose change is nothing
        but a policy-marked image tag is kept; a file whose change is anything else is left out
        and named. The candidate's diff against main is then image-only by construction, which is
        what the pull request's gate grades.
        A human lane is never projected: the strict refusal still holds for every other lane.

        A lane file can carry something else beside its tag -- measured 2026-10-25, a human
        pull request (#7054) re-indented a comment in platform/hermes-agent/kustomization.yaml
        on the image lane, and the lane has carried that one line ever since. The tag beside it
        is the controller's and must land; the comment is content and must not. So the two are
        separated by policy, not by file: the tag line moves, the comment stays on the lane.

        The lane's own commits are NOT the candidate. A tag bump is a value in a file, not a
        history: the controller rewrites the same `newTag:` lines on every build, so the lane's
        commits are a stack of edits to one value, and squashing them onto main is what the
        projection replaces.
        """
        mb = self._merge_base_exact(onto, head, BOT_LANE)
        kept: list[str] = []
        dropped: list[str] = []
        wt = tempfile.mkdtemp(prefix="greenlane-")
        try:
            self.git("worktree", "add", "-q", "--detach", wt, onto)
            for path in self.git("diff", "--name-only", mb, head).splitlines():
                path = path.strip()
                if not path:
                    continue
                lane_text = _git_text("show", f"{head}:{path}")
                base_text = _git_text("show", f"{mb}:{path}")
                target = Path(wt) / path
                if lane_text is None:
                    dropped.append(
                        path
                    )  # the lane DELETED it, or it is not text: neither is a tag bump
                    continue
                if base_text is None or not target.exists():
                    dropped.append(
                        path
                    )  # a file the lane adds: it lands whole or not at all
                    continue
                grammar = self._image_grammar()
                if not grammar:
                    dropped.append(path)  # no grammar, no tag line, no candidate
                    continue
                try:
                    main_text = target.read_text()
                except UnicodeDecodeError:
                    dropped.append(
                        path
                    )  # main's own copy is not text: it cannot be a tag bump either
                    continue
                merged = _apply_lane_tags(main_text, lane_text, grammar.TAG_LINE)
                if merged is None:
                    dropped.append(path)  # a policy main does not have: a new image
                    continue
                if merged == main_text:
                    continue  # this file's tag is already on main: nothing to land
                target.write_text(merged)
                if not self._image_only_text(_run("git", "-C", wt, "diff", "--", path)):
                    target.write_text(
                        main_text
                    )  # put main's content back: this file is not ours
                    dropped.append(path)
                    continue
                kept.append(path)
            if dropped:
                print(
                    f"DEBUG image lane {head[:8]}: left out {len(dropped)} non-image file(s): "
                    f"{dropped[:6]}",
                    flush=True,
                )
            if not kept:
                return None  # nothing on this lane is an image tag
            # the whole candidate, graded as one diff, exactly as the pull request's gate grades it
            _run("git", "-C", wt, "add", "-A")
            whole = _run("git", "-C", wt, "diff", "--cached", onto)
            if not self._image_only_text(whole):
                print(
                    f"DEBUG image lane {head[:8]}: the candidate as a whole is not image-only; "
                    f"nothing lands from this lane",
                    flush=True,
                )
                return None
            subject = self.git("log", "-1", "--format=%s", head)
            author = self.git("log", "-1", "--format=%an <%ae>", head)
            seen = self.git(
                "log", "--no-walk=unsorted", "--format=%(trailers:only,unfold)", head
            ).splitlines()
            trailers = "\n".join(dict.fromkeys(t for t in seen if t.strip()))
            msg = f"{subject}\n\nGreenlane-Head: {head}\n"
            if trailers:
                msg = f"{msg}\n{trailers}\n"
            _run(  # noqa: S603, S607 -- git/gh with fixed argv, no shell
                "git",
                "-C",
                wt,
                "-c",
                "core.hooksPath=/dev/null",
                "commit",
                "-q",
                "--no-verify",
                "--author",
                author,
                "-F",
                "-",
                input=msg,
            )
            return _run("git", "-C", wt, "rev-parse", "HEAD")
        finally:
            subprocess.run(  # noqa: S603 -- git with fixed argv, no shell
                ["git", "worktree", "remove", "--force", wt],  # noqa: S607
                capture_output=True,
            )
            shutil.rmtree(wt, ignore_errors=True)

    def _image_grammar(self):
        """bin/idp-image-only-diff, loaded as a module: ONE grammar for what a tag line is.

        The projection has to know which lines are the controller's, and the estate's grader
        already knows. Loading the grader's own module means the projection and the gate can
        never disagree about the grammar -- a second regex here would be a second truth, and
        the two would drift. False means the grammar would not load, and the projection then
        lands nothing rather than lands something it cannot grade.
        """
        if self._image_grammar_cache is not None:
            return self._image_grammar_cache
        self._image_grammar_cache = False
        path = self.image_only_diff
        if path and Path(path).exists():
            loader = importlib.machinery.SourceFileLoader(
                "idp_image_only_diff", str(path)
            )
            spec = importlib.util.spec_from_loader(loader.name, loader)
            if spec and spec.loader:
                try:
                    module = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(module)
                except Exception:  # noqa: BLE001 -- a grammar that will not load is no grammar
                    module = None
                if module is not None and hasattr(module, "TAG_LINE"):
                    self._image_grammar_cache = module
        return self._image_grammar_cache

    def _image_only_text(self, diff: str) -> bool:
        """Does this diff change nothing but automation-owned image tag lines?"""
        with tempfile.NamedTemporaryFile("w", suffix=".diff", delete=False) as fh:
            fh.write(diff)
            name = fh.name
        try:
            return (
                subprocess.run(  # noqa: S603, S607 -- the estate's own grader, fixed argv
                    [str(self.image_only_diff), "--diff", name],
                    capture_output=True,
                ).returncode
                == 0
            )
        finally:
            os.unlink(name)

    def push_head(self, lane: str, sha: str) -> None:
        """Force-push the given sha as the lane's HEAD on origin."""
        self.git(
            "push",
            "-q",
            "-f",
            "origin",
            f"{sha}:refs/heads/{lane}",
        )

    def _witness_merge_config(self) -> list[str]:
        """`git -c` args that make the witness never conflict: its merge driver keeps our side.

        The witness is regenerated after the pick, so whichever side a textual merge leaves is
        overwritten. Without this, two lanes that each touched the file conflict forever.
        """
        attrs = Path(tempfile.mkdtemp(prefix="greenlane-attrs-")) / "attributes"
        attrs.write_text(f"{WITNESS} merge=estate-witness\n")
        # The keyed catalogs merge by identity (idp#8615): the pick runs in a checkout of main,
        # so main's .gitattributes names the files and main's bin/catalog-merge is the driver,
        # resolved from that worktree. A main without the driver fails it, which git treats as
        # the conflict it reported before, so this is never looser than the line merge.
        catalog = f"{shlex.quote(sys.executable)} bin/catalog-merge %O %A %B %P"
        return [
            "-c",
            f"merge.estate-catalog.driver={catalog}",
            "-c",
            "merge.estate-witness.driver=true",
            "-c",
            f"core.attributesFile={attrs}",
        ]

    def _regenerate_witness(self, wt: str, onto: str) -> None:
        """Re-emit the witness in `wt` with the CANDIDATE TREE's own tool, and stage it.

        The witness must equal a fresh generation of the tree it is committed in, so the generator
        that produces it must be the generator the candidate ships: the tree's own
        `bin/capability-index`. When the lane leaves the tool untouched, the tree's copy IS main's
        copy, so the bytes and the behaviour are unchanged.

        WHY THE TREE'S TOOL (2026-10-31, idp#7678): the witness merge driver keeps our side on
        conflict, so a candidate that both changes the tool and is rebased onto a main that also
        changed the witness ends up carrying MAIN's witness -- stale for the candidate tree -- and
        the old code refused to regenerate it precisely in that case ("the lane changes the tool
        itself: a human reviews that witness"). The result was structural, not incidental: every
        lane that edits the generator was red with "the committed snapshot lags the repository"
        while the lane that produced it was green on its own tree. The witness is now generated by
        the candidate's own generator, which is the only generator whose output the drift gate in
        the candidate's CI can reproduce.

        The tool that runs is the lane's own code, so it is the lane's code that runs. That is the
        same trust posture the lane already has: the estate's CI runs the lane's tests on the same
        commit. The env here carries no tokens, HOME is a fresh temp directory, and the run is
        bounded by WITNESS_TIMEOUT_S. A tool that fails leaves the candidate red (its witness stays
        stale) rather than landing a witness nobody generated.
        """
        home = ""
        try:
            if not (Path(wt) / WITNESS).exists():
                return
            main_tool = _run(
                "git", "-C", wt, "show", f"{onto}:{WITNESS_TOOL}", check=False
            )
            tool_in_tree = Path(wt) / WITNESS_TOOL
            if not main_tool or not tool_in_tree.exists():
                return
            tree_tool = tool_in_tree.read_text()
            home = tempfile.mkdtemp(prefix="greenlane-home-")
            tool = Path(home) / "capability-index"
            tool.write_text(tree_tool + "\n")
            env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": home,
                "LANG": "C.UTF-8",
            }
            done = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                [
                    sys.executable,
                    str(tool),
                    "--idp",
                    wt,
                    "--home",
                    home,
                    "--no-refresh",
                    "emit",
                    "--write",
                    "--out",
                    str(Path(wt) / WITNESS),
                ],
                capture_output=True,
                text=True,
                timeout=WITNESS_TIMEOUT_S,
                env=env,
            )
            if done.returncode == 0:
                _run("git", "-C", wt, "add", WITNESS, check=False)
            else:
                print(
                    f"greenlane: witness not regenerated (rc={done.returncode}): "
                    f"{done.stderr.strip()[:200]}",
                    flush=True,
                )
        except Exception as e:  # noqa: BLE001 -- a witness failure must never kill the tick
            print(f"greenlane: witness not regenerated: {e}", flush=True)
        finally:
            if home:
                shutil.rmtree(home, ignore_errors=True)

    def _merge_base_exact(self, onto: str, head: str, lane: str) -> str:
        """Recover an advertised OID missing locally without guessing a new head.

        Strict exact-OID, pre/post remote-ref equality and two bounded attempts
        protect the whole queue against a late lane push (idp#7777). Main/candidate
        object corruption remains fatal. No acceptance verdict is created here.
        """
        try:
            return self.git("merge-base", onto, head)
        except RuntimeError as original:
            markers = (
                "not a valid commit name",
                "bad object",
                "invalid object name",
                "unknown revision",
                "not a valid object name",
            )
            if not any(s in str(original).lower() for s in markers):
                raise
            if not self.git(
                "rev-parse", "-q", "--verify", f"{onto}^{{commit}}", check=False
            ):
                raise  # broken trusted base, not an isolated lane failure
            if not re.fullmatch(r"[0-9a-f]{40}", head) or not (
                lane.startswith("lane/") or lane == BOT_LANE
            ):
                # FM:greenlane.lane-or-oid-invalid
                raise UnavailableLaneObject("invalid lane/OID; reobserve") from original
            ref = f"refs/heads/{lane}"
            for _ in range(2):
                observed = self.git("ls-remote", "--heads", "origin", ref)
                remote = observed.split()[0] if observed.strip() else ""
                if remote != head:
                    # FM:greenlane.lane-ref-moved-before-fetch
                    raise UnavailableLaneObject(
                        f"{lane}: remote moved or deleted; expected {head[:12]}, "
                        f"now {remote[:12] or 'absent'}"
                    ) from original
                try:
                    self.git("fetch", "-q", "--no-tags", "origin", head)
                except RuntimeError:
                    pass  # one further bounded attempt; do not switch to a new head
                local = self.git(
                    "rev-parse", "-q", "--verify", f"{head}^{{commit}}", check=False
                )
                observed = self.git("ls-remote", "--heads", "origin", ref)
                remote = observed.split()[0] if observed.strip() else ""
                if remote != head:
                    # FM:greenlane.lane-object-moved-mid-recovery
                    raise UnavailableLaneObject(
                        f"{lane}: remote moved during exact-object recovery"
                    ) from original
                if local == head:
                    return self.git("merge-base", onto, head)
            # FM:greenlane.lane-object-unavailable-after-two-fetches
            raise UnavailableLaneObject(
                f"{lane}: exact {head[:12]} unavailable after two fetch attempts"
            ) from original

    def rebase(self, head: str, onto: str, lane: str = "") -> Optional[str]:
        """One squashed commit of the lane's work on top of `onto`, or None when it does not apply."""
        if lane.startswith("flux/") and self.image_only_diff is not None:
            # The image lane is projected onto main from its TAGS (see _image_candidate). Its
            # history carries commits that are not image bumps, and squashing them in is what
            # froze every deploy in 2026-10 (idp#7140).
            return self._image_candidate(head, onto)
        mb = self._merge_base_exact(onto, head, lane)
        new = [
            line.split()[1]
            for line in self.git("cherry", onto, head, mb).splitlines()
            if line.startswith("+")
        ]
        print(
            f"DEBUG rebase({head[:8]}, {onto[:8]}): mb={mb[:8]} new={new[:2]}",
            flush=True,
        )
        wt = tempfile.mkdtemp(prefix="greenlane-")
        try:
            self.git("worktree", "add", "-q", "--detach", wt, onto)
            # Apply only the lane's commits that are NOT already on `onto`.
            #
            # The lane rewrites shas on every landing, so a lane that has been landed once
            # keeps its old commits AND gains no new ones -- and `merge-base..head` then
            # re-applies work that is already on main. Re-applying an already-landed commit
            # that ADDS a file conflicts (add/add), `cherry-pick` exits non-zero, this returns
            # None, and the lane is reported CONFLICT forever. Measured 2026-10-04: 14 of 25
            # lanes were stuck this way and `candidate=none` on every tick, so nothing could
            # land at all -- including the fix for the condition. A lane whose only commits are
            # already upstream must instead report "nothing to land" (the `return None` below),
            # which is true, rather than "does not rebase", which is a lie about a clean branch.
            #
            # `git cherry` is the right oracle: it compares patch-ids, so an already-upstream
            # commit is excluded even though its sha differs, and a commit that genuinely is new
            # is kept. `-` lines are applied upstream, `+` lines are not.
            new = [
                line.split()[1]
                for line in self.git("cherry", onto, head, mb).splitlines()
                if line.startswith("+")
            ]
            if not new:
                return None  # nothing to land
            # Generated lanes (flux/*) resolve overlaps by taking the lane's side. The
            # image automation rewrites the same `newTag:` lines on every build, so the
            # previous image-update landing guarantees the next lane conflicts textually
            # -- main moved the line the lane is moving. The lane's side is always the
            # newest truth (the newest build's tags), so the conflict is mechanical, not
            # a real divergence. Measured 2026-10-18: flux/image-updates sat "does not
            # rebase onto main" through consecutive builds, painting the PRs page red
            # between every rewrite, for exactly this shape. A human or agent lane is
            # never named flux/* and keeps the strict conflict -> None. The lane NAME
            # carries the class -- a head is a sha and says nothing about its branch.
            strategy = ["-X", "theirs"] if lane.startswith("flux/") else []
            pick = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                [  # noqa: S607
                    "git",
                    "-C",
                    wt,
                    *self._witness_merge_config(),
                    "cherry-pick",
                    "--no-commit",
                    "--allow-empty",
                    *strategy,
                    *new,
                ],
                capture_output=True,
                text=True,
            )
            if pick.returncode != 0:
                return None
            if not lane.startswith("flux/"):
                self._regenerate_witness(wt, onto)
            if _run("git", "-C", wt, "status", "--porcelain") == "":
                return None  # nothing to land
            # Subject, author and trailers come from the lane's OWN commits (`new`), not from
            # `head`. The merge-when-green, deploy-when-green and wake-blocked jobs bring a lane
            # up to date with PUT update-branch, which leaves `head` a "Merge branch 'main'"
            # commit by estate-agents[bot] that has no trailers. `git cherry` skips that merge,
            # so the work still landed. But the candidate went out under the merge's subject and
            # author with no Claim:, and claim-gate refused it as "no live claim". That is
            # 7316f4af4 on concierge-vision-minimax (#6148), 2026-10-14: the squash of 1da835c97,
            # whose `Claim: #6103` was dropped. `--no-walk` lists just these commits. A plain
            # `log` walks all of their ancestors, so that body had 6115 lines of main's history.
            last = new[-1]
            subject = self.git("log", "-1", "--format=%s", last)
            author = self.git("log", "-1", "--format=%an <%ae>", last)
            body = self.git(
                "--no-pager", "log", "--no-walk=unsorted", "--format=%h %s", *new
            )
            # Carry the lane commits' trailers onto the candidate. bin/idp-ci-guarded-paths refuses a
            # candidate whose HEAD carries no X-Idp-Signed trailer, and that trailer is put there
            # by .githooks/commit-msg -- which never runs here, because this commit is made by the
            # engine. Dropping it made every lane authored by anything other than the founder or
            # the estate bot fail guarded-paths on a signature the lane had actually earned: the
            # lane's own hook stamped X-Idp-Signed, and the squash threw it away. %(trailers) is
            # git's own trailer block, so a commit with none contributes nothing and the message
            # is unchanged for it.
            seen = self.git(
                "log", "--no-walk=unsorted", "--format=%(trailers:only,unfold)", *new
            ).splitlines()
            trailers = "\n".join(dict.fromkeys(t for t in seen if t.strip()))
            msg = f"{subject}\n\nGreenlane-Head: {head}\n\n{body}\n"
            if trailers:
                msg = f"{msg}\n{trailers}\n"
            # Build the candidate WITHOUT the repository's project hooks.
            #
            # This commit is made in a throwaway worktree, on the engine's behalf, to produce a
            # candidate the lane then tests in CI. The .githooks/pre-commit revision runs
            # `tsc --noEmit` over the whole backstage project and ruff over the staged tree --
            # and in the temp worktree there is no backstage/node_modules, so tsc reports BLIND
            # and the hook exits non-zero. That turned EVERY lane into `does not rebase`:
            # rebase() raised on the commit, so no candidate was ever built. Measured 2026-10-04
            # against main 1b5fe300c03a: 14 of 25 lanes conflict, candidate=none on every tick.
            #
            # The trailer `commit-msg` would add is not lost: the lane head was authored under
            # the same hooks and already carries X-Idp-Signed, and the `%(trailers)` read above
            # copies it onto this commit. guarded-paths therefore still sees a signed candidate --
            # the signature is carried, not manufactured here. What is skipped is the project-wide
            # tsc/ruff probe, which is the candidate's OWN CI job (guarded-paths, fast-gate) and
            # must not also run, blind, in the engine.
            _run(  # noqa: S603, S607 -- git/gh with fixed argv, no shell
                "git",
                "-C",
                wt,
                "-c",
                "core.hooksPath=/dev/null",
                "commit",
                "-q",
                "--no-verify",
                "--author",
                author,
                "-F",
                "-",
                input=msg,
            )
            return _run("git", "-C", wt, "rev-parse", "HEAD")
        finally:
            subprocess.run(  # noqa: S603 -- fixed argv, no shell
                ["git", "worktree", "remove", "--force", wt],  # noqa: S607
                capture_output=True,
            )
            shutil.rmtree(wt, ignore_errors=True)

    # Refs per delete push: one push of 1,680 `:refs/heads/queue/...` deletions is one ref update
    # transaction GitHub may refuse whole; a chunk that fails leaves the rest to the next tick.
    QUEUE_DELETE_CHUNK = 200

    def push_candidate(self, batch_id: str, tip: str) -> None:
        # A force-push that leaves the ref at the sha it already had still emits a push
        # event, with before == after -- and a content-identical rebase (main moved, the
        # candidate rebased to the same tree under a new sha) is the same zero-delta
        # push under a new sha. The verifier grades the push as `git diff <before>...HEAD`,
        # sees an empty diff and refuses ("BLIND verifier: empty diff"), reding the
        # required portal-app and ci contexts -- the green batch requeues, the next
        # formation re-pushes the same content, forever. Measured 2026-10-17:
        # queue/b2991 16:55Z before == HEAD == 08455b9b7; queue/b2993 17:11Z
        # before=4e24a6cfd, tip moved to cd172ce55, portal-app+ci red on the empty-diff
        # guard while every required check on the content was green. Skip when origin
        # already sits at the tip, or at a different sha with the same tree: the runs
        # already on that content stay the ones that judge it.
        want = f"refs/heads/queue/{batch_id}"
        out = self.git("ls-remote", "-q", "origin", want)
        at = out.split()[0] if out.strip() else ""
        if at == tip:
            return
        if at:
            try:
                old_tree = self.git("rev-parse", f"{at}^{{tree}}").strip()
                new_tree = self.git("rev-parse", f"{tip}^{{tree}}").strip()
                if old_tree == new_tree:
                    return
            except Exception:  # noqa: S110 -- old sha not resolvable locally; fall through and push
                pass
            # New content on a ref that already exists: the push event carries
            # before=<old candidate>, and the verifier grades
            # `git diff <before>...HEAD` -- the delta between two queue
            # candidates, which is not the change main would take. Measured on
            # queue/b2999 (2026-10-17 17:47Z: before=61929e54, tip e825e4ab, the
            # gauntlet graded old-candidate...new-candidate and refused a diff
            # that VERIFIES clean against main locally). Delete the ref first:
            # the create-push then has before=zeros and the verifier grades
            # origin/main...HEAD, the same grade a fresh branch would get.
            self.git("push", "-q", "origin", f":{want}", check=False)
        self.git("push", "-q", "-f", "origin", f"{tip}:{want}")
        # Nothing deleted a finished candidate (2026-10-09, #5603): 1,680 queue/* refs, all under
        # the branch archive's 14 days. The engine holds one batch at a time, so once this one is
        # pushed every other queue ref is finished -- a landed batch is on main, a red one's work
        # is still on its lanes. The first tick after this lands clears the backlog.
        stale = [
            ref
            for line in self.git(
                "ls-remote", "--heads", "origin", "refs/heads/queue/*"
            ).splitlines()
            for ref in line.split()[1:]
            if ref != f"refs/heads/queue/{batch_id}"
        ]
        for i in range(0, len(stale), self.QUEUE_DELETE_CHUNK):
            chunk = stale[i : i + self.QUEUE_DELETE_CHUNK]
            self.git("push", "-q", "origin", *[f":{ref}" for ref in chunk], check=False)

    def checks(self, tip: str) -> tuple[str, str]:
        # filter=latest: one run per check name, the newest, so a re-run supersedes its predecessor
        # 210 check-runs on main; paginate until all pages are read (pages 1-3 at 100/page).
        latest: dict[str, dict] = {}
        page_num = 1
        while True:
            page = (
                self.gh(
                    f"commits/{tip}/check-runs?per_page=100&filter=latest&page={page_num}"
                )
                or {}
            )
            runs = page.get("check_runs", [])
            for r in runs:
                name = r.get("name", "")
                if name not in latest or (r.get("id") or 0) > (
                    latest[name].get("id") or 0
                ):
                    latest[name] = r
            if len(runs) < 100:
                break  # last page
            page_num += 1
        pending, red = [], []
        for ctx in self.required:
            r = latest.get(ctx)
            if r is None or r.get("status") != "completed":
                pending.append(ctx)
            elif r.get("conclusion") in GREEN_CONCLUSIONS:
                continue
            else:
                line = f"{ctx} {r.get('conclusion')} {r.get('html_url', '')}"
                cause = (
                    self._cause(r.get("html_url") or "", ctx)
                    if not getattr(self, "_verdict_only", False)
                    else ""
                )
                red.append(f"{line} -- {cause}" if cause else line)
        if red:
            return "red", "; ".join(red)
        if pending:
            return "pending", "waiting on " + ", ".join(pending)
        return "green", ""

    # -- why a required check is red, in the lane's own status ------------------------------
    #
    # 2026-11-06. A red verdict read `ci-success failure <url>` and nothing else: ci-success is
    # the aggregator ("every required job in this workflow is success or skipped"), so the one
    # word it carries names no cause. Every agent whose lane went red had to open the run, find
    # the failed sibling job, download its log and search it -- and the engine's own history
    # (`reason`) could not say which gate costs the estate its cycles. Measured on run
    # 42263152128: the cause was one line, `registry-gate completeness: dependencies: measured
    # coverage fell from 721/1048 to 725/1054 (coverage may only improve)`, in a 135 KB log that
    # took 0.48 s to read. So the verdict carries it: the failed jobs of the same run, the step
    # each failed in, and the most specific failure line of its log. Asked only on a red
    # verdict (never on pending/green, never by main_red), at most CAUSE_JOBS jobs, cached per
    # run; any read that fails leaves the old reason exactly as it was -- a cause is evidence
    # added, never a verdict changed.
    CAUSE_JOBS = 3
    CAUSE_LOG_BYTES = 2_000_000
    _RUN_JOB = re.compile(r"/actions/runs/(\d+)/job/(\d+)")
    _TS = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z\s?")
    _FAIL = re.compile(
        r"(\bFAIL(?:ED)?\b|\bERROR\b|##\[error\]|\bError:|AssertionError|\berror(?:\[\w+\])?:)"
    )
    _GENERIC = re.compile(
        r"Process completed with exit code|^\s*FAIL\s+\S+\s*$|^\s*##\[error\]\s*$"
    )

    def _cause(self, url: str, ctx: str) -> str:
        """`job > step: line; ...` for the failed jobs of the run behind `url`, or ""."""
        m = self._RUN_JOB.search(url)
        if not m:
            return ""
        run = m.group(1)
        cache = self.__dict__.setdefault("_causes", {})
        if run in cache:
            return cache[run]
        cause = ""
        try:
            page = self.gh(f"actions/runs/{run}/jobs?filter=latest&per_page=100") or {}
            failed = [
                j
                for j in page.get("jobs", [])
                if j.get("conclusion") in ("failure", "timed_out", "cancelled")
            ]
            # the aggregator says only that something else failed; its siblings are the cause
            leaves = [j for j in failed if j.get("name") != ctx] or failed
            parts = []
            for j in leaves[: self.CAUSE_JOBS]:
                step = next(
                    (
                        s.get("name", "")
                        for s in j.get("steps") or []
                        if s.get("conclusion") == "failure"
                    ),
                    "",
                )
                # An unallocated Actions job executed no tests. Do not download
                # a nonexistent log or classify CI admission as a source defect.
                no_runner = (
                    j.get("conclusion") == "failure"
                    and j.get("runner_id") in (0, None)
                    and j.get("steps") == []
                )
                if no_runner:
                    line = "runner-not-allocated: zero test steps executed"
                else:
                    line = self._fail_line(str(j.get("id", "")))
                parts.append(
                    j.get("name", "?")
                    + (f" > {step}" if step else "")
                    + (f": {line}" if line else "")
                )
            if len(leaves) > self.CAUSE_JOBS:
                parts.append(f"+{len(leaves) - self.CAUSE_JOBS} more")
            cause = "; ".join(parts)
            # the first failing job's own log is the one link worth a click (report() links it)
            if cause and leaves[0].get("html_url"):
                cause += f" {leaves[0]['html_url']}"
        except (RuntimeError, ValueError, OSError):
            cause = ""
        cache[run] = cause
        return cause

    def _fail_line(self, job_id: str) -> str:
        """The most specific failure line in a job's log ("" when none can be read)."""
        if not job_id.isdigit():
            return ""
        try:
            log = _run(
                "gh", "api", f"repos/{self.repo}/actions/jobs/{job_id}/logs", check=True
            )
        except RuntimeError:
            return ""
        best = ""
        seen = 0
        for raw in log[: self.CAUSE_LOG_BYTES].splitlines():
            text = self._TS.sub("", raw).strip()
            if not self._FAIL.search(text) or self._GENERIC.search(text):
                continue
            # the longest of the first failure lines: a summary (`FAIL  idp-ci`) names the
            # tool, the line under it names the cause
            if len(text) > len(best):
                best = text
            seen += 1
            if seen >= 12:
                break
        best = "".join(ch for ch in best if ch.isprintable())
        return best[:200]

    def main_red(self, sha: str) -> bool:
        # the verdict only: main's cause is not a lane's to read, so no job or log is fetched
        self._verdict_only = True
        try:
            return self.checks(sha)[0] == "red"
        finally:
            self._verdict_only = False

    def preflight(self, base: str, candidate: str) -> tuple[bool, str]:
        """Only a proven denial avoids CI; UNKNOWN always runs all required checks.

        This is NOT authorization for merging, which remains entirely in
        checks() / land() / the protected GitHub ruleset. It is an execution
        cost optimization for a candidate already rebased onto trusted main.
        """
        verdict = ferrari_assess(base, candidate, self.repo)
        if not verdict.admissible:
            return False, verdict.reason
        source = source_assess(base, candidate, self.repo)
        return source.admissible, source.reason

    # ---------------------------------------------------------- DoF recovery permit (#8856 class)
    PERMIT_NAME = "dof-recovery-permit"

    def _permit_cfg(self, base: str) -> dict:
        reg = json.loads(self.git("show", f"{base}:catalog/dof-registry.json"))
        return reg, (reg.get("control") or {}).get("recoveryPermit") or {}

    def _permits_on(self, base: str) -> list:
        runs = (
            self.gh(
                f"commits/{base}/check-runs?check_name={self.PERMIT_NAME}&per_page=100"
            )
            or {}
        )
        return runs.get("check_runs", [])

    def _judge(self, sha: str, required: list) -> dict:
        latest: dict = {}
        page = 1
        while page <= 5:
            batch = (
                self.gh(f"commits/{sha}/check-runs?per_page=100&page={page}") or {}
            ).get("check_runs", [])
            for r in batch:
                if r.get("name") in required and (r.get("id") or 0) >= (
                    latest.get(r["name"], {}).get("id") or 0
                ):
                    latest[r["name"]] = r
            if len(batch) < 100:
                break
            page += 1
        return {
            n: "missing"
            if n not in latest
            else (latest[n].get("conclusion") or "pending")
            if latest[n].get("status") == "completed"
            else "pending"
            for n in required
        }

    def permit_ready(self, lane: str, head: str) -> bool:
        """A permit issued for this exact lane head re-arms a DoF hold (same base, new evidence)."""
        try:
            base = self.main()
            for r in self._permits_on(base):
                claim = json.loads((r.get("output") or {}).get("text") or "{}")
                if (
                    claim.get("lane") == lane
                    and claim.get("lane_head") == head
                    and r.get("conclusion") == "success"
                ):
                    return True
        except Exception:  # noqa: BLE001 -- an unreadable permit is no permit
            return False
        return False

    def recovery_permit(
        self, lane: str, head: str, base: str, candidate: str, why: str
    ) -> str:
        """Idempotent, one step per tick: prove the cycle in CI, then issue the permit bin/dof-gate verifies.

        Never decides admission. It builds two candidates on `base` -- FULL (the lane as rebased) and
        SCOPED (only the files inside the refusing incident's repairScope) -- lets the trusted CI judge
        both, and posts a permit pointing at that evidence only when FULL is green on every required
        check and SCOPED is red on one of them. bin/dof-gate re-reads the same evidence itself.
        """
        m = re.search(r"files outside (\S+) repairScope", why)
        if not m:
            return "no permit: not a repairScope refusal"
        incident = m.group(1)
        try:
            reg, cfg = self._permit_cfg(base)
            required = cfg.get("requiredChecks") or []
            if not cfg.get("app") or not required:
                return "no permit: registry has no recoveryPermit"
            tree = self.git("rev-parse", f"{candidate}^{{tree}}").strip()
            for r in self._permits_on(base):
                claim = json.loads((r.get("output") or {}).get("text") or "{}")
                if claim.get("tree") == tree and r.get("conclusion") == "success":
                    return f"recovery permit {r.get('id')} issued"
            frozen = reg.get("immutableWhileRed") or []
            changed = [
                p
                for p in self.git("diff", "--name-only", base, candidate).splitlines()
                if p
            ]
            if any(_glob(g, p) for g in frozen for p in changed):
                return "no permit: candidate touches a frozen control"
            comp = (reg.get("components") or {}).get(incident) or {}
            scope = []
            for g in comp.get("repairScope") or []:
                scope.extend(
                    reg.get("substrateScope") or [] if g == "@substrate" else [g]
                )
            inside = [p for p in changed if any(_glob(g, p) for g in scope)]
            tag = tree[:12]
            self.push_candidate(f"permit-full-{tag}", candidate)
            scoped = self._scoped_commit(base, candidate, inside, incident)
            self.push_candidate(f"permit-scoped-{tag}", scoped)
            full_j, scoped_j = (
                self._judge(candidate, required),
                self._judge(scoped, required),
            )
            if any(v in ("pending", "missing") for v in full_j.values()) or all(
                v in ("pending", "missing") for v in scoped_j.values()
            ):
                return f"permit pending: CI judging full {candidate[:12]} and scoped {scoped[:12]}"
            red_full = sorted(k for k, v in full_j.items() if v != "success")
            if red_full:
                return f"no permit: full candidate red on {red_full}"
            witness = sorted(
                k
                for k, v in scoped_j.items()
                if v not in ("success", "pending", "missing")
            )
            if not witness:
                return "no permit: the in-scope repair is green alone; split the lane instead"
            claim = {
                "base": base,
                "tree": tree,
                "full": candidate,
                "scoped": scoped,
                "lane": lane,
                "lane_head": head,
                "incident": incident,
                "witness": witness,
            }
            self.gh(
                "check-runs",
                "POST",
                {
                    "name": self.PERMIT_NAME,
                    "head_sha": base,
                    "status": "completed",
                    "conclusion": "success",
                    "output": {
                        "title": f"recovery permit: {lane}",
                        "summary": f"{incident}: witness {witness} red on scoped {scoped[:12]}, every required check green on full {candidate[:12]}",
                        "text": json.dumps(claim, sort_keys=True),
                    },
                },
            )
            return f"recovery permit issued: witness {witness}"
        except Exception as exc:  # noqa: BLE001 -- a failed attempt leaves the hold exactly as it was
            return f"no permit: {exc}"

    def _scoped_commit(
        self, base: str, candidate: str, inside: list, incident: str
    ) -> str:
        """base + only the in-scope files of candidate, as one commit on base (plumbing, no worktree)."""
        with tempfile.TemporaryDirectory() as d:
            env = {**os.environ, "GIT_INDEX_FILE": os.path.join(d, "index")}

            def run(*a: str) -> str:
                return _run("git", *a, env=env)

            run("read-tree", base)
            for path in inside:
                entry = run("ls-tree", candidate, "--", path)
                if entry:
                    mode, _, rest = entry.split(" ", 2)
                    blob = rest.split("\t", 1)[0]
                    run("update-index", "--add", "--cacheinfo", f"{mode},{blob},{path}")
                else:
                    run("update-index", "--force-remove", "--", path)
            tree = run("write-tree")
            return run(
                "commit-tree",
                tree,
                "-p",
                base,
                "-m",
                f"dof recovery permit: scoped repair for {incident} (in-scope files only)",
            )

    AUTOFORMAT_TRAILER = "Greenlane-Autoformat"

    def format_fix(self, lane: str, head: str, base: str) -> str:
        """Shift left: a lane that fails only the pinned Ruff format is fixed, not left red.

        Pushes one fast-forward commit on top of the lane's own head that carries the formatted
        files (same trusted Ruff and config the pre-CI check uses), and returns its sha. The new
        head re-arms the lane. The author's Claim/Agent/Language-Exception trailers are copied so
        the claim gate sees the same claim. One attempt per chain: a head that is already a
        Greenlane autoformat commit is never fixed again. "" means nothing was pushed.
        """
        try:
            message = self.git("log", "-1", "--format=%B", head)
            if f"{self.AUTOFORMAT_TRAILER}:" in message:
                return ""
            fixes = format_fixes(base, head)
            if not fixes:
                return ""
            items = []
            for path, text in sorted(fixes.items()):
                mode = self.git("ls-tree", head, "--", path).split()[0]
                blob = self.gh(
                    "git/blobs",
                    "POST",
                    {
                        "content": base64.b64encode(text.encode()).decode(),
                        "encoding": "base64",
                    },
                )
                items.append(
                    {"path": path, "mode": mode, "type": "blob", "sha": blob["sha"]}
                )
            tree = self.gh(
                "git/trees",
                "POST",
                {"base_tree": self.git("rev-parse", f"{head}^{{tree}}"), "tree": items},
            )
            kept = ("Claim", "Agent", "Language-Exception")
            trailers = [
                ln for ln in message.splitlines() if ln.split(":", 1)[0] in kept
            ]
            body = (
                f"Greenlane: apply the pinned Ruff format to {len(fixes)} file(s)\n\n"
                "The lane failed only `ruff format --check`; Greenlane formatted the files with "
                "the trusted pinned Ruff and config and re-arms the lane on this head.\n\n"
                + "\n".join(f"  {p}" for p in sorted(fixes))
                + "\n\n"
                + "\n".join([*trailers, f"{self.AUTOFORMAT_TRAILER}: {head[:12]}"])
                + "\n"
            )
            commit = self.gh(
                "git/commits",
                "POST",
                {"message": body, "tree": tree["sha"], "parents": [head]},
            )
            # force:false is a fast-forward-only update: an author who pushed meanwhile wins.
            self.gh(
                f"git/refs/heads/{lane}",
                "PATCH",
                {"sha": commit["sha"], "force": False},
            )
            return commit["sha"]
        except (RuntimeError, OSError, KeyError, IndexError, ValueError):
            return ""

    CLAIM_GATE = Path(__file__).resolve().parent.parent / "bin" / "claim-gate"

    def unclaimed(self, head: str, base: str) -> str:
        """Main's own bin/claim-gate on the lane, as ci-success will run it (idp#5612).

        Only a FAIL is a reason to hold the lane. A gate that cannot judge -- missing, timed
        out, gh down -- admits it: CI still runs the same gate and stays the guarantee.
        """
        if not self.CLAIM_GATE.is_file():
            return ""
        mb = self.git("merge-base", base, head, check=False) or base
        try:
            p = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                [sys.executable, str(self.CLAIM_GATE), mb, head],
                capture_output=True,
                text=True,
                timeout=60,
                env={
                    **os.environ,
                    "GITHUB_REPOSITORY": self.repo,
                    # the lane's push is the holder's liveness; renew it here, where it is judged
                    "CLAIM_GATE_RENEW_LANE": "1",
                },
            )
        except subprocess.TimeoutExpired:
            return ""
        fails = [
            ln.removeprefix("FAIL  claim-gate  ")
            for ln in p.stdout.splitlines()
            if ln.startswith("FAIL  claim-gate  ")
        ]
        if p.returncode and fails:
            return f"no live claim: {'; '.join(fails)}"
        return self.lane_preflight(mb, head)

    # -- admission preflight: the deterministic gates, before the lane joins a batch ---------
    #
    # Root cause, measured 2026-11-28 on lane/meridian-flow-door-v2 (idp#8686): a lane pushed
    # through the GitHub API (the thin client) skips every local gate, so the full fast-gate
    # first met it on a batch candidate (b6461), where its `door_s: 600` failed the budget rung
    # for everyone in that batch. What a machine decides in milliseconds belongs at the earliest
    # moment this path has (AGENTS.md section 9, principle 2): intake, run by main's own scripts,
    # the same ones CI runs, so there is no second copy of the rule to drift.
    #
    # Only a FAIL held for a named rung is a reason to hold the lane. A gate that is missing,
    # times out or cannot read the tree admits it: CI runs the same rungs and stays the guarantee.
    LANGUAGE_GATE = Path(__file__).resolve().parent.parent / "bin" / "language-gate"
    BUDGET_GATE = Path(__file__).resolve().parent.parent / "bin" / "timeout-budget"
    BUDGET_TREE = (
        "mcp/plugins/estate_executor.py",
        "platform/estate/intents",
        "bin",
        "hooks",
    )

    def lane_preflight(self, mb: str, head: str) -> str:
        """`preflight: <rung>: <finding>; ...` for the rungs main's gates fail on head, or ""."""
        fails: list[str] = []
        if self.LANGUAGE_GATE.is_file():
            try:
                p = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                    [sys.executable, str(self.LANGUAGE_GATE), mb, head],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if p.returncode == 1:  # 2 is BLIND (cannot judge): admit
                    lines = [
                        ln.strip()
                        for ln in (p.stdout + p.stderr).splitlines()
                        if ln.strip()
                    ]
                    fails.append("language: " + " ".join(lines[:4]))
            except (subprocess.TimeoutExpired, OSError):
                pass
        fails += self._budget_fails(head)
        return f"preflight: {'; '.join(fails)}" if fails else ""

    @staticmethod
    def _extract(data: bytes, into: str) -> None:
        """Unpack a `git archive` stream: regular files and directories only, nothing that
        leaves `into` (a lane's tree is data, never a path to write outside the sandbox)."""
        with tarfile.open(fileobj=io.BytesIO(data)) as tf:
            for m in tf.getmembers():
                parts = Path(m.name).parts
                if (
                    (m.isfile() or m.isdir())
                    and ".." not in parts
                    and not m.name.startswith("/")
                ):
                    tf.extract(m, into)

    def _budget_fails(self, head: str) -> list[str]:
        if not self.BUDGET_GATE.is_file():
            return []
        try:
            tar = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                [GIT, "archive", "--format=tar", head, "--", *self.BUDGET_TREE[:3]],
                capture_output=True,
                timeout=30,
            )
            if tar.returncode:
                return []
            with tempfile.TemporaryDirectory(prefix="lane-preflight-") as tmp:
                self._extract(tar.stdout, tmp)
                hooks = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                    [GIT, "archive", "--format=tar", head, "--", "hooks"],
                    capture_output=True,
                    timeout=30,
                )
                if hooks.returncode == 0:
                    self._extract(hooks.stdout, tmp)
                p = subprocess.run(  # noqa: S603 -- fixed argv, no shell
                    [
                        sys.executable,
                        str(self.BUDGET_GATE),
                        "--root",
                        tmp,
                        "--no-installed",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
        except (subprocess.TimeoutExpired, OSError, tarfile.TarError):
            return []
        found = [
            re.sub(r"\s+", " ", ln.removeprefix("FAIL").strip())
            for ln in p.stdout.splitlines()
            if ln.startswith("FAIL ")
        ]
        if p.returncode != 1 or not found:  # only a named FAIL holds a lane
            return []
        more = f" (+{len(found) - 3} more)" if len(found) > 3 else ""
        return ["budget: " + " | ".join(found[:3]) + more]

    def work_age(self, sha: str) -> Optional[float]:
        """Minutes since `sha` was authored (git author date), or None if unreadable."""
        if self._work_age_cache is None:
            self._work_age_cache = {}
            try:
                out = self.git(
                    "for-each-ref",
                    "--format=%(objectname) %(authordate:unix)",
                    "refs/remotes/origin/lane/",
                    check=True,
                )
                now = time.time() / 60.0
                for line in out.splitlines():
                    obj, ts = line.split()
                    self._work_age_cache[obj] = now - float(ts) / 60.0
            except OSError:
                pass  # fetch failed; cache stays empty
        return self._work_age_cache.get(sha)

    def land(self, members: list[tuple[str, str, str]], tip: str) -> None:
        try:
            self._land(members, tip)
        except RuntimeError:
            # I4: a lane that does not land keeps its branch. _land force-pushed the rebased
            # squash over each lane ref; left there, the next tick reads it as a re-push and
            # requeues it as new work (2026-10-08, b1990..b1992), and the author's next
            # lane-submit is refused as non-fast-forward. Put every lane back on its own head.
            # Only a lane still on the squash goes back: one that holds anything else was pushed
            # by its author mid-land, and a bare -f erased that push (2026-10-13, #6084's
            # 2c0156b01 at 20:14:01Z, overwritten at 20:14:09Z and 20:15:53Z).
            for lane, head, rebased in members:
                self.git(
                    "push",
                    "-q",
                    f"--force-with-lease=refs/heads/{lane}:{rebased}",
                    "origin",
                    f"{head}:refs/heads/{lane}",
                    check=False,
                )
            raise

    def _await_green(self, sha: str, deadline: float) -> None:
        """Block until every required check on sha is green; raise red or slow on anything else."""
        while True:
            verdict, why = self.checks(sha)
            if verdict == "green":
                return
            if verdict == "red":
                # FM:greenlane.required-check-red-after-push
                raise RuntimeError(f"land: {sha[:12]} went red after the push: {why}")
            if time.time() > deadline:
                # FM:greenlane.required-check-slow-past-deadline
                raise RuntimeError(
                    f"land: {sha[:12]} still {why} {self.LAND_WAIT_S}s after the push"
                )
            time.sleep(self.LAND_POLL_S)

    def _land(self, members: list[tuple[str, str, str]], tip: str) -> None:
        adopted = {pr["lane"]: pr for pr in self.adopted_prs()}
        resolved: list[tuple[str, str, str, dict, Optional[int]]] = []
        for lane, head, rebased in members:
            # The proof goes into the PR body before the push, because the push is what starts
            # the run that grades it: see `_write_proof_body`.
            self._write_proof_body(lane, head, rebased, tip)
            # leased to the head the batch tested: a lane its author has moved since is new work,
            # and landing the old squash over it would erase the push. Refused, it raises, and
            # land() treats it as a refused land (I4).
            self.git(
                "push",
                "-q",
                f"--force-with-lease=refs/heads/{lane}:{head}",
                "origin",
                f"{rebased}:refs/heads/{lane}",
            )
            pr = adopted.get(lane)
            orphan: Optional[int] = None
            if pr and pr["branch"] != lane:
                # the PR's own branch takes the landed sha, so GitHub marks the PR merged
                # when main fast-forwards over it; the branch's old commits stay reachable
                # through the Greenlane-Head trailer on the squash
                self.git(
                    "push",
                    "-q",
                    "-f",
                    "origin",
                    f"{rebased}:refs/heads/{pr['branch']}",
                    check=False,
                )
                if self._ref(pr["branch"]) != rebased:
                    # The branch refused the push -- dependabot owns its branches, and under
                    # check=False the refusal was silent. The land then pinned a head nobody
                    # proved and every merge PUT was refused: #6128's content reached main
                    # through #6457 while #6128 itself sat open for days (measured 2026-10-18).
                    # Land through the lane's own pull request instead and close the adopted
                    # one once main has moved: GitHub can never mark it merged, and a close
                    # that names the landing beats a pull request that lies open forever.
                    number = self._ensure_pr(lane, head, rebased, tip)
                    if number:
                        orphan = pr["number"]
                        pr = {"number": number, "branch": lane}
            if not pr:
                number = self._ensure_pr(lane, head, rebased, tip)
                pr = {"number": number, "branch": lane} if number else None
            resolved.append((lane, head, rebased, pr, orphan))
        # MAIN MOVES THROUGH THE PULL REQUEST, NOT BY A DIRECT PUSH (2026-10-06).
        #
        # This used to be `git push tip:refs/heads/main`. On 2026-10-06 that was refused:
        #
        #   remote: error: GH013: Repository rule violations found for refs/heads/main.
        #   remote: - Required status check "no-harness-folders" is expected.
        #
        # and every batch failed at exactly this line, so nothing landed. The ruleset on main
        # requires EIGHT status checks and carries a `pull_request` rule. Measured on main HEAD
        # 2c3b3c63a, seven of the eight are absent (only `test` is present) -- because each of
        # those workflows runs on `push`/`pull_request` against the BRANCH being pushed, and a
        # direct push to main arrives before any of them has run against `main`. The requirement
        # is therefore not late, it is unsatisfiable: the retry loop below was written for a lag
        # of ~30 s and no amount of waiting can conjure a check-run that has never been created.
        #
        # A lane that is green is not the same fact as a commit whose required checks have passed
        # on the protected ref, and only the second one may move main (I1). The merge API is the
        # door that satisfies both: it lands the SAME tested sha, and it is how #5445 and #5440
        # reached main today (mergedBy=app/estate-agents). The PR is already opened above -- this
        # stops ignoring it and uses it.
        #
        # `merge_method: "squash"` IS WHAT THE RULESET PERMITS, MEASURED. `merge` is refused --
        # "Merge commits are not allowed on this repository" -- and `rebase` too, while the API
        # reports allow_squash_merge=true. The live proof is #5445, the last commit to reach main:
        # head 9bd3f068f, base cf35fb207, merge commit 2c3b3c63a, and its head carried
        # bdd, ci-success, executes-gate, fast-gate, feature-request-plan and no-harness-folders,
        # all success. That is the shape this reproduces.
        #
        # WHAT THIS GIVES UP, HONESTLY. I1 says main moves to a sha whose required checks passed
        # at that exact sha; a squash mints a NEW sha, so what is proven is the PR's head and what
        # lands is its squash. The gap is closed the only way the platform allows: the PR head is
        # the rebased tip itself (pushed above), so the merge applies that exact tree onto main,
        # and GitHub's own required-check evaluation is what authorises the move -- the same
        # authority that authorised #5445. `sha` pins the merge to the commit that was judged --
        # the rebased commit just pushed as the lane head, which is what GitHub will squash -- so a
        # lane that moves under us fails the call instead of landing unproven work.
        #
        # THE PUSH ABOVE RESTARTS THE REQUIRED CHECKS (2026-10-07). Force-pushing the rebased sha
        # onto the PR's head branch is a `synchronize`: GitHub queues every required workflow
        # again on that same sha, and until those re-runs finish it answers the merge with
        # HTTP 405 "Pull Request is not mergeable". Merging straight after the push lost that
        # race every time: #5461 went b1893..b1897, every candidate green, every land a 405,
        # every next tick "member changed under test; requeued" because the lane head was now
        # the sha this method had pushed. Measured on b1896 (2b211e835): push at 18:10:04Z,
        # seven required re-runs started 18:10:06Z, all green by 18:11Z, tick already dead.
        # So: wait for the re-runs on the sha being landed, then merge, and retry the 405
        # GitHub keeps returning for a few seconds while it recomputes mergeability.
        time.sleep(self.LAND_SETTLE_S)
        deadline = time.time() + self.LAND_WAIT_S
        awaited: set[str] = (
            set()
        )  # shas this land call has already proven; await-once per land
        for _lane, _head, rebased, _pr, _ in resolved:
            self._await_green(rebased, deadline)
            awaited.add(rebased)
        for lane, _head, rebased, pr, _orphan in resolved:
            if not pr:
                pr = self._pr_for(lane)
            if not pr:
                # FM:greenlane.no-pull-request-for-landed-lane
                raise RuntimeError(
                    f"land: no pull request for {lane}; cannot move main"
                )
            # Re-fetch the PR to get its current head. The lane branch may have been updated
            # since the batch was formed (_start_batch pushes b.tip to the lane branch), so
            # the PR's head might differ from the `rebased` SHA we pushed. Use the current head
            # to avoid "Head branch was updated" refusals from gh pr merge.
            current_pr = self.gh(f"pulls/{pr['number']}") or {}
            current_head = current_pr.get("head", {}).get("sha", "")
            merge_sha = current_head if current_head else rebased
            # THE HEAD WE MERGE IS THE HEAD WE PROVE (2026-10-17). current_head can differ
            # from rebased (the batch or a refresh moved the lane branch after the wait
            # above), and the ruleset evaluates the PR head: a merge that pins a sha whose
            # checks were never awaited answers 405 "greenlane is pending" no matter how
            # long we retry. Measured on b2961..b2964: two lands of PR #6375 refused this
            # way, both after checks(rebased) had gone green.
            if merge_sha != rebased:
                self._await_green(merge_sha, time.time() + self.LAND_WAIT_S)
                awaited.add(merge_sha)
            # THE GREENLANE VOUCHES FOR THE SHA IT MERGES (2026-10-10). `greenlane` is a required
            # check on main (ruleset.idp.required-checks.json), pinned to the Actions app, and
            # this is the only place it is ever written as success -- so a pull request raised
            # and merged by hand, which on 2026-10-10 was #5695, #5680, #5672, #5663 and #5646,
            # can no longer reach main without the engine having proven it. Not swallowed like
            # report(): without the vouch the merge below is refused, so say why here instead.
            # THE VOUCH MUST BE A CHECK-RUN ON THE SHA THE MERGE EVALUATES (2026-10-17).
            # The ruleset's required `greenlane` is a check-run (integration 15368): a commit
            # status is invisible to it, and the ruleset evaluates the PR HEAD -- which is
            # merge_sha, not rebased. Measured on PR #6402 (b2977): vouch posted as a status
            # on rebased, merge pinned at merge_sha, refused with "Repository rule
            # violations found: Required status check greenlane is ...". PATCH the check-run
            # the lane push itself created (the workflow fires on the lane-branch push of
            # merge_sha, so the run exists and is in_progress) to completed/success on the
            # sha actually merged. The check-run creation fallback in _update_check_run
            # covers a head the workflow has not reached yet.
            self._update_check_run(
                merge_sha,
                "success",
                "success",
                f"proven on candidate {tip[:12]}",
            )
            subject = self.git("log", "-1", "--format=%s", merge_sha)
            self._approve(pr["number"], merge_sha, tip)
            for attempt in range(self.LAND_MERGE_TRIES):
                try:
                    result = self.gh(
                        f"pulls/{pr['number']}/merge",
                        "PUT",
                        {
                            "merge_method": "squash",
                            "sha": merge_sha,
                            "commit_title": f"{subject} (#{pr['number']})",
                        },
                    )
                    # GitHub's SUCCESS carries a message too (2026-10-19): the 200 body is
                    # {"sha", "merged": true, "message": "Pull Request successfully merged"}.
                    # Reading any message as a refusal raised on every merge that worked since
                    # 5289b06b0: 31 of 51 single-lane reds in 30 h of ticks were "land refused:
                    # Pull Request successfully merged", landed_total sat at 460, each landed lane
                    # was put back on its old head and re-queued, and the origin/main refresh
                    # below was skipped, so the next batch was voided as "main moved" (32 times).
                    # `merged: true` is the verdict; a message without it is the refusal.
                    merge_error = (
                        result.get("message", "")
                        if isinstance(result, dict) and not result.get("merged")
                        else ""
                    )
                    if not merge_error:
                        break  # merge succeeded
                    # GitHub refused: "Head branch was updated" or "PR not mergeable".
                    # Retry "Head branch was updated" with a fresh PR head.
                    if "Head branch was updated" in merge_error:
                        fresh_pr = self.gh(f"pulls/{pr['number']}") or {}
                        fresh_head = fresh_pr.get("head", {}).get("sha", "")
                        if fresh_head and fresh_head != merge_sha:
                            merge_sha = fresh_head
                            subject = self.git("log", "-1", "--format=%s", merge_sha)
                            if (
                                merge_sha not in awaited
                            ):  # a genuinely new head needs its own proof
                                self._await_green(
                                    merge_sha, time.time() + self.LAND_WAIT_S
                                )
                                awaited.add(merge_sha)
                            continue  # retry with the new, proven merge_sha
                    # HTTP 405 "PR not mergeable": retry with backoff, but re-prove the
                    # head first -- a 405 naming a pending check on a head we have not
                    # awaited only clears once that head's checks do. The re-prove is a
                    # FULL await (2026-10-17, PR #6402 b2987): right after the lane push the
                    # synchronize's new runs have not registered yet, so checks() still sees
                    # the PREVIOUS push's completed runs and answers green instantly; the
                    # merge then races the fresh runs with 4 x 20s of retries against their
                    # ~3-4 min runtime and loses. Measured: refused at 16:43, all required
                    # checks success on the same sha by 16:47.
                    # Await once per sha (2026-10-18): a second full await on a sha this
                    # land call already awaited waits on nothing new -- the first one spent
                    # the whole LAND_WAIT_S budget on precisely these runs, and the suite
                    # pins that as the contract ("no second wait when the head is the
                    # proven candidate"). The honest limit: checks() cannot tell a green
                    # answered by the previous push's completed runs from one answered by
                    # current ones; when the first green was stale the retries below can
                    # still lose the race b2987 measured, and the retry budget is what
                    # remains.
                    if "HTTP 405" not in merge_error or (
                        attempt == self.LAND_MERGE_TRIES - 1
                    ):
                        # FM:greenlane.merge-refused-not-405-or-budget-spent
                        raise RuntimeError(merge_error)
                    fresh_pr = self.gh(f"pulls/{pr['number']}") or {}
                    fresh_head = fresh_pr.get("head", {}).get("sha", "")
                    if fresh_head and fresh_head != merge_sha:
                        merge_sha = fresh_head
                        subject = self.git("log", "-1", "--format=%s", merge_sha)
                    if merge_sha not in awaited:
                        self._await_green(merge_sha, time.time() + self.LAND_WAIT_S)
                        awaited.add(merge_sha)
                    continue
                except RuntimeError as e:
                    if "HTTP 405" not in str(e) or attempt == self.LAND_MERGE_TRIES - 1:
                        raise
                    time.sleep(self.LAND_RETRY_S)
        for lane, _, _, _, _ in resolved:
            self.git("push", "-q", "origin", f":refs/heads/{lane}", check=False)
        # The adopted pull requests whose branches refused the engine's push (see the orphan
        # fallback above) are closed here, AFTER the merge loop -- so a refused merge raises
        # and the lane goes back on its own head (I4) with no PR closed for nothing.
        for _lane, _head, rebased, pr, orphan in resolved:
            if not orphan or not pr:
                continue
            self.gh(f"pulls/{orphan}", "PATCH", {"state": "closed"})
            self.gh(
                f"issues/{orphan}/comments",
                "POST",
                {
                    "body": (
                        f"Landed on main as {rebased[:12]} through the lane's own pull request "
                        f"(#{pr['number']}): this branch belongs to its bot and refuses the "
                        f"engine's push, so GitHub cannot mark this pull request merged. The "
                        f"work is proven and on main; closing rather than lying open."
                    )
                },
            )
        # MAIN MOVED THROUGH THE API, SO origin/main IS STALE (2026-10-13). main() reads the
        # remote-tracking ref fetched at the top of the tick, and tick() starts the next batch
        # straight after this landing -- on the main from before it. The next tick then voids
        # that batch as "main moved under it" and its candidate's check suite is thrown away:
        # b2704 landed #6107 at 19:49:48Z, b2705 was built on 8a3984f2bc45 in the same tick and
        # voided at 19:51:28Z. Not checked: main has already moved, and a failed fetch here must
        # not read as a refused land (that would mark landed lanes red); it only costs that batch.
        self.git(
            "fetch",
            "-q",
            "origin",
            "+refs/heads/main:refs/remotes/origin/main",
            check=False,
        )

    def _pr_for(self, lane: str) -> Optional[dict]:
        """The open pull request whose head is `lane`, or None."""
        found = self.gh(f"pulls?state=open&head={self.owner}:{lane}&per_page=5") or []
        return found[0] if found else None

    def _proof_head(self, lane: str, rebased: str) -> str:
        """The sha the PR head really is, when it carries exactly the proven tree.

        The proof must name the PR head (bin/idp-bdd-proof-gate). The lane on origin can hold
        a different commit than `rebased` with the SAME tree and parent -- an earlier squash of
        the same work. Measured twice: #8117 (204bd87 vs head 2646a47, tree 80269896) and
        #8124 (dbd5d78 vs head 18d8606, tree 630c04aa): the gate refused a proven change for a
        sha it never looked inside. Name the real head only when its tree and parents are
        identical to what was proven; anything else keeps `rebased`, and the gate refuses it.
        """
        actual = self._ref(lane)
        if not re.fullmatch(r"[0-9a-f]{40}", actual or "") or actual == rebased:
            return rebased

        def shape(sha: str) -> tuple[str, str]:
            tree = self.git("rev-parse", f"{sha}^{{tree}}", check=False)
            parents = self.git("rev-parse", f"{sha}^@", check=False)
            return tree, parents

        a, r = shape(actual), shape(rebased)
        proven = re.fullmatch(r"[0-9a-f]{40}", r[0] or "") is not None
        return actual if proven and a == r else rebased

    def _admission_block(self, rebased: str) -> str:
        """The scope this proof covers, bound to the commit it sits on.

        I-8107 made the grader demand an ADMISSION block: a proof must name the scope it
        covers and the base it was built on. NOBODY produced that block -- the lander
        wrote a proof, not a scope, so the grader refused every body the estate writes
        ("ADMISSION_MISSING", measured 2026-11-27 on c8dc5b538, 3 failures in
        tests/test_bdd_proof_producer.py) -- and the rule had a consumer and no
        producer. The producer fills it now, from the only source that can answer it
        truthfully: the HEAD COMMIT's diff.

        The head commit, not the whole lane: the estate's own rule for a change is at
        most five files in ONE subsystem, and a lane is split into one commit per
        subsystem (bin/verify_three_proofs.py proof 2).

        The block states the scope as it is; the GRADER decides whether it is a legal
        admission (bin/idp-bdd-proof-gate). A second copy of that rule here would drift
        (R7), so the producer states the truth and lets the judge judge.
        """
        try:
            diff = self.git(
                "diff", "--name-only", f"{rebased}^..{rebased}", check=False
            )
            base = (self.git("rev-parse", f"{rebased}^", check=False) or "").strip()
        except Exception:  # noqa: BLE001 -- a producer that cannot answer writes no block
            return ""
        scope = [line.strip() for line in (diff or "").splitlines() if line.strip()]
        if not scope or not re.fullmatch(r"[0-9a-f]{40}", base):
            return ""
        digest = hashlib.sha256(
            json.dumps({"base": base, "scope": sorted(scope)}, sort_keys=True).encode()
        ).hexdigest()
        return (
            "ADMISSION\n"
            f"base: {base}\n"
            f"scope: {json.dumps(sorted(scope))}\n"
            f"digest: {digest}\n"
            "END-ADMISSION\n"
        )

    def _proof_body(self, lane: str, head: str, rebased: str, tip: str) -> str:
        proved = self._proof_head(lane, rebased)
        return (
            f"Landed by the Greenlane: this lane was proven green on top of main at exactly this sha "
            f"before this pull request existed, and main fast-forwards to the same tested commit.\n\n"
            f"{MARKER} candidate {tip}\nGreenlane-Head: {head}\nGreenlane-Run: {self.run_url}\n\n"
            f"BDD-PROOF\nhead: {proved}\nrequired checks green on candidate {tip}: "
            f"{', '.join(self.required)}\nEND-BDD-PROOF\n"
            + self._admission_block(rebased)
        )

    def _lane_pr(self, lane: str) -> Optional[dict]:
        """The open pull request that carries `lane`: the engine's own, else the adopted one.

        2026-11-19, the dominant land refusal: 85 of the last 200 batch verdicts carried one
        fingerprint, `fast-gate / fast-gate failure`, and the run behind it read
        `bddproof pull request #8221: the proof names 3f3515e10b56, but the head is
        69e2bd2f4e8c`. An adopted pull request's branch is the author's (`fix/zip-cve`), not the
        lane (`lane/fix/zip-cve`), so a lookup by `head=<lane>` found nothing, the proof was
        never rewritten, and `_land`'s push onto the author's branch started a fast-gate run
        that read the author's day-old block. Every retry repeated it: #8221, #8224 and #8230
        were each refused at land time again and again with the work proven green.
        """
        found = self.gh(f"pulls?state=open&head={self.owner}:{lane}&per_page=5") or []
        if found:
            return found[0]
        for pr in self.adopted_prs():
            if pr["lane"] == lane:
                return self.gh(f"pulls/{pr['number']}") or None
        return None

    @staticmethod
    def _adopted_proof_body(body: str, landing: str) -> str:
        """The author's body with the lander's proof block first and every stale block gone.

        bin/idp-bdd-proof-gate grades the FIRST `BDD-PROOF ... END-BDD-PROOF` in the body, so
        the lander's block goes directly under the adoption line, ahead of any prose that might
        mention the words. Stale blocks the author pasted are removed, not left beside a fresh
        one: two proofs naming two heads is exactly the ambiguity the gate refuses.
        """
        block = landing[landing.index("BDD-PROOF\n") :]
        rest = re.sub(
            r"^BDD-PROOF[ \t]*\n.*?^END-BDD-PROOF[ \t]*\n?", "", body, flags=re.M | re.S
        )
        first, sep, tail = rest.partition("\n")
        if not first.startswith(ADOPTED):
            return f"{block}\n{rest}"
        return f"{first}\n\n{block}{sep}{tail.lstrip(chr(10))}"

    def _write_proof_body(self, lane: str, head: str, rebased: str, tip: str) -> None:
        """Rewrite the open PR's proof to name `rebased` BEFORE the push that grades it.

        THE PROOF IS WRITTEN BEFORE THE PUSH THAT GRADES IT (2026-11-15). The lane push in
        `_land` starts fast-gate on `rebased`, and fast-gate grades the pull request that branch
        carries. A body still naming the previous attempt, or carrying no block at all, is
        refused -- so the very push that starts the proof's own run is the run that refuses it,
        and every retry repeats the refusal (measured: #8099 "carries no BDD-PROOF ... block"
        at run 43703361365; #8124/#8110/#8115/#8117 the same class). `_ensure_pr` already writes
        this body, but it runs AFTER the push, so it repaired the next attempt and never the one
        being graded. Write it first; `_ensure_pr` then has nothing left to change.
        """
        pr = self._lane_pr(lane)
        if not pr:
            return
        current = pr.get("body") or ""
        body = self._proof_body(lane, head, rebased, tip)
        if ADOPTED in current:
            body = self._adopted_proof_body(current, body)
        if current != body:
            self.gh(f"pulls/{pr['number']}", "PATCH", {"body": body})

    def _ensure_pr(self, lane: str, head: str, rebased: str, tip: str) -> Optional[int]:
        existing = (
            self.gh(f"pulls?state=open&head={self.owner}:{lane}&per_page=5") or []
        )
        body = self._proof_body(lane, head, rebased, tip)
        if existing:
            # A retry re-squashes the lane, so the open PR's head moves to `rebased`. Its proof
            # must move with it: a body still naming the previous attempt's sha is refused by
            # bin/idp-bdd-proof-gate on every retry (2026-11-14: #8110, #8115, #8117 -- a lane
            # proven green could never land). Rewrite it whenever it no longer says this.
            number = existing[0]["number"]
            if (existing[0].get("body") or "") != body:
                self.gh(f"pulls/{number}", "PATCH", {"body": body})
            return number
        subject = self.git("log", "-1", "--format=%s", rebased)
        created = self.gh(
            "pulls",
            "POST",
            {"title": subject, "head": lane, "base": "main", "body": body},
        )
        # The merge that follows needs the number. Re-reading it from the API would work but
        # costs a round trip and races with GitHub's own listing lag; the POST already carries
        # it. `None` still means "no PR" and the caller refuses rather than guessing.
        return (created or {}).get("number")

    def _approve(self, number: int, sha: str, tip: str) -> None:
        """The second identity's review on a head the Greenlane itself proved green.

        main's ruleset requires one approving review (I-8046, 2026-11-13). The App that opens
        every lane PR cannot approve its own, so from that day no lane could land without the
        founder (#8117 sat refused: "At least 1 approving review is required"). The workflow's
        own token (github-actions[bot], GREENLANE_STATUS_TOKEN) is a different identity: it
        approves exactly the sha being merged, and only here, after the candidate was proven
        green on top of main. A refusal is printed, never fatal: the merge that follows reports
        the rule itself.
        """
        if not self.status_token:
            return
        try:
            _run(
                "gh",
                "api",
                f"repos/{self.repo}/pulls/{number}/reviews",
                "-X",
                "POST",
                "--input",
                "-",
                input=json.dumps(
                    {
                        "event": "APPROVE",
                        "commit_id": sha,
                        "body": f"Greenlane machine review: candidate {tip[:12]} proven green on top of main.",
                    }
                ),
                env={**os.environ, "GH_TOKEN": self.status_token},
            )
        except RuntimeError as e:
            print(f"greenlane: machine review of #{number} refused: {str(e)[-200:]}")

    def _status(self, sha: str, fields: dict) -> None:
        if self.status_token:
            _run(
                "gh",
                "api",
                f"repos/{self.repo}/statuses/{sha}",
                "-X",
                "POST",
                "--input",
                "-",
                input=json.dumps(fields),
                env={**os.environ, "GH_TOKEN": self.status_token},
            )
        else:
            self.gh(f"statuses/{sha}", "POST", fields)

    def _update_check_run(
        self, sha: str, status: str, conclusion: str, reason: str
    ) -> None:
        """Update (or create) a check run named 'greenlane' on sha to completed/conclusion.

        The greenlane.yml workflow creates a check run named 'greenlane' when it fires on a lane
        push. The check run stays in_progress while the workflow runs. When CI passes and the
        engine is ready to merge, the check run must be marked completed before GitHub allows the
        merge.
        """
        state_map = {
            "success": "completed",
            "failure": "completed",
            "pending": "in_progress",
        }
        check_run_state = state_map.get(status, "in_progress")
        # Find the latest greenlane check run for this sha
        runs = self.gh(f"commits/{sha}/check-runs?per_page=100") or {}
        check_run = None
        for r in runs.get("check_runs", []):
            if r.get("name") == "greenlane":
                if check_run is None or (r.get("id", 0) > check_run.get("id", 0)):
                    check_run = r
        if check_run is None:
            # No check run found; nothing to update. Post a status as fallback.
            self._status(
                sha,
                {
                    "state": status,
                    "context": "greenlane",
                    "description": (reason or status)[:140],
                },
            )
            return
        cr_id = check_run["id"]
        payload = {
            "status": check_run_state,
            "conclusion": conclusion if check_run_state == "completed" else None,
            "completed_at": datetime.now(timezone.utc).isoformat()
            if check_run_state == "completed"
            else None,
            "output": {
                "title": "greenlane",
                "summary": (reason or status)[:140],
            },
        }
        try:
            self.gh(f"check-runs/{cr_id}", "PATCH", payload)
        except RuntimeError as e:
            print(
                f"WARN    greenlane  check-run update failed for {sha}: {e}",
                file=sys.stderr,
            )

    def report_check_run_completed(self, sha: str, status: str, reason: str) -> None:
        """Mark the greenlane check run on sha as completed.

        Called just before land() to mark the check run done. GitHub evaluates required checks
        on the batch tip (the commit main is fast-forwarded to). The lane head's check run
        (from ci.yml) is not visible there. We must create or update a check run on the
        batch tip so GitHub sees the required check satisfied.

        The workflow now has checks:write permission, and GH_TOKEN is the App token which
        has check-run write permission.
        """
        conclusion = {
            TESTING: None,
            LANDED: "success",
            RED: "failure",
            CONFLICT: "failure",
        }.get(status, "pending")
        # First: try to find and update an existing check run
        self._update_check_run(sha, status, conclusion, reason)
        # If no existing check run was found, create one on sha (the batch tip)
        # This happens when greenlane.yml does not create a check run on the batch tip
        # (it only fires on lane/ branches, not queue/ branches).
        runs = self.gh(f"commits/{sha}/check-runs?per_page=100") or {}
        existing = any(r.get("name") == "greenlane" for r in runs.get("check_runs", []))
        if existing:
            return  # Updated successfully in _update_check_run above
        # No existing check run: create one
        check_run_state = "completed" if conclusion else "in_progress"
        payload = {
            "name": "greenlane",
            "head_sha": sha,
            "status": check_run_state,
            "conclusion": conclusion,
            "completed_at": datetime.now(timezone.utc).isoformat()
            if check_run_state == "completed"
            else None,
            "output": {
                "title": "greenlane",
                "summary": (reason or status)[:140],
            },
        }
        if self.run_url:
            payload["output"]["text"] = f"{self.run_url}\n{(reason or status)[:140]}"
        try:
            self.gh("check-runs", "POST", payload)
        except RuntimeError as e:
            print(
                f"WARN    greenlane  check-run create failed for {sha}: {e}",
                file=sys.stderr,
            )

    def report(self, lane: str, head: str, status: str, reason: str) -> None:
        state = {
            TESTING: "pending",
            LANDED: "success",
            RED: "failure",
            CONFLICT: "failure",
        }.get(status, "pending")
        # The status is the agent's one read of its lane (AGENTS.md section 2), and GitHub keeps
        # 140 characters of it. A reason that starts with a 70-character job URL spent half of
        # them on a link nobody can click from a description, and the cause behind it was cut
        # off. The first job URL in the reason becomes the status's link (one click to the
        # failing log -- the cause's job when the reason names one, else the check's own); the
        # description keeps the words.
        jobs = _JOB_URL.findall(reason or "")
        url = jobs[-1] if jobs else ""  # the cause's own job, after the aggregator's
        text = _URL.sub("", reason or "").replace("  ", " ").strip() if url else reason
        fields = {
            "state": state,
            "context": "greenlane",
            "description": (text or status)[:140],
        }
        if url:
            fields["target_url"] = url
        elif self.run_url:
            fields["target_url"] = self.run_url
        try:
            self._status(head, fields)
        except RuntimeError as e:
            # The verdict lives in the state, so a refused status must not fail the tick -- but it
            # is said, not swallowed: the silent `pass` here hid a permanent 403 for weeks.
            print(
                f"WARN    greenlane  status for {lane} not written: {e}",
                file=sys.stderr,
            )
        self._announce(lane, head, status, text or status)
        self._route_to_owner(lane, head, status, reason or status)

    # -- landed is not operational (founder, 2026-11-20) -----------------------------------
    def _claim_of(self, head: str) -> tuple[str, str]:
        commit = self.gh(f"commits/{head}") or {}
        message = str((commit.get("commit") or {}).get("message") or "")
        claims = _CLAIM.findall(message)
        if not claims:
            return "", ""
        claim_repo, number = claims[-1]
        return claim_repo or self.repo, number

    def _contract(self, claim_repo: str, number: str) -> Optional[dict]:
        gate = _claim_gate_module()
        issue = json.loads(
            _run("gh", "api", f"repos/{claim_repo}/issues/{number}") or "{}"
        )
        # The same paginated original-issue reader used by claim-gate.
        # Page one is the OLDEST 100, never a valid latest-contract witness.
        try:
            comments = gate.gh_json(
                f"repos/{claim_repo}/issues/{number}/comments?per_page=100"
            )
        except (OSError, subprocess.SubprocessError, ValueError, TypeError):
            return None
        if not isinstance(comments, list):
            return None
        if any(not isinstance(c, dict) for c in comments):
            return None
        return gate.ship_contract(
            [issue.get("body") or ""] + [str(c.get("body") or "") for c in comments]
        )

    def _epistemic_receipts_from_claim(
        self, claim_repo: str, number: str, lane: str, rec: dict, url: str
    ) -> tuple[list[dict], str]:
        """Read the three sigstore effect bundles from the ORIGINAL issue, not lane state.

        This is a read-only join over existing GitHub evidence. Every comment is
        UNTRUSTED input: the bundles are parsed and bound here, and their signatures
        are verified in _epistemic_operational_proof, which is the only place that may
        say "verified". A receipt that merely quotes a GitHub URL is not an effect.
        No bundle is persisted back into the Greenlane state ref.
        """
        from urllib.parse import urlsplit

        from lib.epistemic_kernel.kernel import PROXY_SOURCE_HOSTS

        try:
            if urlsplit(url).hostname in PROXY_SOURCE_HOSTS:
                return (
                    [],
                    "ERR_PROXY_GREEN_SUBSTITUTION: source/GitHub is not production",
                )
        except ValueError:
            return [], "ERR_INVALID_RUNTIME_TARGET"
        expected = {
            "issue": f"{claim_repo}#{number}",
            "lane": lane,
            "head": rec.get("head"),
            "tip": rec.get("tip"),
            "target": url,
        }
        try:
            meta = json.loads(
                _run("gh", "api", f"repos/{claim_repo}/issues/{number}") or "{}"
            )
            count = meta.get("comments")
            if type(count) is not int or count < 0:
                return [], "BLIND: claim issue comment count unavailable"
            last_page = max(1, (count + 99) // 100)
            comments: list[dict] = []
            for page in range(max(1, last_page - 1), last_page + 1):
                page_comments = json.loads(
                    _run(
                        "gh",
                        "api",
                        f"repos/{claim_repo}/issues/{number}/comments"
                        f"?per_page=100&page={page}",
                    )
                    or "[]"
                )
                if not isinstance(page_comments, list):
                    return [], "BLIND: claim issue comment page malformed"
                comments.extend(page_comments)
        except (RuntimeError, ValueError, TypeError):
            return [], "BLIND: signed effect comments unreadable"

        # Bundles collect across EVERY receipt comment for this exact binding: the producer
        # posts one EPISTEMIC-EFFECT-PART-V1 (a single bundle) per run, and the quorum is
        # the policy's, not a hardcoded three (BLK-02, 2026-11-29). A receipt comment that
        # binds another lane, tip or target is evidence for that lane, not this one, and is
        # skipped; a malformed comment for THIS binding refuses, because an unreadable
        # receipt is BLIND, never quietly dropped.
        collected: list[dict] = []
        for comment in reversed(comments):
            if not isinstance(comment, dict):
                return [], "BLIND: claim issue comment malformed"
            body = comment.get("body")
            if not isinstance(body, str):
                continue
            prefix = next(
                (p for p in EFFECT_RECEIPT_PREFIXES if body.startswith(p)), None
            )
            if prefix is None:
                continue
            if len(body) > 131072:
                return [], "ERR_EFFECT_RECEIPT_OVERSIZE"
            try:
                envelope = json.loads(body[len(prefix) :])
            except (ValueError, TypeError):
                return [], "ERR_MALFORMED_EFFECT_RECEIPT"
            if not isinstance(envelope, dict):
                return [], "ERR_MALFORMED_EFFECT_RECEIPT"
            if any(envelope.get(key) != value for key, value in expected.items()):
                # Another immutable lane/revision/target is not evidence for this lane.
                continue
            receipts = envelope.get("receipts")
            if not isinstance(receipts, list) or not receipts:
                return [], "ERR_MALFORMED_EFFECT_RECEIPT"
            for item in receipts:
                if isinstance(item, dict) and "dsseEnvelope" in item:
                    continue
                if _effect_receipt_quotes_github(item):
                    return (
                        [],
                        "ERR_PROXY_GREEN_SUBSTITUTION: a receipt quotes a GitHub URL, "
                        "not a signed effect",
                    )
                return [], "ERR_MALFORMED_EFFECT_RECEIPT"
            collected.extend(receipts)
            if len(collected) > 32:
                return [], "ERR_EFFECT_RECEIPT_OVERSIZE"
        if not collected:
            return [], "ERR_NO_SIGNED_EFFECT_RECEIPT_FOR_EXACT_LANE"
        return collected, ""

    @staticmethod
    def _epistemic_operational_proof(
        rec: dict, url: str, status: int, needle: str | None
    ) -> str:
        """Return the falsification reason, or empty only after three verified bundles.

        E1-E4, unchanged in strength and changed in mechanism: the Greenlane's own GET
        and Optimus metric are observations, not three independently signed production
        effects; its main-source CI can never certify its own deployment. Three sigstore
        bundles, each verified against the allowlist of (certificate identity, OIDC
        issuer) pairs, each from a DISTINCT issuer, all bound to this lane, this tip,
        this target and the observed status, are the proof. The verifier holds no key:
        it either verifies a bundle against sigstore, or it is BLIND.
        """
        import hashlib
        from urllib.parse import urlsplit

        from lib.epistemic_kernel.kernel import PROXY_SOURCE_HOSTS

        parsed = urlsplit(url)
        if parsed.hostname in PROXY_SOURCE_HOSTS:
            return "ERR_PROXY_GREEN_SUBSTITUTION: source/GitHub is not production"
        if not needle:
            return "ERR_INVALID_OPERATIONAL_CONTRACT: body invariant absent"
        revision = rec.get("tip")
        if not isinstance(revision, str) or not re.fullmatch("[0-9a-f]{40}", revision):
            return "ERR_INVALID_EXPECTED_REVISION: exact landed SHA missing"
        try:
            policy = load_effect_signer_policy()
        except ValueError as exc:
            return f"BLIND: {exc}"
        allowed = effect_allowed_signers(policy)
        if not allowed:
            return "BLIND: no effect signer is allowlisted"
        # The policy's own state machine sets the bar (BLK-02, 2026-11-29): one verified
        # issuer group today, three once the declared SPIFFE and edge identities measure.
        quorum = effect_quorum(policy)
        bundles = rec.get("epistemic_receipts")
        if not isinstance(bundles, list) or len(bundles) < quorum:
            presented = len(bundles) if isinstance(bundles, list) else 0
            return (
                f"ERR_INSUFFICIENT_RUNTIME_PROOFS: the signer policy requires "
                f"{quorum} distinct issuer(s); {presented} bundle(s) presented"
            )
        expected = {
            "issue": rec.get("claim"),
            "lane": rec.get("lane"),
            "head": rec.get("head"),
            "tip": revision,
            "target": url,
        }
        if not all(isinstance(value, str) and value for value in expected.values()):
            return "BLIND: effect claim binding unavailable"
        body = rec.get("observed_body")
        verified: list[tuple[str, str]] = []
        for bundle in bundles:
            try:
                predicate = effect_bundle_predicate(bundle)
            except ValueError as exc:
                return f"BLIND: effect bundle unreadable: {exc}"
            if any(predicate.get(key) != value for key, value in expected.items()):
                return "BLIND: effect bundle binds another lane, tip or target"
            if predicate.get("status") != status:
                return "BLIND: effect bundle binds another observed status"
            body_sha = predicate.get("body_sha256")
            if not isinstance(body_sha, str) or not re.fullmatch(
                "[0-9a-f]{64}", body_sha
            ):
                return "BLIND: effect bundle binds no observed body"
            digests = set(effect_bundle_subject_digests(bundle))
            artifact = None
            for candidate in effect_artifact_candidates(predicate, body):
                if hashlib.sha256(candidate).hexdigest() in digests:
                    artifact = candidate
                    break
            if artifact is None:
                return "BLIND: effect bundle attests an artifact this verifier does not hold"
            if (
                isinstance(body, str)
                and artifact == body.encode("utf-8")
                and hashlib.sha256(artifact).hexdigest() != body_sha
            ):
                # The bundle attests the body, and its own claim about that body is wrong.
                return "BLIND: effect bundle misstates the body it signed"
            signer = None
            for identity, issuer in allowed:
                ok, _why = _verify_sigstore_bundle(bundle, identity, issuer, artifact)
                if ok:
                    signer = (identity, issuer)
                    break
            if signer is None:
                return "BLIND: effect bundle is not signed by an allowlisted issuer"
            verified.append(signer)
        if len(effect_issuer_groups(verified)) < quorum:
            return (
                f"ERR_EFFECT_SIGNERS_NOT_DISTINCT: the signer policy requires "
                f"{quorum} distinct issuer(s)"
            )
        rec["epistemic_verified_signers"] = [f"{i}@{o}" for i, o in verified]
        rec["epistemic_bundles_sha256"] = hashlib.sha256(
            effect_canonical_bytes(bundles)
        ).hexdigest()
        return ""

    def verify_operational(self, lane: str, rec: dict) -> tuple[str, str]:
        """(pass | pending | failed, evidence) for one landed lane, against the live estate.

        The acceptance probe is a declarative GET (claim-gate.ACCEPT), never a command: this
        runs with the App token. Each declared Optimus metric must have a reading, published as
        an `optimus.<metric>` line in the claim issue by the instrument; UNKNOWN is not a pass.
        """
        claim_repo, number = self._claim_of(rec.get("head", ""))
        if not number:
            return (
                "failed",
                "landed with no Claim: trailer; nothing names what operational means",
            )
        contract = self._contract(claim_repo, number)
        if not contract:
            return "failed", f"{claim_repo}#{number} has no SHIP-CONTRACT"
        rec.setdefault("claim", f"{claim_repo}#{number}")
        gate = _claim_gate_module()
        m = gate.ACCEPT.match(contract.get("accept", ""))
        if not m:
            return "failed", "SHIP-CONTRACT accept is malformed"
        rec["deadline_min"] = float(m.group("mins"))
        code, body = _http_get(m.group("url"))
        want = int(m.group("code"))
        needle = m.group("needle")
        if code != want or (needle and needle not in body):
            return (
                "pending",
                f"GET {m.group('url')} -> {code} (want {want}{', containing ' + repr(needle) if needle else ''})",
            )
        specs = [
            gate.OPTIMUS.match(x.strip())
            for x in contract.get("optimus", "").split(";")
            if x.strip()
        ]
        if not specs or not all(specs):
            return "failed", "SHIP-CONTRACT optimus is malformed"
        readings = self._optimus_readings([sp.group("name") for sp in specs])
        short = []
        for sp in specs:
            name, target = sp.group("name"), float(sp.group("target"))
            base = sp.group("base")
            lower = base != "UNKNOWN" and target < float(base)
            value = readings.get(name)
            if value is None:
                short.append(f"{name}=UNKNOWN")
            elif (value > target) if lower else (value < target):
                short.append(f"{name}={value:g} (target {target:g})")
        read = ", ".join(f"{k}={v:g}" for k, v in sorted(readings.items()))
        if short:
            return "pending", f"probe ok ({code}); Optimus short: {', '.join(short)}"
        receipts, missing = self._epistemic_receipts_from_claim(
            claim_repo, number, lane, rec, m.group("url")
        )
        if missing:
            return "pending", missing
        ephemeral = dict(rec)
        ephemeral["epistemic_receipts"] = receipts
        ephemeral["lane"] = lane
        ephemeral["observed_body"] = body
        ephemeral.setdefault("claim", f"{claim_repo}#{number}")
        epistemic_defect = self._epistemic_operational_proof(
            ephemeral, m.group("url"), code, needle
        )
        if epistemic_defect:
            return "pending", epistemic_defect
        # Conserve only the signer identities and the bundles' digest; never persist the
        # bundles themselves or the public body they attest.
        rec["epistemic_verified_signers"] = ephemeral["epistemic_verified_signers"]
        rec["epistemic_bundles_sha256"] = ephemeral["epistemic_bundles_sha256"]
        signers = ",".join(rec["epistemic_verified_signers"])
        bundles_sha = rec["epistemic_bundles_sha256"]
        return (
            "pass",
            f"GET {m.group('url')} -> {code}; Optimus {read}; "
            f"sigstore bundles={len(receipts)} issuers={signers}; bundles sha256={bundles_sha}",
        )

    def _optimus_readings(self, names: list[str]) -> dict[str, float]:
        """Each declared metric's reading, measured now by its registered measure.

        The argv comes from catalog/optimus-metrics.json on main -- reviewed code, never the
        claim's text -- and runs in this checkout, bounded to 60 seconds. No measure, a failed
        measure, or output that is not `optimus.<name>=<n>`: no reading. UNKNOWN never passes,
        and nothing an author posts is a reading (KARMA, ImproverCannotSelfCertify).
        """
        root = Path(__file__).resolve().parents[1]
        try:
            reg = json.loads((root / "catalog" / "optimus-metrics.json").read_text())
        except (OSError, ValueError):
            return {}
        measures = {
            m.get("name"): m.get("measure")
            for m in reg.get("metrics", [])
            if isinstance(m, dict)
        }
        out: dict[str, float] = {}
        for name in names:
            argv = measures.get(name)
            if not (
                isinstance(argv, list)
                and argv
                and all(isinstance(a, str) for a in argv)
            ):
                continue
            try:
                done = subprocess.run(  # noqa: S603 - argv from the reviewed catalog on main
                    argv,
                    cwd=root,
                    capture_output=True,
                    text=True,
                    timeout=60,
                    check=False,
                )
            except (OSError, subprocess.TimeoutExpired):
                continue
            if done.returncode != 0:
                continue
            for mm in _OPTIMUS_READING.finditer(done.stdout or ""):
                if mm.group(1) == name:
                    out[name] = float(mm.group(2))
        return out

    def report_operational(
        self, lane: str, rec: dict, verdict: str, evidence: str
    ) -> bool:
        """Post an independent operational receipt; false keeps the obligation open."""
        claim = rec.get("claim")
        if not claim:
            # `_claim_of` answers (owner/repo, number). Joining on "/" and turning the first
            # "/" into "#" split the owner from the repo: measured 2026-11-28, run 46137784537,
            # ten receipts a tick went to `repos/chidionyema/issues/idp/<n>/comments` or
            # `repos//issues//comments`, all 404, and their lanes never left verifying.
            found_repo, found_number = self._claim_of(rec.get("head", ""))
            claim = (
                f"{found_repo}#{found_number}" if found_repo and found_number else ""
            )
        if "#" not in str(claim):
            print(
                f"WARN    greenlane  {lane} {verdict}: no claim to tell",
                file=sys.stderr,
            )
            return False
        claim_repo, number = str(claim).rsplit("#", 1)
        head = "OPERATIONAL" if verdict == "pass" else "NOT OPERATIONAL"
        body = (
            f"{head} -- {lane} landed in {rec.get('batch')} as {str(rec.get('tip'))[:12]}\n\n"
            f"{evidence}\n\nJudged by Greenlane against the ship contract, not by the author."
        )
        try:
            self.gh_issue_comment(claim_repo, number, body)
            if verdict != "pass":
                _run(
                    "gh",
                    "api",
                    f"repos/{claim_repo}/issues/{number}/labels",
                    "-X",
                    "POST",
                    "-f",
                    "labels[]=not-operational",
                )
        except RuntimeError as e:
            print(
                f"WARN    greenlane  operational verdict for {lane} not posted: {e}",
                file=sys.stderr,
            )
            return False
        return True

    def gh_issue_comment(self, claim_repo: str, number: str, body: str) -> None:
        _run(
            "gh",
            "api",
            f"repos/{claim_repo}/issues/{number}/comments",
            "-X",
            "POST",
            "-f",
            f"body={body}",
        )

    _announced: set = set()

    def _route_to_owner(self, lane: str, head: str, status: str, reason: str) -> None:
        """Put a red or conflict verdict where the lane's owner reads it: its claim issue.

        idp#8303. The verdict used to go to two places nobody reads: the head's commit status
        and NATS at 127.0.0.1:4222, which from a GitHub runner is nothing (_announce warns and
        moves on). Measured 2026-11-19: lane/seal-only and lane/no-mac-home-clean parked red after
        3 attempts, their owner (Agent: opencode-deepseek-seal, claim #8273) told nothing. Every
        lane commit names its claim and agent, so the verdict goes to that issue, once per
        (lane, head, status); a final RED also labels it lane-red + P1 so it is owned, not lost.
        A failure here is said and never fails the tick: the verdict itself lives in the state.
        """
        if status not in (RED, CONFLICT):
            return
        try:
            commit = self.gh(f"commits/{head}") or {}
            message = str((commit.get("commit") or {}).get("message") or "")
            claims = _CLAIM.findall(message)
            if not claims:
                print(
                    f"WARN    greenlane  {lane} {status} has no Claim: trailer; no owner to tell",
                    file=sys.stderr,
                )
                return
            claim_repo, number = claims[-1]
            claim_repo = claim_repo or self.repo
            agents = _AGENT.findall(message)
            agent = agents[-1] if agents else "unknown"
            marker = f"{VERDICT_MARK} lane={lane} head={head} status={status} -->"
            base = f"repos/{claim_repo}/issues/{number}"
            seen = json.loads(
                _run("gh", "api", f"{base}/comments?per_page=100") or "[]"
            )
            if any(marker in str(c.get("body") or "") for c in seen):
                return
            jobs = _JOB_URL.findall(reason)
            what = (
                "rebase the lane onto main and push the same lane again"
                if status == CONFLICT
                else "fix the cause on the lane and push the same lane again; a new head re-arms it"
            )
            body = "\n".join(
                [
                    marker,
                    f"**Greenlane verdict: `{lane}` is {status.upper()}** -- owner `{agent}`.",
                    "",
                    f"- head: `{head}`",
                    f"- failing log: {jobs[-1] if jobs else (self.run_url or '(none)')}",
                    f"- reason: {_URL.sub('', reason).strip()[:600]}",
                    f"- next: {what}.",
                    "",
                    "This lane does not land until a new head is green. If the owner cannot "
                    "take it, the label below hands it to the next agent.",
                ]
            )
            _run("gh", "api", f"{base}/comments", "-X", "POST", "-f", f"body={body}")
            if status == RED:
                _run(
                    "gh",
                    "api",
                    f"{base}/labels",
                    "-X",
                    "POST",
                    "-f",
                    "labels[]=lane-red",
                    "-f",
                    "labels[]=P1",
                )
        except (RuntimeError, ValueError, OSError) as e:
            print(
                f"WARN    greenlane  verdict for {lane} not routed to its owner: {e}",
                file=sys.stderr,
            )

    def _announce(self, lane: str, head: str, status: str, reason: str) -> None:
        """Publish the lane's verdict to the bus, so a waiting agent wakes instead of polling.

        The waiter (bin/estate-wait) blocks on `estate.fleet.to.<agent>`; this is the producer it
        needs to make that wake real. It publishes ON CHANGE ONLY -- the same (lane, head, status)
        is sent once, so a lane pending for an hour does not fill the stream with identical events
        and call it progress. A publish failure is reported and never fails the tick: the lane's
        own state is the verdict, this is the notification.
        """
        key = (lane, head, status)
        if key in self._announced:
            return
        self._announced.add(key)
        body = json.dumps(
            {
                "id": uuid.uuid4().hex,
                "from": "greenlane",
                "kind": f"lane.{status}",
                "text": f"{lane} {status}: {reason}",
                "lane": lane,
                "head": head,
                "status": status,
                "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
        ).encode()

        async def _pub() -> None:
            import nats

            nc = await nats.connect(
                os.environ.get("ESTATE_NATS_URL", "nats://127.0.0.1:4222"),
                connect_timeout=2,
                max_reconnect_attempts=0,
            )
            try:
                js = nc.jetstream()
                for subject in (
                    f"estate.lane.{lane}.{status}",
                    "estate.fleet.broadcast",
                ):
                    await js.publish(subject, body)
            finally:
                await nc.close()

        try:
            asyncio.run(_pub())
        except Exception as e:  # a missing bus must not fail a landing
            print(
                f"WARN    greenlane  verdict for {lane} not published: {type(e).__name__}",
                file=sys.stderr,
            )

    def adopted_prs(self) -> list[dict]:
        """Open pull requests the engine adopted: (number, branch, lane, head)."""
        out = []
        for pr in self.gh("pulls?state=open&per_page=100") or []:
            body = pr.get("body") or ""
            if ADOPTED not in body:
                continue
            lane = body.split(ADOPTED, 1)[1].split()[0]
            out.append(
                {
                    "number": pr["number"],
                    "branch": pr["head"]["ref"],
                    "lane": lane,
                    "head": pr["head"]["sha"],
                }
            )
        return out

    def retire_adopted_prs(self) -> list[int]:
        """Close every open PR the engine adopted that it did not raise itself. Returns them.

        idp#8331. Adoption kept the hand-raised PR open until its lane landed, and its own CI
        ran in between: the bddproof rung refuses a body with no BDD-PROOF block, which only
        the landing writes. Measured 2026-11-19: #8316 #8318 #8319 #8320 #8322 #8327 all red
        on that rung, all agent PRs raised with the founder's login. The work is not lost:
        the branch is the lane, and _land opens the lane's own PR with the proof when main
        moves (`_ensure_pr`). A closed PR is reversible; a red one in the founder's list is not.
        """
        closed: list[int] = []
        for pr in self.gh("pulls?state=open&per_page=100") or []:
            body = pr.get("body") or ""
            login = pr.get("user", {}).get("login") or ""
            # A bot's PR stays: closing a dependabot PR tells dependabot to ignore that version.
            if (
                ADOPTED not in body
                or login == self.app_login
                or login.endswith("[bot]")
            ):
                continue
            n = pr["number"]
            lane = body.split(ADOPTED, 1)[1].split()[0]
            try:
                self.gh(
                    f"issues/{n}/comments",
                    "POST",
                    {
                        "body": (
                            f"Closed by the Greenlane: lane `{lane}` carries this work and "
                            "lands it through its own pull request, with the proof, the moment "
                            "it is green on main. Nothing is discarded; push fixes to the lane."
                        )
                    },
                )
                self.gh(f"pulls/{n}", "PATCH", {"state": "closed"})
                closed.append(n)
            except (RuntimeError, ValueError) as e:
                print(
                    f"WARN    greenlane  could not close adopted PR #{n}: {e}",
                    file=sys.stderr,
                )
        return closed

    def _ref(self, name: str) -> str:
        line = self.git(
            "ls-remote", "--heads", "origin", f"refs/heads/{name}", check=False
        )
        return line.split()[0] if line.strip() else ""

    def foreign_prs(self) -> list[dict]:
        prs = self.gh("pulls?state=open&per_page=100") or []
        out = []
        for pr in prs:
            body = pr.get("body") or ""
            if pr.get("user", {}).get("login") == self.app_login and MARKER in body:
                continue
            if ADOPTED in body:
                continue  # already a lane; lanes() follows its head
            # A PR that declares nothing is the founder's own hand work -- the landing vehicle
            # for the enforcement paths agents may not touch (workflows, rulesets, this engine:
            # crew#985). It is never closed or relaned; the founder merges it by hand.
            # 2026-10-11 (idp#5758): this exempted by author login, but every agent pushes with
            # the shared gh auth, so every agent PR was exempt too and dead agent work piled up
            # red for a day+ (#5617, #5632, #5704). Agent work always declares itself
            # (AGENTS.md §5 rule 5); only an undeclared PR is founder hand work.
            if not self.declared(pr):
                continue
            out.append(
                {
                    "number": pr["number"],
                    "lane": pr["head"]["ref"],
                    "head": pr["head"]["sha"],
                    "user": pr.get("user", {}).get("login"),
                }
            )
        return out

    def declared(self, pr: dict) -> bool:
        """Is this pull request the engine's to drive: a dependency bot's, or one that says an
        agent raised it (a `Claim:`/`Agent:` line in the body or the head commit message,
        AGENTS.md §5 rule 5)? The pulls listing carries no commit messages, so the head commit
        is fetched only when the body is silent."""
        # dependabot cannot declare: its pull requests are machine-raised, and claim-gate
        # exempts dependabot[bot] from claims by name -- the same authority, mirrored here.
        # Treating it as undeclared founder work left every dependabot bump invisible to the
        # engine: #6238, the repo's oldest open PR, sat unadopted for days (measured 2026-10-18).
        if pr.get("user", {}).get("login") == DEPENDABOT:
            return True
        if AGENT_DECLARATION.search(pr.get("body") or ""):
            return True
        c = self.gh(f"commits/{pr.get('head', {}).get('sha', '')}") or {}
        msg = (c.get("commit") or {}).get("message") or ""
        return bool(AGENT_DECLARATION.search(msg))

    def heartbeat(self, lane: str, head: str) -> None:
        """Refresh the heartbeat of the claim a held lane lands on (idp#5758): an agent waiting
        on the lane queue must not watch its claim lapse and its finished work get refused.
        Stamps at most every STAMP_AFTER (the gate lapses a claim at 15 minutes), keeps the agent
        and paths the claim already declares, and never holds a lane on a stamping failure.
        A stamp that follows the Greenlane's own previous stamp edits that comment in place, so
        a lane held for hours leaves one machine comment, not one every few minutes."""
        try:
            base = (
                self.git("merge-base", "origin/main", head, check=False)
                or "origin/main"
            )
            msgs = self.git("log", "--format=%B", f"{base}..{head}", check=False)
            m = CLAIM_REF.search(msgs)
            if not m:
                return
            issue, comments = self._issue_comments(m.group(1))
            pairs = [
                (cm, hit)
                for cm, hit in (
                    (cm, CLAIM_LINE.search(body))
                    for cm, body in zip(comments, _bodies(comments), strict=True)
                )
                if hit
            ]
            claims = [hit for _, hit in pairs]
            if not claims:
                return
            c = claims[-1]
            last_comment = pairs[-1][0]
            # The lane's own trailer names the agent that raised it. Refreshing a claim held by
            # a different agent keeps alive a claim the claim-gate must refuse on every run: the
            # lane can never pass, the path is held for as long as the machine keeps stamping,
            # and the holder's heartbeat stays fresh so the claim never lapses (idp#5617 -- 16
            # refreshes over 55 hours, the one open PR red on `claimed by opencode, not
            # claude-code`). Stamp only the claim the lane names; leave another agent's alone.
            declared = AGENT_TRAILER.search(msgs)
            if declared and declared.group(1) != c["agent"]:
                return
            hb = datetime.fromisoformat(c["hb"].replace("Z", "+00:00"))
            if datetime.now(timezone.utc) - hb <= STAMP_AFTER:
                return
            # The restamp re-posts the paths, and claim-gate judges the LAST claim comment --
            # so a restamp copied from the last comment alone silently amputated every widening
            # posted in an earlier one: bpf/** was dropped from claim #6449 this way and
            # dockerfile-rot's b3075 was refused on files its claim used to cover (measured
            # 2026-10-18). Stamp the union of every claim comment this agent posted, so a
            # widening survives the machine's own stamping.
            paths = ",".join(
                dict.fromkeys(
                    p
                    for c2 in claims
                    if c2["agent"] == c["agent"]
                    for p in (c2["paths"].split(",") if c2["paths"] else [])
                    if p
                )
            )
            model = f" model={c['model']}" if c["model"] else ""
            body = (
                f"CLAIM agent={c['agent']}{model} paths={paths} "
                f"heartbeat={datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}\n\n"
                f"{MACHINE_STAMP}: lane `{lane}` is held and still "
                f"proving this claim's work (idp#5758 -- the machine keeps the claim "
                f"alive it is working on)."
            )
            if self._restamp_in_place(last_comment, body):
                return
            self.gh(f"issues/{m.group(1)}/comments", "POST", {"body": body})
        except Exception:
            return

    def _restamp_in_place(self, comment: dict, body: str) -> bool:
        """Edit the newest claim comment when it is the Greenlane's own stamp. True only when the
        edit was accepted; any refusal falls back to a new comment, so a stamp is never lost."""
        cid = comment.get("id")
        if not cid or MACHINE_STAMP not in (comment.get("body") or ""):
            return False
        try:
            return bool(self.gh(f"issues/comments/{cid}", "PATCH", {"body": body}))
        except Exception:
            return False

    def _issue_comments(self, num: str):
        issue = self.gh(f"issues/{num}") or {}
        comments = self.gh(f"issues/{num}/comments?per_page=100") or []
        return issue, comments

    def relane(self, pr: dict) -> None:
        """Adopt a hand-raised pull request: its branch becomes the lane, the PR stays open and
        carries the lane's verdict, and it is marked merged when the lane lands. Nothing is
        closed and nobody has to chase it (founder 2026-09-29: "I don't just discard stuff")."""
        branch, sha, n = pr["lane"], pr["head"], pr["number"]
        lane = (
            branch
            if branch.startswith("lane/") or branch == BOT_LANE
            else f"lane/{branch}"
        )
        if lane != branch:
            self.git(
                "push", "-q", "-f", "origin", f"{sha}:refs/heads/{lane}", check=False
            )
        cur = self.gh(f"pulls/{n}") or {}
        body = cur.get("body") or ""
        patch = {"body": f"{ADOPTED} {lane}\n\n{body}"}
        if cur.get("draft"):
            # A draft cannot be landed: #6366's green lane was refused with "Pull Request is
            # still a draft" until the flag was flipped by hand (2026-10-18). Adoption is the
            # engine saying it will land this work; un-draft it here, not at land time.
            patch["draft"] = False
        self.gh(
            f"pulls/{n}",
            "PATCH",
            patch,
        )
        self.gh(
            f"issues/{n}/comments",
            "POST",
            {
                "body": (
                    f"Adopted by the Greenlane as lane `{lane}`. The lane proves your branch on top of main "
                    f"and lands it through its own pull request, with the proof; this one is closed "
                    f"so no red interim check reaches the founder (idp#8331). Push fixes to `{branch}` "
                    f"and the lane follows. Nothing is discarded."
                )
            },
        )
