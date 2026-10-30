"""`guarded-paths` could not detect a guarded path, so it never asked for a signature.

The line that computes the changed-file set was

    changed="$(git diff --name-only "$BASE"...HEAD_REV 2>/dev/null || true)"

`HEAD_REV` carried no `$`. The shell handed git the literal text `origin/main...HEAD_REV`, git
could not resolve it and exited 128, and the failure was hidden twice: `2>/dev/null` threw the
fatal away, `|| true` swallowed the status. `changed` was therefore ALWAYS empty, `guard_hit` was
NEVER set, and the founder-signature requirement never fired -- not once, since the file was
introduced on 2026-09-17 (06b2a3110). Four later `.githooks/` changes landed with no
`X-Idp-Auth` trailer, and the required `guarded-paths` check could not refuse any of them because
it never saw a guarded path in the first place.

A gate that cannot fail is not a gate; this one could not even try. These tests run the REAL
checker against REAL repositories, so the decision cannot drift from a hand-copied predicate:

  known-bad  a commit that touches `.githooks/` with no founder signature is REFUSED, naming the
             guarded path it found;
  known-good a commit that touches no guarded path is still ACCEPTED, so the repair restores the
             contract instead of blocking every change in the estate;
  unknown    a base that cannot be resolved is REFUSED, because an unknown changed-file set is
             not an empty one.

And the authorization has to be REACHABLE, not merely demanded. The founder signs a commit, and
the estate lands a Greenlane SQUASH of the lane onto main, so the candidate's parent is main's
tip while the signature was made over the lane head: no founder signature could ever verify on
a candidate, so the rule could only be satisfied by a commit the merge path never lands. The
checker therefore resolves the signed commit -- from the candidate's `Greenlane-Head:` trailer,
from the commits in base..HEAD, or from the head itself -- and accepts it only when the
signature is valid, its signed paths cover every guarded file, and the content it carries for
those files is byte-identical to the content being landed.
"""

from __future__ import annotations

import base64
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CHECKER = REPO / "bin/idp-ci-guarded-paths"

# A stamp the commit-msg hook would have written. Every legitimate commit carries one, so the
# unsigned-HEAD check (which is a different check) must not be what these tests trip.
STAMP = "X-Idp-Signed: test-fixture"


def _run(*cmd: str, cwd: Path) -> str:
    return subprocess.run(  # noqa: S603
        list(cmd),
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def _fresh_repo(tmp_path: Path) -> Path:
    """A repo whose BASE commit already carries docs/keys/founder.pub.

    The checker has a bootstrap exemption that exits 0 when the base tree lacks the public key
    ("the contract cannot verify itself before it exists"). Without the key on the base commit
    every case would take that path and assert against the bootstrap message instead of the
    authorization logic.
    """
    repo = tmp_path / "r"
    subprocess.run(["git", "init", "-q", str(repo)], check=True, capture_output=True)  # noqa: S603,S607
    subprocess.run(
        ["git", "config", "commit.gpgsign", "false"],
        cwd=repo,
        check=True,
        capture_output=True,
    )  # noqa: S603,S607
    keydir = repo / "docs" / "keys"
    keydir.mkdir(parents=True)
    # The base commit must really carry the key, so the checker's bootstrap exemption cannot
    # stand in for the authorization logic in any case that is not about bootstrap.
    _commit(
        repo,
        {"docs/keys/founder.pub": (REPO / "docs/keys/founder.pub").read_text()},
        "base: carry the pubkey",
    )
    return repo


def _commit(repo: Path, files: dict[str, str], message: str) -> str:
    """Write files, stage them, and commit with the given message. Return the commit sha."""
    for name, content in files.items():
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True, capture_output=True)  # noqa: S603,S607
    subprocess.run(  # noqa: S603
        [
            "git",
            "-c",
            "user.name=guarded-path-fixture",
            "-c",
            "user.email=fixture@example.com",
            "commit",
            "-q",
            "-m",
            message,
        ],  # noqa: S607
        cwd=repo,
        check=True,
        capture_output=True,
    )
    return _run("git", "rev-parse", "HEAD", cwd=repo).strip()


def _verdict(repo: Path, base: str = "HEAD~1") -> tuple[int, str]:
    """Run the REAL checker in `repo`; return (exit code, output)."""
    done = subprocess.run(  # noqa: S603
        ["bash", str(CHECKER), base],  # noqa: S607
        cwd=repo,
        capture_output=True,
        text=True,
    )
    return done.returncode, done.stdout + done.stderr


# --------------------------------------------------------------------------------------------
# The Greenlane squash path: the founder signs the lane head, the estate lands a squash of it.
# --------------------------------------------------------------------------------------------


def _keypair(tmp_path: Path) -> tuple[Path, Path]:
    """An Ed25519 keypair that stands in for the founder's, plus its public key."""
    key = tmp_path / "founder.key"
    pub = tmp_path / "founder.pub"
    subprocess.run(  # noqa: S603
        ["openssl", "genpkey", "-algorithm", "Ed25519", "-out", str(key)],
        check=True,
        capture_output=True,
    )
    subprocess.run(  # noqa: S603
        ["openssl", "pkey", "-in", str(key), "-pubout", "-out", str(pub)],
        check=True,
        capture_output=True,
    )
    return key, pub


def _signed_repo(tmp_path: Path) -> tuple[Path, Path]:
    """A repo whose base commit carries the TEST public key, and that key's private half."""
    repo = tmp_path / "s"
    subprocess.run(["git", "init", "-q", str(repo)], check=True, capture_output=True)  # noqa: S603,S607
    subprocess.run(
        ["git", "config", "commit.gpgsign", "false"],
        cwd=repo,
        check=True,
        capture_output=True,
    )  # noqa: S603,S607
    key, pub = _keypair(tmp_path)
    keydir = repo / "docs" / "keys"
    keydir.mkdir(parents=True)
    # The COMMITTED base must carry the real public key: bin/idp-auth-verify reads
    # docs/keys/founder.pub from the working tree, so a placeholder here would verify every
    # signature against the wrong key and the known-good case could never pass.
    _commit(repo, {"docs/keys/founder.pub": pub.read_text()}, "base: carry the pubkey")
    return repo, key


def _sign(
    key: Path, tmp_path: Path, sha: str, reason: str, paths: list[str], ts: str
) -> str:
    """Produce the base64 Ed25519 signature bin/idp-auth would produce for this payload."""
    payload = "\n".join([ts, sha, reason, *paths])
    payload_file = tmp_path / "payload"
    payload_file.write_text(payload)
    sig_file = tmp_path / "sig"
    subprocess.run(  # noqa: S603
        [
            "openssl",
            "pkeyutl",
            "-sign",
            "-inkey",
            str(key),
            "-rawin",
            "-in",
            str(payload_file),
            "-out",
            str(sig_file),
        ],
        check=True,
        capture_output=True,
    )
    return base64.b64encode(sig_file.read_bytes()).decode()


def _sign_child_commit(
    repo: Path, tmp_path: Path, key: Path, reason: str, paths: list[str]
) -> str:
    """The founder ceremony, in a fixture: sign HEAD, then carry the trailers on a CHILD commit.

    The payload bin/idp-auth signs is the sha that is HEAD at signing time, and
    bin/idp-auth-verify rebuilds that payload from the PARENT of the commit it verifies. So the
    commit that carries the trailers must be a CHILD of the signed commit: sign L, then commit
    the trailers as C (parent = L), and verify(C) rebuilds the payload over L and matches.

    This is also why the ceremony documented in docs/AUTH_CONTRACT.md could never have produced
    a valid signature: it appended the trailers to HEAD and AMENDED, and an amend keeps the
    original commit's parent -- so verify rebuilt the payload over L's parent, not over L.
    """
    signed_sha = _run("git", "rev-parse", "HEAD", cwd=repo).strip()
    ts = "2026-10-30T00:00:00Z"
    sig = _sign(key, tmp_path, signed_sha, reason, paths, ts)
    msg = tmp_path / "msg"
    msg.write_text(
        "\n".join(
            [
                "fix(pre-push): a guarded change",
                "",
                STAMP,
                f"X-Idp-Auth: {sig}",
                f"X-Idp-Auth-Reason: {reason}",
                f"X-Idp-Auth-Timestamp: {ts}",
                "X-Idp-Auth-Paths: " + ",".join(paths),
                "",
            ]
        ),
    )
    subprocess.run(  # noqa: S603
        ["git", "commit", "-q", "--allow-empty", "-F", str(msg)],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    child = _run("git", "rev-parse", "HEAD", cwd=repo).strip()
    assert _run("git", "rev-parse", f"{child}^", cwd=repo).strip() == signed_sha, (
        "the trailer commit must be a CHILD of the signed commit, or the signature cannot verify"
    )
    return child


def _greenlane_candidate(repo: Path, lane_head: str, base: str) -> str:
    """Build what the Greenlane builds: a squash of the lane onto base, naming the lane head.

    greenlane/github.py rebases the lane's commits onto the base branch and writes the message
    as "<subject>\\n\\nGreenlane-Head: <head>\\n\\n<body>\\n", so the candidate's parent is the
    base tip -- NOT the lane head -- and the candidate's tree carries the lane's content.
    """
    subprocess.run(
        ["git", "checkout", "-q", "-B", "candidate", base],
        cwd=repo,
        check=True,
        capture_output=True,
    )  # noqa: S603,S607
    subprocess.run(
        ["git", "checkout", "-q", lane_head, "--", ".githooks/pre-push"],
        cwd=repo,
        check=True,
        capture_output=True,
    )  # noqa: S603,S607
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True, capture_output=True)  # noqa: S603,S607
    body = _run(
        "git", "log", "-1", "--format=%(trailers:only,unfold)", lane_head, cwd=repo
    )
    msg = repo / "cand-msg"
    msg.write_text(
        f"fix(pre-push): a guarded change\n\nGreenlane-Head: {lane_head}\n\n{body}\n"
    )
    subprocess.run(  # noqa: S603
        [
            "git",
            "-c",
            "user.name=guarded-path-fixture",
            "-c",
            "user.email=fixture@example.com",
            "commit",
            "-q",
            "-F",
            str(msg),
        ],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    return _run("git", "rev-parse", "HEAD", cwd=repo).strip()


def test_a_signed_lane_head_authorizes_the_greenlane_candidate(tmp_path: Path) -> None:
    """THE KNOWN-GOOD CASE OF THE SQUASH PATH.

    The founder signs the lane head. The Greenlane lands a squash of it whose parent is main's
    tip. Before the repair no founder signature could ever verify on that candidate -- the
    verifier rebuilds the payload from the candidate's parent -- so a guarded change could never
    be authorized through the estate's actual merge path.
    """
    repo, key = _signed_repo(tmp_path)
    base = _run("git", "rev-parse", "HEAD", cwd=repo).strip()
    _commit(
        repo,
        {".githooks/pre-push": "#!/usr/bin/env bash\nexit 0\n"},
        f"touch a guarded path\n\n{STAMP}\n",
    )
    lane_head = _sign_child_commit(
        repo, tmp_path, key, "authorise the hook repair", [".githooks/pre-push"]
    )
    _greenlane_candidate(repo, lane_head, base)
    rc, out = _verdict(repo, base=base)
    assert rc == 0, (
        "a Greenlane candidate built from a founder-signed lane head was refused; the "
        "authorization must be reachable through the estate's real merge path. checker said:\n"
        f"{out}"
    )
    assert "founder signature valid" in out, (
        f"expected the authorization to be recognised; got:\n{out}"
    )


def test_a_candidate_may_not_claim_authorization_for_paths_the_founder_did_not_sign(
    tmp_path: Path,
) -> None:
    """THE PATH-CONTAINMENT CASE.

    The founder signed `.githooks/pre-push`. A candidate that also changes another guarded path
    is not authorized for it: the signed path list is the limit of what was authorized.
    """
    repo, key = _signed_repo(tmp_path)
    base = _run("git", "rev-parse", "HEAD", cwd=repo).strip()
    _commit(
        repo,
        {".githooks/pre-push": "#!/usr/bin/env bash\nexit 0\n"},
        f"touch a guarded path\n\n{STAMP}\n",
    )
    lane_head = _sign_child_commit(
        repo, tmp_path, key, "authorise the hook repair", [".githooks/pre-push"]
    )
    # The candidate additionally rewrites bin/idp-ci-guarded-paths -- a guarded path the
    # founder never signed.
    _greenlane_candidate(repo, lane_head, base)
    subprocess.run(
        ["git", "checkout", "-q", "-B", "candidate2", base],
        cwd=repo,
        check=True,
        capture_output=True,
    )  # noqa: S603,S607
    subprocess.run(
        ["git", "checkout", "-q", lane_head, "--", ".githooks/pre-push"],
        cwd=repo,
        check=True,
        capture_output=True,
    )  # noqa: S603,S607
    (repo / "bin").mkdir(parents=True, exist_ok=True)
    (repo / "bin/idp-ci-guarded-paths").write_text("#!/usr/bin/env bash\nexit 0\n")
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True, capture_output=True)  # noqa: S603,S607
    body = _run(
        "git", "log", "-1", "--format=%(trailers:only,unfold)", lane_head, cwd=repo
    )
    msg = repo / "cand-msg2"
    msg.write_text(
        f"fix(pre-push): a guarded change\n\nGreenlane-Head: {lane_head}\n\n{body}\n"
    )
    subprocess.run(  # noqa: S603
        [
            "git",
            "-c",
            "user.name=guarded-path-fixture",
            "-c",
            "user.email=fixture@example.com",
            "commit",
            "-q",
            "-F",
            str(msg),
        ],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    rc, out = _verdict(repo, base=base)
    assert rc != 0, (
        "a candidate that changed a guarded path the founder never signed was accepted; the "
        f"signed path list must contain every guarded file. checker said:\n{out}"
    )
    assert "guarded paths touched WITHOUT valid X-Idp-Auth trailer" in out, (
        f"expected the guarded-path refusal; got:\n{out}"
    )


def test_an_old_signature_cannot_be_replayed_onto_different_content(
    tmp_path: Path,
) -> None:
    """THE REPLAY CASE.

    A signature over one version of `.githooks/pre-push` authorizes THAT content. A candidate
    landing different bytes under the same path is not what the founder signed, so it is refused
    even though the path itself was signed.
    """
    repo, key = _signed_repo(tmp_path)
    base = _run("git", "rev-parse", "HEAD", cwd=repo).strip()
    _commit(
        repo,
        {".githooks/pre-push": "#!/usr/bin/env bash\nexit 0\n"},
        f"touch a guarded path\n\n{STAMP}\n",
    )
    lane_head = _sign_child_commit(
        repo, tmp_path, key, "authorise the hook repair", [".githooks/pre-push"]
    )
    # The candidate lands DIFFERENT bytes for the very path the founder signed.
    _greenlane_candidate(repo, lane_head, base)
    (repo / ".githooks/pre-push").write_text(
        "#!/usr/bin/env bash\nexit 0\n# smuggled\n"
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True, capture_output=True)  # noqa: S603,S607
    subprocess.run(  # noqa: S603
        [
            "git",
            "-c",
            "user.name=guarded-path-fixture",
            "-c",
            "user.email=fixture@example.com",
            "commit",
            "-q",
            "--amend",
            "-m",
            "fix(pre-push): a guarded change",
        ],
        cwd=repo,
        check=True,
        capture_output=True,
    )
    rc, out = _verdict(repo, base=base)
    assert rc != 0, (
        "a candidate landing different content for a signed path was accepted; a signature "
        f"authorizes content, not a path forever. checker said:\n{out}"
    )


def test_a_guarded_path_without_a_founder_signature_is_refused(tmp_path: Path) -> None:
    """THE DEFECT: touch `.githooks/` with no signature, and the checker must refuse.

    Before the repair this exited 0 with no output at all: the changed-file set was always empty,
    so the guarded path was never seen and the founder signature was never demanded.
    """
    repo = _fresh_repo(tmp_path)
    _commit(
        repo,
        {".githooks/pre-push": "#!/usr/bin/env bash\nexit 0\n"},
        f"touch a guarded path\n\n{STAMP}\n",
    )
    rc, out = _verdict(repo)
    assert rc != 0, (
        "a commit that touches a guarded path (.githooks/) was accepted with no founder "
        f"signature; the checker must refuse it. checker said:\n{out}"
    )
    assert "guarded paths touched WITHOUT valid X-Idp-Auth trailer" in out, (
        f"expected the guarded-path refusal; got:\n{out}"
    )
    assert ".githooks/" in out, (
        f"the refusal must name the guarded path it found; got:\n{out}"
    )


def test_a_change_to_no_guarded_path_is_still_accepted(tmp_path: Path) -> None:
    """THE KNOWN-GOOD CASE: the repair must not block ordinary changes.

    A gate that refuses everything is not a gate either. A commit that touches no guarded path
    and carries the ordinary stamp must still be accepted.
    """
    repo = _fresh_repo(tmp_path)
    _commit(
        repo, {"docs/notes.md": "ordinary change\n"}, f"ordinary change\n\n{STAMP}\n"
    )
    rc, out = _verdict(repo)
    assert rc == 0, (
        "an ordinary change touching no guarded path was refused; the guarded-path rule must "
        f"only bind guarded paths. checker said:\n{out}"
    )


def test_an_unresolvable_base_is_refused_not_passed(tmp_path: Path) -> None:
    """An unknown changed-file set is not an empty one.

    If the base cannot be resolved the checker cannot know which paths were touched, so it
    refuses rather than passing blind.
    """
    repo = _fresh_repo(tmp_path)
    _commit(
        repo, {"docs/notes.md": "ordinary change\n"}, f"ordinary change\n\n{STAMP}\n"
    )
    rc, out = _verdict(repo, base="no-such-ref")
    assert rc != 0, (
        "the checker passed when it could not resolve the base ref; an unknown changed-file set "
        f"is not an empty one. checker said:\n{out}"
    )
    assert "cannot resolve the base ref" in out, (
        f"expected the unresolvable-base refusal; got:\n{out}"
    )
