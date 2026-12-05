"""Exact-tree batch construction for the existing Lightspeed verifier.

Pure Git object construction; no network, ref writes, signing, promotion or
production authority. Invoke only from the trusted admission/verification path.
An admitted source must have already passed the platform's real authorization,
claim and scope checks. This module never substitutes for those checks.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import tempfile
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Iterable

SHA = re.compile(r"[0-9a-f]{40}\Z")
ZERO = "0" * 40
GUARDED_PREFIXES = (
    ".github/", "policy/", "bin/", "platform/lifeboat/", "rulesets/",
    "platform/lightspeed-promoter/", "platform/estate/governance/", "cage/",
)
GUARDED_EXACT = frozenset({"AGENTS.md", "GENESIS_SPORE.dna", "docs/scheduling/CLOCKS.md"})
SAFE_MODES = frozenset({"000000", "100644", "100755"})
CLAIM = re.compile(r"(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?#[1-9][0-9]*\Z")
AGENT = re.compile(r"[A-Za-z0-9_.-]{1,100}\Z")


class Refusal(ValueError):
    """Typed failure; caller preserves the obligation and chooses recovery."""

    def __init__(self, code: str, detail: str = ""):
        self.code = code
        super().__init__(f"{code}: {detail}")


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode()).hexdigest()


def require_sha(value: str) -> str:
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise Refusal("INVALID_SHA", str(value))
    return value


def require_digest(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise Refusal("INVALID_DIGEST", str(value))
    return value


def canonical_path(raw: bytes) -> str:
    try:
        value = raw.decode("ascii")
    except UnicodeDecodeError as exc:
        raise Refusal("UNSUPPORTED_PATH", repr(raw)) from exc
    if (not value or any(ord(c) < 32 or ord(c) == 127 for c in value)
            or "\\" in value or any(p in ("", ".", "..") or p.lower() == ".git" for p in value.split("/"))):
        raise Refusal("UNSUPPORTED_PATH", repr(value))
    return value


def intersects(left: Iterable[str], right: Iterable[str]) -> bool:
    right = tuple(right)
    return any(a == b or a.startswith(b + "/") or b.startswith(a + "/") for a in left for b in right)


@dataclass(frozen=True)
class Source:
    """Trusted admission record, not an untrusted agent-supplied envelope.

    admission_sha256 is a reference to the existing authenticated receipt;
    the caller MUST validate the receipt itself, including current revocation.
    No claim of authenticity is made by validating its digest syntax.
    """
    head: str
    base: str
    claim: str
    agent: str
    admission_sha256: str


@dataclass(frozen=True)
class Delta:
    path: str
    before_mode: str
    after_mode: str
    before: str
    after: str


@dataclass(frozen=True)
class Member:
    source: Source
    paths: tuple[str, ...]
    applied_commit: str
    tree: str


@dataclass(frozen=True)
class Batch:
    base: str
    head: str
    tree: str
    members: tuple[Member, ...]
    manifest_sha256: str

    def statement(self) -> dict:
        return {"schema": "lightspeed.exact-batch.v1", "base": self.base, "head": self.head,
                "tree": self.tree, "members": [asdict(m) for m in self.members]}


class Git:
    def __init__(self, repo: str | Path):
        self.repo = Path(repo).resolve()
        # Do not inherit caller-controlled Git namespace, index, worktree or
        # replacement objects. The trusted executor owns the repository itself.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0",
                        GIT_OPTIONAL_LOCKS="0", LC_ALL="C")

    def run(self, *args: str, data: bytes | None = None, index: str | None = None,
            extra_env: dict | None = None) -> bytes:
        env = self.env.copy()
        if index is not None:
            env["GIT_INDEX_FILE"] = index
        env.update(extra_env or {})
        try:
            result = subprocess.run(["git", "-C", str(self.repo), *args], input=data,
                                    capture_output=True, env=env, timeout=60, check=False)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise Refusal("GIT_UNAVAILABLE", str(exc)) from exc
        if result.returncode:
            raise Refusal("GIT_REFUSED", f"{args[0]}: {result.stderr.decode(errors='replace')[:240]}")
        return result.stdout

    def oid(self, *args: str) -> str:
        return require_sha(self.run(*args).decode("ascii").strip())

    def commit(self, sha: str) -> str:
        require_sha(sha)
        if self.run("cat-file", "-t", sha).strip() != b"commit":
            raise Refusal("NOT_COMMIT", sha)
        return sha

    def tree(self, sha: str) -> str:
        return self.oid("rev-parse", self.commit(sha) + "^{tree}")

    def ancestor(self, ancestor: str, descendant: str) -> bool:
        self.commit(ancestor)
        self.commit(descendant)
        # merge-base --all also catches ambiguous criss-cross bases.
        return self.run("merge-base", "--all", ancestor, descendant).decode().split() == [ancestor]

    def diff(self, before: str, after: str) -> tuple[Delta, ...]:
        raw = self.run("diff-tree", "-r", "--no-commit-id", "--raw", "-z", "--no-renames",
                       "--no-abbrev", self.commit(before), self.commit(after))
        if not raw:
            return ()
        fields = raw.split(b"\0")
        if fields[-1] != b"" or len(fields[:-1]) % 2:
            raise Refusal("MALFORMED_DIFF")
        changes = []
        for i in range(0, len(fields) - 1, 2):
            header = fields[i].decode("ascii").split()
            if len(header) != 5 or not header[0].startswith(":") or header[-1] not in ("A", "D", "M", "T"):
                raise Refusal("UNSUPPORTED_DIFF", repr(header))
            old_mode, new_mode, old_oid, new_oid, _ = header
            changes.append(Delta(canonical_path(fields[i + 1]), old_mode[1:], new_mode,
                                 require_sha(old_oid), require_sha(new_oid)))
        return tuple(sorted(changes, key=lambda d: d.path))

    def apply(self, parent: str, changes: tuple[Delta, ...], source: Source, stamp: int) -> str:
        # A separate index means even a failed batch cannot change the caller's
        # current checkout, staging area, source refs or main.
        with tempfile.TemporaryDirectory(prefix="lightspeed-index-") as td:
            idx = str(Path(td) / "index")
            self.run("read-tree", parent, index=idx)
            data = b"".join(f"{d.after_mode} {d.after}\t{d.path}\0".encode("ascii") for d in changes)
            self.run("update-index", "-z", "--index-info", data=data, index=idx)
            tree = require_sha(self.run("write-tree", index=idx).decode().strip())
        msg = ("Lightspeed: exact admitted source\n\n"
               f"Greenlane-Head: {source.head}\nClaim: {source.claim}\nAgent: {source.agent}\n"
               f"Admission-SHA256: {source.admission_sha256}\n")
        env = {"GIT_AUTHOR_NAME": "Lightspeed batch constructor", "GIT_AUTHOR_EMAIL": "lightspeed@invalid.example",
               "GIT_COMMITTER_NAME": "Lightspeed batch constructor", "GIT_COMMITTER_EMAIL": "lightspeed@invalid.example",
               "GIT_AUTHOR_DATE": f"{stamp} +0000", "GIT_COMMITTER_DATE": f"{stamp} +0000"}
        # No copied signature or founder seal. Candidate must still earn the
        # real repository signature and independent checks before promotion.
        head = require_sha(self.run("-c", "commit.gpgsign=false", "commit-tree", tree, "-p", parent,
                                    data=msg.encode("ascii"), extra_env=env).decode().strip())
        if self.diff(parent, head) != changes:
            raise Refusal("DELTA_NOT_PRESERVED", source.head)
        return head


def construct(repo: str | Path, base: str, sources: Iterable[Source], *,
              max_members: int = 4, extra_guarded: Iterable[str] = ()) -> Batch:
    """Compose only disjoint, ordinary-file changes against one immutable base.

    This is intentionally conservative: shared-file edits, generated witnesses,
    symlinks, submodules, policy and guarded paths go to the existing specialised
    path. Disjoint paths alone do NOT prove semantic independence: test the
    entire combined tree, with all required gates, before publication.
    """
    if type(max_members) is not int or not 1 <= max_members <= 16:
        raise Refusal("INVALID_BATCH_LIMIT")
    extra = tuple(canonical_path(p.encode("ascii")) for p in extra_guarded)
    items = tuple(sources)
    if not 1 <= len(items) <= max_members:
        raise Refusal("BATCH_SIZE", str(len(items)))
    g = Git(repo)
    g.commit(base)
    if len({s.head for s in items}) != len(items):
        raise Refusal("DUPLICATE_SOURCE")
    if len({s.claim for s in items}) != len(items):
        raise Refusal("DUPLICATE_CLAIM")
    claimed: set[str] = set()
    planned = []
    # Validate the complete batch before writing any objects.
    for s in items:
        require_digest(s.admission_sha256)
        if not CLAIM.fullmatch(s.claim) or not AGENT.fullmatch(s.agent):
            raise Refusal("INVALID_PROVENANCE", s.head)
        if not g.ancestor(s.base, base) or not g.ancestor(s.base, s.head):
            raise Refusal("UNRELATED_BASE", s.head)
        if g.run("merge-base", "--all", base, s.head).decode().split() != [s.base]:
            raise Refusal("STALE_SOURCE_BASE", s.head)
        if g.run("rev-list", "--merges", f"{s.base}..{s.head}").strip():
            raise Refusal("SOURCE_MERGE_HISTORY", s.head)
        changes = g.diff(s.base, s.head)
        paths = tuple(d.path for d in changes)
        if not paths:
            raise Refusal("EMPTY_SOURCE", s.head)
        for d in changes:
            if d.before_mode not in SAFE_MODES or d.after_mode not in SAFE_MODES:
                raise Refusal("UNSUPPORTED_FILE_MODE", d.path)
            if d.path in GUARDED_EXACT or d.path.startswith(GUARDED_PREFIXES) or intersects((d.path,), extra):
                raise Refusal("GUARDED_PATH", d.path)
        if intersects(paths, (d.path for d in g.diff(s.base, base))):
            raise Refusal("BASE_CHANGED_TOUCHED_PATH", s.head)
        if intersects(paths, claimed):
            raise Refusal("MEMBER_PATH_COLLISION", s.head)
        claimed.update(paths)
        planned.append((s, changes, paths))
    stamp = int(g.run("show", "-s", "--format=%ct", base).decode().strip())
    tip = base
    members = []
    for i, (s, changes, paths) in enumerate(planned, 1):
        tip = g.apply(tip, changes, s, stamp + i)
        members.append(Member(s, paths, tip, g.tree(tip)))
    result = Batch(base, tip, g.tree(tip), tuple(members), "")
    return Batch(base, tip, result.tree, result.members, digest(result.statement()))


def proof_key(batch: Batch, *, policy_sha256: str, toolchain_sha256: str,
              suite_sha256: str, environment_sha256: str, inputs_sha256: str) -> str:
    """Strict cache identity, NOT a certificate or permission to reuse a result.

    External claims, secret versions, time, mutable provider state and revocation
    must be independently checked again. Only pure deterministic evidence may
    be reused, after checking the real issuer/signature, expiry and policy.
    """
    if digest(batch.statement()) != batch.manifest_sha256:
        raise Refusal("MANIFEST_MISMATCH")
    values = dict(policy=policy_sha256, toolchain=toolchain_sha256, suite=suite_sha256,
                  environment=environment_sha256, inputs=inputs_sha256)
    for value in values.values():
        require_digest(value)
    return digest({"schema": "lightspeed.proof-key.v1", "manifest": batch.manifest_sha256,
                   "base": batch.base, "tree": batch.tree, **values})


def verify_batch(repo: str | Path, batch: Batch, *, live_base: str,
                 admitted_sources: Iterable[Source], extra_guarded: Iterable[str] = ()) -> None:
    """Read-only checks immediately before issuing a real independent certificate.

    The caller supplies freshly authenticated source records and live main read
    under the existing authority. This cannot make an external merge atomic;
    promotion must separately enforce the exclusive-writer and base fence.
    """
    if batch.base != require_sha(live_base):
        raise Refusal("STALE_BATCH_BASE")
    if digest(batch.statement()) != batch.manifest_sha256:
        raise Refusal("MANIFEST_MISMATCH")
    if tuple(admitted_sources) != tuple(m.source for m in batch.members):
        raise Refusal("ADMISSION_CHANGED")
    if not 1 <= len(batch.members) <= 16:
        raise Refusal("BATCH_SIZE")
    g = Git(repo)
    extra = tuple(canonical_path(p.encode("ascii")) for p in extra_guarded)
    parent = batch.base
    seen: set[str] = set()
    heads: set[str] = set()
    claims: set[str] = set()
    for m in batch.members:
        s = m.source
        require_digest(s.admission_sha256)
        if not CLAIM.fullmatch(s.claim) or not AGENT.fullmatch(s.agent):
            raise Refusal("INVALID_PROVENANCE")
        if s.head in heads or s.claim in claims:
            raise Refusal("DUPLICATE_MEMBER")
        if not g.ancestor(s.base, batch.base) or not g.ancestor(s.base, s.head):
            raise Refusal("UNRELATED_BASE")
        if g.run("merge-base", "--all", batch.base, s.head).decode().split() != [s.base]:
            raise Refusal("STALE_SOURCE_BASE")
        if g.run("rev-list", "--merges", f"{s.base}..{s.head}").strip():
            raise Refusal("SOURCE_MERGE_HISTORY")
        changes = g.diff(s.base, s.head)
        paths = tuple(d.path for d in changes)
        if not paths or paths != m.paths or intersects(paths, seen):
            raise Refusal("MEMBER_DELTA_MISMATCH")
        if intersects(paths, (d.path for d in g.diff(s.base, batch.base))):
            raise Refusal("BASE_CHANGED_TOUCHED_PATH")
        for d in changes:
            if d.before_mode not in SAFE_MODES or d.after_mode not in SAFE_MODES:
                raise Refusal("UNSUPPORTED_FILE_MODE", d.path)
            if d.path in GUARDED_EXACT or d.path.startswith(GUARDED_PREFIXES) or intersects((d.path,), extra):
                raise Refusal("GUARDED_PATH", d.path)
        if g.run("show", "-s", "--format=%P", g.commit(m.applied_commit)).decode().split() != [parent]:
            raise Refusal("MEMBER_PARENT_MISMATCH")
        if g.tree(m.applied_commit) != m.tree or g.diff(parent, m.applied_commit) != changes:
            raise Refusal("MEMBER_TREE_MISMATCH")
        message = g.run("show", "-s", "--format=%B", m.applied_commit).decode("utf-8").splitlines()
        for line in (f"Greenlane-Head: {s.head}", f"Claim: {s.claim}", f"Agent: {s.agent}",
                     f"Admission-SHA256: {s.admission_sha256}"):
            if message.count(line) != 1:
                raise Refusal("MEMBER_PROVENANCE_MISMATCH")
        parent = m.applied_commit
        seen.update(paths)
        heads.add(s.head)
        claims.add(s.claim)
    if parent != batch.head or g.tree(batch.head) != batch.tree:
        raise Refusal("BATCH_TIP_MISMATCH")
