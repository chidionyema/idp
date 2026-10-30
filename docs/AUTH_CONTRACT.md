# Authorization Contract (zero-trust)

**Founder ruling 2026-09-17.** The estate is zero-trust. Every policy exists so junk cannot
enter the cluster. Any lever an agent can reach to bypass a policy is a security breach. This
contract closes the reachable levers with cryptographic guarantees; nothing here is memory or
convention.

## Guarantees

A commit merged to `main` satisfies **all three** of the following, verified server-side by the
required `guarded-paths` CI check:

1. **Signed by the hooks.** The commit carries an `X-Idp-Signed:` trailer that is an HMAC of the
   commit body, keyed by `.git/idp-hook-secret` (per-checkout, provisioned by
   `bin/idp-install-hooks`, never on the tree). `git commit --no-verify` produces no stamp, so
   the required check refuses the PR.

2. **Founder-authorized when touching a guarded path.** Any commit that changes a file listed by
   `bin/idp-guarded-paths` must carry an `X-Idp-Auth:` trailer that is an Ed25519 signature over
   the tuple `(timestamp, parent-sha, reason, paths)`, verified against the founder public key at
   `docs/keys/founder.pub`. Only the private key at `~/.idp/founder.key` (mode 600) can produce a
   valid signature. No agent holds this key.

3. **No blind-accept merges.** A commit whose message contains `X-Idp-Merge-Strategy: theirs` or
   `X-Idp-Merge-Strategy: ours` is refused. Legitimate merges declare no such trailer.

## Guarded paths (`bin/idp-guarded-paths`)

- `platform/edge/otel-endpoint-exception.yaml` — the OTel exception queue; every entry requires
  a ticketed reason recorded in the file plus a founder signature on the commit that adds it.
- `platform/edge/inject-otel-endpoint.yaml` — the Kyverno mutation that injects the endpoint.
- `platform/edge/require-otel-endpoint.yaml` — the Kyverno validation that refuses workloads
  without an endpoint.
- `platform/policies/kyverno/` — every other Kyverno policy in the tree.
- `.githooks/` — the hook infrastructure itself; a change to a hook cannot go in without
  founder authorization.
- `bin/idp-auth` — the signing tool.
- `bin/idp-guarded-paths` — this list itself.
- `bin/idp-ci-guarded-paths` — the enforcer.

Each of these is authorized by ONE founder signature whose `X-Idp-Auth-Paths` names every
guarded file the change touches. A signature for `.githooks/pre-push` does not authorize
`bin/idp-ci-guarded-paths`; both must be signed, and both must appear in the signed path list.

## Founder ceremony

`bin/idp-auth` signs the sha that is HEAD at signing time. `bin/idp-auth-verify` rebuilds that
payload from the **parent** of the commit it verifies. So the commit that carries the trailers
must be a **child** of the signed commit: sign `L`, then commit the trailers as `C` (whose
parent is `L`). `bin/idp-auth-verify C` then rebuilds the payload over `L` and matches.

```sh
# 1. The lane is committed and its head is L.
git rev-parse HEAD                       # -> L

# 2. The founder signs L. This prints the four trailer lines.
bin/idp-auth "<one-line reason>" <guarded-path> [<guarded-path>...] > /tmp/auth-trailers

# 3. The trailers ride on a CHILD commit C (parent = L). Never amend L: an amend keeps L's
#    parent, so the verifier would rebuild the payload over the wrong sha and refuse.
{ printf 'fix: <subject>\n\n'; cat /tmp/auth-trailers; } > /tmp/auth-msg
git commit --allow-empty -F /tmp/auth-msg   # -> C, with C^ == L

# 4. Prove it before pushing.
bin/idp-auth-verify C                     # -> ok idp-auth: valid founder signature on C
```

The four trailers are: `X-Idp-Auth`, `X-Idp-Auth-Reason`, `X-Idp-Auth-Timestamp`,
`X-Idp-Auth-Paths`.

**What the previous ceremony could never do.** Until 2026-10-30 this document said:

```sh
bin/idp-auth "..." <path> | git interpret-trailers --in-place --if-exists=addIfDifferent HEAD
```

`git interpret-trailers` operates on a FILE, so `HEAD` there is a filename that does not exist;
and appending the trailers to the signed commit by amending it cannot verify either, because an
amend keeps the original commit's parent. The ceremony was therefore unexecutable as written,
and — see below — the check that was supposed to demand it never ran.

## How the Greenlane squash is authorized

The estate does not land the signed commit. The Greenlane builds a **squash** of the lane onto
`main` (`greenlane/github.py`), so the landed candidate's parent is `main`'s tip while the
signature was made over the lane head. Measured 2026-10-30: the signature was made over lane
head `23afeb66` and the candidate's parent was `2635172b` — a mismatch, so no founder signature
could ever verify on a candidate and the authorization was unreachable by construction.

`bin/idp-ci-guarded-paths` therefore resolves **where** the signed commit is, and keeps the
signature's meaning exactly as it was (a founder signature over one specific commit):

- the candidate names the lane it was built from — `Greenlane-Head: <sha>`;
- a merge commit keeps the lane's commits in its own history, so `base..HEAD` holds them;
- a direct pull request is graded on its own head.

A resolved candidate is accepted only when it passes all three of:

1. it carries a valid Ed25519 founder signature (`bin/idp-auth-verify <candidate>`);
2. its `X-Idp-Auth-Paths` names every guarded file the change touches (path containment);
3. the content it carries for those files is byte-identical to the content being landed
   (blob equality).

(3) is the anti-replay control: a signature over `.githooks/pre-push` authorizes *that content*,
not a standing right to change anything under `.githooks/` forever. This relaxation applies to
the guarded-path check only; it does **not** satisfy the separate `X-Idp-Signed`/unsigned-HEAD
check, so a forged `Greenlane-Head:` trailer cannot weaken that gate.

## The check that never fired (2026-10-30)

`bin/idp-ci-guarded-paths` computed its changed-file set with:

```sh
changed="$(git diff --name-only "$BASE"...HEAD_REV 2>/dev/null || true)"
```

`HEAD_REV` carried no `$`, so git was handed the literal text `origin/main...HEAD_REV`; it
exited 128 and the failure was hidden twice (`2>/dev/null` and `|| true`). `changed` was
therefore always empty, `guard_hit` was never set, and the founder-signature requirement never
fired — not once, since the file was introduced on 2026-09-17 (`06b2a3110`). Four later
`.githooks/` changes landed with no `X-Idp-Auth` trailer. The repair is the `$`, and the failure
is no longer swallowed: if the base cannot be resolved, or the diff cannot be computed, the check
**refuses**, because an unknown changed-file set is not an empty one.

## Bypass levers that are structurally closed

Every one of the following was reachable to an agent before this contract. Each is now refused
mathematically:

| Lever | Refusal path |
|---|---|
| `git push --no-verify` | HEAD lacks `X-Idp-Signed` → `guarded-paths` refuses |
| `git commit --no-verify` | Same |
| `PRE_COMMIT_SKIP=1 git commit` | Env-var check removed from `.githooks/pre-commit`; hook runs unconditionally |
| `IDP_MAIN_GREEN_GATE=0` | Env-var check removed from `.githooks/pre-push`; founder override requires a signed token file |
| `IDP_WIP_GATE=0` | Same |
| `git merge -X theirs` / `-X ours` | Merge stamped with `X-Idp-Merge-Strategy` → refused |
| Direct edit `otel-endpoint-exception.yaml` | Guarded path → `X-Idp-Auth` required |
| Direct edit `inject-otel-endpoint.yaml` | Same |
| Direct edit `require-otel-endpoint.yaml` | Same |
| Flip Kyverno `failureAction: Enforce` → `Audit` | Guarded path → signature required |

## Key rotation

The founder key is a 32-byte Ed25519 private key. Public key at `docs/keys/founder.pub` is what
`bin/idp-auth-verify` reads. Rotating the key is a single, founder-signed PR that replaces the
public key file; that PR is itself gated by the current key (bootstrap: the initial key is
committed by the same founder push that ships this contract, with the `X-Idp-Signed` HMAC alone
covering the bootstrap commit).

## What this does not close

- A founder whose private key leaks. This is a key-hygiene problem, not a lever problem.
- A required-check ruleset that is later disabled at the repo settings level. That surface is
  itself GitHub-admin-only; add an audit workflow to alert on ruleset changes as a follow-up.
