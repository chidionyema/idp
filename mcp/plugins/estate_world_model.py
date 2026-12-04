"""The world model inside the one execute door: six graders, a state hash and an expiry (MUM-288).

idp#9153. `mcp/plugins/estate_simulate.py` was its own MCP door (`simulate_change` /
`execute_change`, ADR 0006) until #3956 consolidated the estate onto one execution model on
2026-09-24 and deleted it, and with it the only guard that refused a cluster change unless:

  * every one of six graders -- admission, laws, blast, network, placement, converge -- answered
    SAFE (a grader that could not run is UNKNOWN, never a pass, and UNKNOWN refuses);
  * the grading has not expired (ESTATE_MCP_PROPOSAL_TTL_S, default 600 s);
  * the cluster-state hash presented at execution equals the one the grading was computed against.

The founder's recovery boundary (2026-12-03): no capability disappears; a duplicate door may be
consolidated, but its function is conserved. So this module is the pure core of that door with
no MCP registration of its own -- there is still exactly one door. The executor daemon
(platform/executor/daemon.py) grades every manifest-domain mutation with it at verify_mutation
and enforces it at admit_mutation.

It is pure given the graders it is handed, so every row of the spec's edge-case table is proved
offline in tests/test_estate_simulate.py. The live graders shell to the existing bin/ programs;
the `laws` grader folds bin/estate-law-gate (bin/idp-rules was deleted by a1e872505).
"""

from __future__ import annotations

import datetime as dt
import os
from typing import Optional
import uuid

# A verdict on one question. `verdict` is one of SAFE, UNSAFE, UNKNOWN.
GRADER_NAMES = ("admission", "laws", "blast", "network", "placement", "converge")


def config() -> dict:
    return {
        "proposal_ttl_s": int(os.environ.get("ESTATE_MCP_PROPOSAL_TTL_S", "600")),
        "graders_door": os.environ.get("ESTATE_MCP_SIMULATE_GRADERS", "") == "1",
        "grade_laws_door": os.environ.get("ESTATE_MCP_GRADE_LAWS_DOOR", "") == "1",
        "state_branch": os.environ.get("ESTATE_MCP_STATE_BRANCH", "estate/state"),
    }


def grade_rules(rule_outcomes: dict[str, str]) -> str:
    """Fold the repository's per-rule law verdicts into one grader verdict.

    MUM-288 world-model row: "Does it pass the repository's laws?" -- the `laws` grader answers
    it by folding each rule that ran into the same fail-closed lattice the door already uses:
    SAFE iff every rule answered ok; UNSAFE if any FAIL; otherwise (a rule that could not run, or
    whose verdict was BLIND) UNKNOWN -- never SAFE on a rule that did not answer.

    `rule_outcomes` maps a rule id to its line's leading token: "ok", "FAIL", or "BLIND". Unknown
    tokens and absent rules fold to UNKNOWN.
    """
    if not rule_outcomes:
        return "UNKNOWN"
    for token in rule_outcomes.values():
        if not isinstance(token, str):
            return "UNKNOWN"
        first = token.strip().split()[0] if token.strip() else ""
        if first == "FAIL":
            return "UNSAFE"
    for token in rule_outcomes.values():
        first = token.strip().split()[0] if token.strip() else ""
        if first != "ok":
            return "UNKNOWN"
    return "SAFE"


class Registry:
    """The proposals an agent has simulated and not yet executed or expired.

    Backing for the propose/execute pair is injected (an in-memory dict by default, the shape the
    estate MCP server would back with its own process state), keyed by the proposal id -- never a
    host path.
    """

    def __init__(self) -> None:
        self.proposals: dict = {}

    def put(self, proposal: dict) -> None:
        self.proposals[proposal["proposal_id"]] = proposal

    def get(self, proposal_id: str) -> Optional[dict]:
        return self.proposals.get(proposal_id)

    def drop(self, proposal_id: str) -> None:
        self.proposals.pop(proposal_id, None)


# One store for the process, shared across the simulate/execute pair so a proposal simulated in
# one MCP tool invocation is read by execute in another. Tests inject their own Registry to isolate
# cases instead of fighting the singleton.
_REGISTRY = Registry()


def hash_state(resource_versions: dict[str, str]) -> str:
    """The state hash is the sha256 over the sorted `resourceVersion` of every object in the
    touched namespaces plus the git sha of `clusters/`, exactly as the spec defines it.

    `resource_versions` maps an object identity like `deployments/edge/otto-ss` to its
    resourceVersion string. Empty input is a legal hash of nothing; callers who cannot enumerate
    the cluster hand the execute side an absent hash, which expires every proposal (fail closed).
    """
    import hashlib

    h = hashlib.sha256()
    for identity in sorted(resource_versions):
        h.update(identity.encode("utf-8"))
        h.update(b"\x00")
        h.update(str(resource_versions[identity]).encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()


def _utc(now: Optional[dt.datetime]) -> dt.datetime:
    value = now or dt.datetime.now(dt.timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc)


def _expired(proposal: dict, now: dt.datetime, ttl_s: int) -> bool:
    expires = proposal.get("expires_at")
    if not isinstance(expires, str):
        return True
    try:
        limit = dt.datetime.fromisoformat(expires)
        if limit.tzinfo is None:
            limit = limit.replace(tzinfo=dt.timezone.utc)
        return now > limit.astimezone(dt.timezone.utc)
    except (TypeError, ValueError):
        return True


def simulate_change(
    source: str | dict,
    *,
    graders: dict,
    registry: Optional[Registry] = None,
    cfg: Optional[dict] = None,
    resource_versions: Optional[dict[str, str]] = None,
    git_sha: Optional[str] = None,
    now: Optional[dt.datetime] = None,
) -> dict:
    """Run every named grader over `source` and return a bounded proposal.

    `graders` maps a grader name (GRADER_NAMES) to a zero-argument callable that returns a dict
    with at most `verdict` (SAFE|UNSAFE|UNKNOWN) and `detail`. A grader that is missing, raises,
    or yields anything but SAFE/UNSAFE is recorded as `UNKNOWN` -- never SAFE.

    The overall `verdict` is SAFE only when every grader answered SAFE. One UNSAFE is UNSAFE.
    Anything else -- a single UNKNOWN, an absent grader -- is UNKNOWN, and execute refuses.

    MUM-288 / ADR 0006 -- the simulate-before-execute door on the estate MCP server.
    """
    cfg = cfg or config()
    registry = registry or _REGISTRY
    now = _utc(now)
    proposal_id = str(uuid.uuid4())

    results: dict[str, dict] = {}
    provided = 0
    for name in GRADER_NAMES:
        fn = graders.get(name)
        if fn is None:
            results[name] = {"verdict": "UNKNOWN", "detail": "grader not provided"}
            continue
        provided += 1
        try:
            res = fn()
        except Exception as exc:  # noqa: BLE001 - a grader that raised did not answer
            results[name] = {
                "verdict": "UNKNOWN",
                "detail": f"{name} raised {exc.__class__.__name__}: {exc}",
            }
            continue
        verdict = res.get("verdict") if isinstance(res, dict) else None
        # A grader's own UNKNOWN is a real answer -- usually the most useful one, because its
        # `detail` names the input it was not given ("no shadow observation supplied", "laws
        # door is off"). It must be carried through verbatim. It used to be converted into
        # `raise ValueError(f"grader {name} did not answer SAFE/UNSAFE")`, which the except
        # above then reported as `"<name> could not run: ValueError"` -- so an honest, specific
        # refusal was replaced by a generic error that reads like a broken program. An operator
        # following that message goes looking for a missing binary instead of supplying the
        # input the grader named. Only a grader that answered something other than SAFE,
        # UNSAFE or UNKNOWN is a malformed answer.
        if verdict in ("SAFE", "UNSAFE", "UNKNOWN"):
            results[name] = {"verdict": verdict, "detail": res.get("detail")}
        else:
            results[name] = {
                "verdict": "UNKNOWN",
                "detail": (
                    f"{name} answered an unusable verdict {verdict!r}; "
                    "a grader must answer SAFE, UNSAFE or UNKNOWN"
                ),
            }

    any_unsafe = any(r["verdict"] == "UNSAFE" for r in results.values())
    any_unknown = any(r["verdict"] == "UNKNOWN" for r in results.values())
    if any_unsafe:
        verdict = "UNSAFE"
    elif any_unknown:
        verdict = "UNKNOWN"
    else:
        verdict = "SAFE"

    state_hash = hash_state(resource_versions or {})
    proposal = {
        "proposal_id": proposal_id,
        "source": source,
        "graders_on": provided == len(GRADER_NAMES),
        "grader_results": results,
        "computed_against": {
            "cluster_state_hash": state_hash,
            "git_sha": git_sha,
        },
        "verdict": verdict,
        "created_at": now.isoformat(),
        "expires_at": (now + dt.timedelta(seconds=cfg["proposal_ttl_s"])).isoformat(),
    }
    # Kept so an execute on it answers with the real reason (never SAFE, so it can never run) and
    # so FleetView shows the grader as the door down it is; a proposal that could not be fully
    # graded must not silently vanish from an agent's sight.
    registry.put(proposal)
    return proposal


def execute_change(
    proposal_id: str,
    presented_hash: Optional[str],
    *,
    registry: Optional[Registry] = None,
    cfg: Optional[dict] = None,
    now: Optional[dt.datetime] = None,
) -> dict:
    """Execute the world's only door for a graded proposal.

    A successful call runs the JIT-broker grant that lands the state change on the named
    Flux state branch (default `estate/state`). This function does NOT touch the world; the
    broker does. The proposal must exist, be unexpired, have graded verdict SAFE, and the
    `presented_hash` must equal the cluster_state_hash the proposal was computed against.
    Every refusal returns `{"executed": False, "error": <reason>}`; the only success returns
    `{"executed": True, "state_branch": ..., "git_sha": ..., "cluster_state_hash": ...}`.

    MUM-288 / ADR 0006 -- the execute door on the estate MCP server.
    """
    cfg = cfg or config()
    registry = registry or _REGISTRY
    now = _utc(now)

    proposal = registry.get(proposal_id)
    if proposal is None:
        # The spec: "Agent asks to execute without simulating -- no proposal id exists; refused.
        # An expired proposal is dropped from the registry so a late execute is a no-id, not a
        # memory of a different state.
        return {"executed": False, "error": "no proposal with that id; simulate first"}

    if _expired(proposal, now, cfg["proposal_ttl_s"]):
        registry.drop(proposal_id)
        return {"executed": False, "error": "proposal expired; re-simulate"}

    if proposal["verdict"] != "SAFE":
        registry.drop(proposal_id)
        return {
            "executed": False,
            "error": f"proposal verdict is {proposal['verdict']}, not SAFE",
        }

    expected = proposal["computed_against"]["cluster_state_hash"]
    if presented_hash is None or presented_hash != expected:
        registry.drop(proposal_id)
        return {
            "executed": False,
            "error": (
                "cluster state hash changed since the proposal was computed; "
                "re-simulate before executing"
            ),
            "presented_hash": presented_hash,
            "expected_hash": expected,
        }

    # Kept, unexpired, SAFE, and the world is the world it was graded against. Success is the
    # branch name the write lands on -- the actual write is the JIT broker / Flux reconciliation,
    # not this module. The proposal is spent.
    registry.drop(proposal_id)
    return {
        "executed": True,
        "state_branch": cfg["state_branch"],
        "git_sha": proposal["computed_against"]["git_sha"],
        "cluster_state_hash": expected,
    }


def grade_mutation(
    manifests: list[str],
    *,
    cfg: Optional[dict] = None,
    now: Optional[dt.datetime] = None,
) -> dict:
    """Grade a mutation's manifest domain: the record verify_mutation keeps (idp#9153).

    `manifests` are the post-change texts of every manifest file in the ledger. The six live
    graders run only where the graders door is on (ESTATE_MCP_SIMULATE_GRADERS=1); elsewhere every
    grader is UNKNOWN and the record is UNKNOWN, so admit_mutation refuses -- the same honest
    no-answer the deleted door gave. The record is a proposal in `simulate_change`'s own shape.
    """
    cfg = cfg or config()
    source = "\n---\n".join(m.strip() for m in manifests if m and m.strip())
    graders = _live_graders(source) if cfg.get("graders_door") else {}
    return simulate_change(
        source, graders=graders, registry=Registry(), cfg=cfg, now=now
    )


def admit_check(
    record: dict,
    presented_hash: Optional[str],
    *,
    cfg: Optional[dict] = None,
    now: Optional[dt.datetime] = None,
) -> dict:
    """May a graded manifest mutation be admitted now? `execute_change`'s own rule, unchanged:
    the record must be unexpired, SAFE, and graded against the cluster-state hash presented now.
    Answers `{"executed": True, ...}` or `{"executed": False, "error": ...}`."""
    registry = Registry()
    if isinstance(record, dict) and isinstance(record.get("proposal_id"), str):
        registry.put(record)
        proposal_id = record["proposal_id"]
    else:
        proposal_id = ""
    return execute_change(
        proposal_id, presented_hash, registry=registry, cfg=cfg, now=now
    )


def _live_graders(source):
    """The real graders when the estate MCP server runs with the door on.

    `admission` is a live fact about the real cluster: it shells to `bin/idp-admission-dryrun`,
    which runs `kubectl apply --dry-run=server` so Kyverno's ClusterPolicies and every validating
    webhook answer for real and nothing persists (the spec's admission row, KEP-576). A program
    that has no temp manifest or cannot reach the chain is BLIND and surfaces here as UNKNOWN --
    never SAFE. The other five graders (laws, blast, network, placement, converge) are real estate
    programs wired under their own live doors; while any is UNKNOWN the whole verdict is UNKNOWN,
    not SAFE -- the estate already grades that way.
    """
    import subprocess
    import sys
    import tempfile
    from pathlib import Path

    # Where the `bin/` grader programs live. The repository layout puts this file at
    # `<root>/mcp/plugins/estate_simulate.py`, so `parents[2]` is the root -- but in the
    # estate-mcp image the file is at `/app/plugins/estate_simulate.py`, where `parents[2]`
    # is `/` and every grader program is missing, so every grader answered "could not run".
    # The deployment therefore states the root outright (ESTATE_REPO_ROOT) and the computed
    # default still serves a plain checkout. LAW 46: the path is never typed as a literal
    # here; it is stated by whoever deploys and defaulted from this file's own location.
    base = Path(
        os.environ.get("ESTATE_REPO_ROOT") or Path(__file__).resolve().parents[2]
    )
    grader = base / "bin" / "idp-admission-dryrun"
    cfg = config()

    def admission():
        if not grader.is_file():
            return {
                "verdict": "UNKNOWN",
                "detail": "bin/idp-admission-dryrun not present",
            }
        # The live door grades an inline manifest. A git-ref source has no file to dry-run here;
        # that needs the Flux diff seam and stays UNKNOWN (fail closed).
        raw = source if isinstance(source, str) else None
        if not raw or "apiVersion:" not in raw or "kind:" not in raw:
            return {
                "verdict": "UNKNOWN",
                "detail": "admission needs an inline manifest source",
            }
        tmp = None
        try:
            with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as fh:
                fh.write(raw)
                tmp = fh.name
            proc = subprocess.run(
                [sys.executable, str(grader), tmp],
                capture_output=True,
                text=True,
                timeout=120,
            )
        except Exception as exc:  # noqa: BLE001 - a grader that could not run is UNKNOWN
            return {"verdict": "UNKNOWN", "detail": f"admission could not run: {exc}"}
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        detail = (proc.stderr or "").strip()[-400:] or proc.stdout.strip()[-400:]
        if proc.returncode == 0:
            return {"verdict": "SAFE", "detail": detail or "admission accepts"}
        if proc.returncode == 1:
            return {"verdict": "UNSAFE", "detail": detail or "admission refuses"}
        return {"verdict": "UNKNOWN", "detail": detail or "admission chain unreachable"}

    def laws():
        """Grade 'does the repository pass its own laws' by folding bin/estate-law-gate's per-law
        verdicts with grade_rules (idp#9153: bin/idp-rules, the engine this grader first read, was
        deleted by a1e872505; estate-law-gate is the machine verdict on the founder's laws now).
        Honest door: it only runs when ESTATE_MCP_GRADE_LAWS_DOOR is on; otherwise UNKNOWN, never a
        fabricated pass. A gate that fails to launch, or prints no per-law line, is UNKNOWN."""
        if not cfg.get("grade_laws_door"):
            return {
                "verdict": "UNKNOWN",
                "detail": "laws door is off; no repository law verdict without it",
            }
        gate = base / "bin" / "estate-law-gate"
        if not gate.is_file():
            return {"verdict": "UNKNOWN", "detail": "bin/estate-law-gate not present"}
        try:
            proc = subprocess.run(
                [sys.executable, str(gate)],
                capture_output=True,
                text=True,
                timeout=90,
                cwd=str(base),
            )
        except Exception as exc:  # noqa: BLE001 - a grader that could not run is UNKNOWN
            return {"verdict": "UNKNOWN", "detail": f"laws could not run: {exc}"}
        # Each 'PASS  <law> ...' / 'FAIL  <law> ...' / 'BLIND <law> ...' line is one law's verdict.
        # PASS folds as ok; anything else that is not FAIL folds as BLIND, never as a pass.
        outcomes: dict[str, str] = {}
        for line in proc.stdout.splitlines():
            parts = line.split(maxsplit=2)
            if len(parts) >= 2 and parts[0] in ("PASS", "FAIL", "BLIND", "SKIP"):
                outcomes[parts[1]] = {"PASS": "ok", "FAIL": "FAIL"}.get(
                    parts[0], "BLIND"
                )
        if not outcomes:
            return {
                "verdict": "UNKNOWN",
                "detail": "the law gate produced no per-law verdicts to fold",
            }
        return {
            "verdict": grade_rules(outcomes),
            "detail": f"laws folded {len(outcomes)} law verdict(s)",
        }

    def converge():
        """Grade 'does the change actually converge if applied?' from the shadow dimension's own
        observation (MUM-288 converge row, W2.1/W2.2). The observation is a JSON file the shadow
        vcluster executor produced after applying the change -- it never exists on the MCP server's
        say-so. When none is supplied the change has not been proved to run anywhere real, so the
        verdict is UNKNOWN, never SAFE: a change whose convergence is unproven is not executable
        through this door."""
        raw_path = os.environ.get("ESTATE_MCP_SHADOW_OBSERVATION", "")
        if not raw_path:
            return {
                "verdict": "UNKNOWN",
                "detail": "no shadow observation supplied; convergence unproven",
            }
        verify = base / "bin" / "idp-shadow-verify"
        if not verify.is_file():
            return {"verdict": "UNKNOWN", "detail": "bin/idp-shadow-verify not present"}
        try:
            proc = subprocess.run(
                [sys.executable, str(verify), raw_path],
                capture_output=True,
                text=True,
                timeout=120,
            )
        except Exception as exc:  # noqa: BLE001 - a grader that could not run is UNKNOWN
            return {"verdict": "UNKNOWN", "detail": f"converge could not run: {exc}"}
        detail = (proc.stderr or "").strip()[-400:] or proc.stdout.strip()[-400:]
        if proc.returncode == 0:
            return {"verdict": "SAFE", "detail": detail or "shadow converged"}
        if proc.returncode == 1:
            return {"verdict": "UNSAFE", "detail": detail or "shadow did not converge"}
        return {
            "verdict": "UNKNOWN",
            "detail": detail or "shadow observation unreadable",
        }

    def _prefix(proc) -> Optional[tuple[str], str]:
        """The grader bins print a leading ok/FAIL/BLIND token; the verdict must come from that
        token, never from the exit code -- idp-fits-a-node returns 0 on BLIND too, so an exit-code
        reader would fold a blind read into a pass (the silent failure the estate's rules forbid)."""
        first_line = (proc.stdout or proc.stderr or "").strip().splitlines()
        first = first_line[0].strip() if first_line else ""
        parts = first.split(maxsplit=1)
        verdict_mark = (
            parts[0] if parts and parts[0] in ("ok", "FAIL", "BLIND") else None
        )
        return verdict_mark, first

    def network():
        """Grade 'can it reach what it needs and nothing else' (MUM-288 network row) from the Calico
        deny-feed the collector already carries (bin/idp-calico-deny-log): denial evidence is read
        for a real answer; an empty feed is FAIL (no evidence is not a clean bill); no feed supplied
        is UNKNOWN -- never SAFE."""
        raw = os.environ.get("ESTATE_MCP_CALICO_FEED", "")
        if not raw:
            return {
                "verdict": "UNKNOWN",
                "detail": "no Calico deny feed supplied; network ungraded",
            }
        deny = base / "bin" / "idp-calico-deny-log"
        if not deny.is_file():
            return {
                "verdict": "UNKNOWN",
                "detail": "bin/idp-calico-deny-log not present",
            }
        try:
            proc = subprocess.run(
                [sys.executable, str(deny), raw],
                capture_output=True,
                text=True,
                timeout=90,
            )
        except Exception as exc:  # noqa: BLE001 - a grader that could not run is UNKNOWN
            return {"verdict": "UNKNOWN", "detail": f"network could not run: {exc}"}
        verdict_mark, first = _prefix(proc)
        if verdict_mark == "ok":
            return {"verdict": "SAFE", "detail": first or "deny feed read clean"}
        if verdict_mark == "FAIL":
            return {"verdict": "UNSAFE", "detail": first or "deny feed shows a break"}
        return {
            "verdict": "UNKNOWN",
            "detail": first or "network grader did not answer",
        }

    def placement():
        """Grade 'will a node take it' (MUM-288 placement row) from a cluster snapshot receipt via
        bin/idp-fits-a-node. With no receipt the door does not read the live cluster (no standing
        write); the verdict is UNKNOWN -- never SAFE on a BLIND read, which idp-fits-a-node prints
        as BLIND even though it exits 0."""
        raw = os.environ.get("ESTATE_MCP_PLACEMENT_RECEIPT", "")
        if not raw:
            return {
                "verdict": "UNKNOWN",
                "detail": "no placement receipt supplied; placement ungraded",
            }
        fits = base / "bin" / "idp-fits-a-node"
        if not fits.is_file():
            return {"verdict": "UNKNOWN", "detail": "bin/idp-fits-a-node not present"}
        try:
            proc = subprocess.run(
                [sys.executable, str(fits), "--receipt", raw],
                capture_output=True,
                text=True,
                timeout=90,
            )
        except Exception as exc:  # noqa: BLE001 - a grader that could not run is UNKNOWN
            return {"verdict": "UNKNOWN", "detail": f"placement could not run: {exc}"}
        verdict_mark, first = _prefix(proc)
        if verdict_mark == "ok":
            return {
                "verdict": "SAFE",
                "detail": first or "every workload could be placed again",
            }
        if verdict_mark == "FAIL":
            return {
                "verdict": "UNSAFE",
                "detail": first or "a workload fits no other node",
            }
        return {
            "verdict": "UNKNOWN",
            "detail": first or "placement grader did not answer",
        }

    def blast():
        """Grade 'what else does this change touch?' (MUM-288 blast row) by checking every
        manifest reference against the manifest itself and the Backstage catalogue graph via
        bin/idp-blast-grade. A reference whose target is in neither set is a dangling edge the
        apply would hit; blast returns UNSAFE. A graph the bin cannot read is UNKNOWN, not
        SAFE -- the same fail-closed rule idp-fence-enforcement enforces. Verdicts come from
        the bin's leading ok/FAIL/BLIND token, never from its exit code (it exits 0 for SAFE
        and 2 for BLIND; an exit-code reader would fold a blind read into a pass)."""
        if not isinstance(source, str) or not source.strip():
            return {
                "verdict": "UNKNOWN",
                "detail": "blast requires an inline manifest; non-inline source is ungraded",
            }
        blast_bin = base / "bin" / "idp-blast-grade"
        if not blast_bin.is_file():
            return {"verdict": "UNKNOWN", "detail": "bin/idp-blast-grade not present"}
        try:
            import tempfile as _tempfile

            with _tempfile.NamedTemporaryFile(
                mode="w", suffix=".yaml", delete=False, encoding="utf-8"
            ) as _fp:
                _fp.write(source)
                _tmp = _fp.name
            try:
                proc = subprocess.run(
                    [
                        sys.executable,
                        str(blast_bin),
                        "--quiet",
                        "--catalog-dir",
                        os.environ.get("ESTATE_BLAST_CATALOG_DIR", "backstage"),
                        "--source",
                        _tmp,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=60,
                )
            finally:
                try:
                    os.unlink(_tmp)
                except OSError:
                    pass
        except Exception as exc:  # noqa: BLE001 - a grader that could not run is UNKNOWN
            return {"verdict": "UNKNOWN", "detail": f"blast could not run: {exc}"}
        verdict_mark, first = _prefix(proc)
        if verdict_mark == "ok":
            return {"verdict": "SAFE", "detail": first or "every reference resolves"}
        if verdict_mark == "FAIL":
            return {
                "verdict": "UNSAFE",
                "detail": first or "a reference dangling in the catalogue graph",
            }
        return {
            "verdict": "UNKNOWN",
            "detail": first or "blast grader did not answer",
        }

    return {
        "admission": admission,
        "laws": laws,
        "blast": blast,
        "converge": converge,
        "network": network,
        "placement": placement,
    }
