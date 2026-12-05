"""LIGHTSPEED: the shadow-mode control plane that is to replace Greenlane v1 (idp#8986, #8455).

Ported from the control plane Kimi pasted on 2026-12-01 (the pasted bytes hash to
4ad1f0a898b8, not the digest Kimi stated). It is a decision model over SQLite: it holds
intents, candidates, certificates and settlements, and it refuses. It does not push a ref,
read a check, or move main; the GitHub transport is a later change. Until then it runs beside
greenlane/engine.py so the two can be compared decision for decision.

Changes from the pasted source, each with a falsifier in tests/test_greenlane_lightspeed.py:
  * a stale base is refused always. The pasted `allow_fast_rebase_disjoint=True` default
    skipped the check and never tested disjointness.
  * no secret has a default and the module cannot mint a founder seal. The verifier key and
    the seal check are injected; the pasted class minted seals with the key it verified with.
  * the certificate is checked against the verifier id stored at verification, not one the
    promoter supplies.
  * a verifier that raises fails its candidates closed instead of leaving them VERIFYING, and
    a self-verification refusal changes no row.

Exit contract: 0 admit/ok, 1 PolicyRefusal, 2 SystemBlind, 3 gate crash.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import sqlite3
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any

# The floor, in parity with platform/lightspeed-promoter/src/core.ts (idp#8986, 2026-12-04):
# .github/ (workflows and the actions they run), every bin/ gate, Lightspeed's own source,
# the estate governance and cage. Configuration may add prefixes, never remove one.
GUARDED_PREFIXES = (
    ".github/",
    "policy/",
    "bin/",
    "platform/lifeboat/",
    "rulesets/",
    "platform/lightspeed-promoter/",
    "platform/estate/governance/",
    "cage/",
)
GUARDED_EXACT = frozenset({"AGENTS.md", "GENESIS_SPORE.dna"})
MUTABLE_RUNTIME_PATHS = frozenset({"docs/scheduling/CLOCKS.md"})
FORBIDDEN_TOKENS = (
    "~/.estate",
    "/var/lib/estate",
    "127.0.0.1:8799",
    "127.0.0.1:4200",
    "fly.io",
    "flyctl",
)
HARDCODED_TMP_RE = re.compile(r"(?<![A-Za-z0-9_])(?:/private)?/tmp/[A-Za-z0-9._-]+")
PINNED_TOOLCHAIN_SHA256 = (
    "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
)

SealCheck = Callable[[str, str, str, str], bool]


class PolicyRefusal(Exception):
    """Exit 1: a deterministic denial carrying its code and the admissible route."""

    def __init__(self, code: str, detail: str, admissible_route: str):
        self.code = code
        self.detail = detail
        self.admissible_route = admissible_route
        super().__init__(f"{code}: {detail} | admissible_route={admissible_route}")


class SystemBlind(Exception):
    """Exit 2: evidence missing or observer unreachable; never reads as green."""

    def __init__(self, code: str, detail: str):
        self.code = code
        self.detail = detail
        super().__init__(f"BLIND[{code}]: {detail}")


def _sha256_obj(obj: Any) -> str:
    blob = json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()


def sign_hmac(key: bytes, payload: dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    return hmac.new(key, canonical, hashlib.sha256).hexdigest()


def verify_supervisor_nonblocking(
    *,
    initial_state: str,
    marked_states: set[str],
    transitions: dict[str, list[tuple[str, str, bool]]],
) -> dict[str, Any]:
    """Ramadge-Wonham: every reachable state keeps an enabled path to a marked state."""
    reachable: set[str] = {initial_state}
    queue = [initial_state]
    reverse_graph: dict[str, list[str]] = {}
    while queue:
        cur = queue.pop(0)
        for _evt, nxt, enabled in transitions.get(cur, []):
            if not enabled:
                continue
            reverse_graph.setdefault(nxt, []).append(cur)
            if nxt not in reachable:
                reachable.add(nxt)
                queue.append(nxt)

    coreachable: set[str] = {s for s in marked_states if s in reachable}
    back = list(coreachable)
    while back:
        cur = back.pop(0)
        for prev in reverse_graph.get(cur, []):
            if prev not in coreachable:
                coreachable.add(prev)
                back.append(prev)

    blocking = sorted(reachable - coreachable)
    if blocking:
        raise PolicyRefusal(
            "FC_SUPERVISOR_BLOCKING_DEADLOCK",
            f"reachable blocking state(s) {blocking} cannot reach {sorted(marked_states)}",
            "Add an enabled recovery transition or withdraw the conflicting guard",
        )
    return {
        "nonblocking": True,
        "reachable_count": len(reachable),
        "coreachable_count": len(coreachable),
        "blocking_states": [],
    }


@dataclass(frozen=True)
class EstateStateVector:
    red_main_checks: int = 0
    pending_queue: int = 0
    unverified_obligations: int = 0
    runtime_drift_count: int = 0
    stagnant_obligations: int = 0

    def lyapunov_error(self) -> float:
        return (
            100.0 * self.red_main_checks
            + 1.0 * self.pending_queue
            + 5.0 * self.unverified_obligations
            + 20.0 * self.runtime_drift_count
            + 10.0 * self.stagnant_obligations
        )


_SCHEMA = """
CREATE TABLE IF NOT EXISTS control_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    main_sha TEXT NOT NULL,
    last_known_good_sha TEXT NOT NULL,
    main_red_checks INTEGER NOT NULL DEFAULT 0,
    state_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS intents (
    intent_id TEXT PRIMARY KEY,
    spec_sha256 TEXT NOT NULL,
    acceptance_criteria_json TEXT NOT NULL,
    owner_role TEXT NOT NULL,
    escrow_ceiling_minor INTEGER NOT NULL,
    escrow_reserved_minor INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    last_progress_ts INTEGER NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_causal_basis TEXT NOT NULL,
    created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS untrusted_drafts (
    draft_id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    snapshot_sha256 TEXT NOT NULL,
    files_json TEXT NOT NULL,
    created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS candidates (
    candidate_id TEXT PRIMARY KEY,
    idempotency_key TEXT UNIQUE NOT NULL,
    intent_id TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    base_main_sha TEXT NOT NULL,
    tree_sha TEXT NOT NULL,
    paths_json TEXT NOT NULL,
    files_json TEXT NOT NULL,
    guarded INTEGER NOT NULL,
    is_recovery INTEGER NOT NULL,
    reduces_main_error INTEGER NOT NULL,
    state TEXT NOT NULL,
    admitted_ts REAL NOT NULL,
    dispatched_ts REAL,
    verified_ts REAL,
    promoted_ts REAL,
    verifier_id TEXT,
    cert_sig TEXT,
    previous_main_sha TEXT,
    commit_sha TEXT,
    failure_reason TEXT
);
CREATE TABLE IF NOT EXISTS burned_founder_seals (
    nonce TEXT PRIMARY KEY,
    candidate_id TEXT NOT NULL,
    tree_sha TEXT NOT NULL,
    burned_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_rollouts (
    rollout_id TEXT PRIMARY KEY,
    commit_sha TEXT NOT NULL,
    artifact_digest TEXT NOT NULL,
    service_name TEXT NOT NULL,
    state TEXT NOT NULL,
    slo_alarm TEXT,
    witnesses_json TEXT NOT NULL DEFAULT '[]',
    operational_yield INTEGER NOT NULL DEFAULT 0,
    updated_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tick_ledger (
    tick_id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    scheduled_ts INTEGER NOT NULL,
    executed_ts INTEGER,
    status TEXT NOT NULL,
    witnesses_json TEXT NOT NULL DEFAULT '[]'
);
"""


class LightspeedControlPlane:
    """Single-writer durable control plane (SQLite WAL; D1-compatible schema)."""

    def __init__(
        self,
        db_path: str,
        *,
        initial_main_sha: str,
        verifier_key: bytes,
        seal_check: SealCheck,
        queue_cap: int = 1200,
        max_parallel_verifiers: int = 16,
    ):
        if not verifier_key:
            raise SystemBlind("NO_VERIFIER_KEY", "a verifier key must be injected")
        self.db_path = db_path
        self._lock = threading.RLock()
        self._verifier_key = verifier_key
        self._seal_check = seal_check
        self.queue_cap = queue_cap
        self.max_parallel_verifiers = max_parallel_verifiers

        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.execute("PRAGMA synchronous=NORMAL;")
        self._init_schema(initial_main_sha)

    def _init_schema(self, initial_main_sha: str) -> None:
        with self._lock:
            self.conn.executescript(_SCHEMA)
            row = self.conn.execute("SELECT id FROM control_state WHERE id = 1")
            if row.fetchone() is None:
                self.conn.execute(
                    "INSERT INTO control_state(id, main_sha, last_known_good_sha,"
                    " main_red_checks, state_seq) VALUES (1, ?, ?, 0, 1)",
                    (initial_main_sha, initial_main_sha),
                )
            self.conn.commit()

    def close(self) -> None:
        with self._lock:
            self.conn.close()

    def get_state(self) -> dict[str, Any]:
        with self._lock:
            st = dict(
                self.conn.execute("SELECT * FROM control_state WHERE id = 1").fetchone()
            )
            pending = self.conn.execute(
                "SELECT COUNT(*) FROM candidates"
                " WHERE state IN ('ADMITTED', 'VERIFYING', 'VERIFIED')"
            ).fetchone()[0]
            st["pending_candidates"] = int(pending)
            return st

    def set_main_red_checks(self, count: int) -> None:
        """Record the red-check count observed on main (the shadow observer feeds this)."""
        with self._lock:
            self.conn.execute(
                "UPDATE control_state SET main_red_checks = ? WHERE id = 1", (count,)
            )
            self.conn.commit()

    def _bump_seq(self) -> int:
        self.conn.execute(
            "UPDATE control_state SET state_seq = state_seq + 1 WHERE id = 1"
        )
        row = self.conn.execute("SELECT state_seq FROM control_state WHERE id = 1")
        return int(row.fetchone()[0])

    def register_intent(
        self,
        *,
        intent_id: str,
        acceptance_criteria: list[str],
        owner_role: str,
        escrow_ceiling_minor: int = 10000,
        now: int | None = None,
    ) -> dict[str, Any]:
        if not intent_id or not acceptance_criteria:
            raise PolicyRefusal(
                "FC_MISSING_SPEC_OR_CRITERIA",
                "Intent requires intent_id and acceptance_criteria",
                "Register spec before implementation",
            )
        ts = int(now if now is not None else time.time())
        spec_sha = _sha256_obj(
            {"intent_id": intent_id, "criteria": acceptance_criteria}
        )
        with self._lock:
            existing = self.conn.execute(
                "SELECT * FROM intents WHERE intent_id = ?", (intent_id,)
            ).fetchone()
            if existing is not None:
                return dict(existing)
            self.conn.execute(
                "INSERT INTO intents(intent_id, spec_sha256, acceptance_criteria_json,"
                " owner_role, escrow_ceiling_minor, escrow_reserved_minor, state,"
                " evidence_hash, last_progress_ts, retry_count, last_causal_basis,"
                " created_ts) VALUES (?, ?, ?, ?, ?, 0, 'OPEN', ?, ?, 0,"
                " 'INITIAL_SPEC', ?)",
                (
                    intent_id,
                    spec_sha,
                    json.dumps(acceptance_criteria),
                    owner_role,
                    escrow_ceiling_minor,
                    spec_sha,
                    ts,
                    ts,
                ),
            )
            self._bump_seq()
            self.conn.commit()
        return {"intent_id": intent_id, "spec_sha256": spec_sha, "state": "OPEN"}

    def save_untrusted_draft(
        self,
        *,
        intent_id: str,
        producer_id: str,
        files: dict[str, str],
        now: int | None = None,
    ) -> dict[str, Any]:
        """Hold unfinished source in custody; it cannot enter the queue except through admit."""
        ts = int(now if now is not None else time.time())
        snap_sha = _sha256_obj(files)
        draft_id = f"draft-{intent_id}-{snap_sha[:12]}"
        with self._lock:
            known = self.conn.execute(
                "SELECT intent_id FROM intents WHERE intent_id = ?", (intent_id,)
            ).fetchone()
            if known is None:
                raise PolicyRefusal(
                    "FC_UNKNOWN_INTENT",
                    f"Intent '{intent_id}' not registered",
                    "Call register_intent first",
                )
            self.conn.execute(
                "INSERT OR REPLACE INTO untrusted_drafts(draft_id, intent_id, producer_id,"
                " snapshot_sha256, files_json, created_ts) VALUES (?, ?, ?, ?, ?, ?)",
                (
                    draft_id,
                    intent_id,
                    producer_id,
                    snap_sha,
                    json.dumps(files, sort_keys=True),
                    ts,
                ),
            )
            self.conn.commit()
        return {
            "draft_id": draft_id,
            "intent_id": intent_id,
            "snapshot_sha256": snap_sha,
            "custody": "UNTRUSTED_DRAFT_ONLY",
        }

    def resume_draft(self, *, intent_id: str, new_producer_id: str) -> dict[str, Any]:
        """Hand the exact draft bytes to a successor worker."""
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM untrusted_drafts WHERE intent_id = ?"
                " ORDER BY created_ts DESC, rowid DESC LIMIT 1",
                (intent_id,),
            ).fetchone()
            if row is None:
                raise PolicyRefusal(
                    "FC_NO_DRAFT_FOUND",
                    f"No untrusted draft found for '{intent_id}'",
                    "Create draft first",
                )
            return {
                "draft_id": row["draft_id"],
                "intent_id": intent_id,
                "previous_producer": row["producer_id"],
                "resumed_by": new_producer_id,
                "snapshot_sha256": row["snapshot_sha256"],
                "files": json.loads(row["files_json"]),
            }

    @staticmethod
    def is_guarded_path(path: str) -> bool:
        """Parity with core.ts isGuardedPath: one canonical spelling, and a path that cannot be
        normalised (absolute, `..`, backslash, NUL) is guarded -- unknown input is never a pass.
        """
        if (
            not isinstance(path, str)
            or not path
            or path.startswith("/")
            or "\\" in path
            or "\0" in path
        ):
            return True
        parts = [s for s in path.split("/") if s not in ("", ".")]
        if not parts or ".." in parts:
            return True
        canon = "/".join(parts)
        return canon in GUARDED_EXACT or any(
            canon.startswith(p) for p in GUARDED_PREFIXES
        )

    def admit_candidate(
        self,
        *,
        idempotency_key: str,
        intent_id: str,
        producer_id: str,
        actor_class: str,
        base_main_sha: str,
        files: dict[str, str],
        precommit_tests_passed: bool,
        shipping_contract: str,
        escrow_cost_minor: int = 1,
        is_recovery: bool = False,
        reduces_main_error: bool = False,
    ) -> dict[str, Any]:
        """Receiving boundary: pre-commit proof, hygiene, escrow and backpressure."""
        t0 = time.perf_counter()

        if not precommit_tests_passed:
            raise PolicyRefusal(
                "FC_PRECOMMIT_UNVERIFIED",
                "Stage 05 pre-commit acceptance criteria not passed",
                "Pass pre-commit tests or save to untrusted_drafts",
            )
        if not shipping_contract or not shipping_contract.strip():
            raise PolicyRefusal(
                "FC_MISSING_SHIPPING_CONTRACT",
                "Stage 06 shipping contract is mandatory",
                "Attach executable SHIP-CONTRACT",
            )
        if not files:
            raise PolicyRefusal(
                "FC_EMPTY_CANDIDATE",
                "Candidate must modify at least one file",
                "Provide non-empty files dict",
            )

        paths = sorted(files.keys())
        guarded = any(self.is_guarded_path(p) for p in paths)

        for p, content in files.items():
            if p.startswith("/") or ".." in p:
                raise PolicyRefusal(
                    "FC_PATH_TRAVERSAL",
                    f"Illegal path '{p}'",
                    "Use repo-relative paths only",
                )
            if p in MUTABLE_RUNTIME_PATHS and not is_recovery:
                raise PolicyRefusal(
                    "FC_MUTABLE_STATE_IN_GIT",
                    f"Mutable runtime path '{p}' cannot be modified by routine PR",
                    "Store runtime telemetry outside git",
                )
            low_p, low_c = p.lower(), content.lower()
            for tok in FORBIDDEN_TOKENS:
                if tok in low_p or tok in low_c:
                    raise PolicyRefusal(
                        "FC_ZONE_A_OR_TOMBSTONE_TOKEN",
                        f"Forbidden token '{tok}' in '{p}'",
                        "Remove Zone A/retired reference",
                    )
            if HARDCODED_TMP_RE.search(p) or HARDCODED_TMP_RE.search(content):
                raise PolicyRefusal(
                    "FC_AMBIENT_TMP_ESCAPE",
                    f"Hardcoded /tmp path detected in '{p}'",
                    "Use step-scoped TemporaryDirectory",
                )

        with self._lock:
            existing = self.conn.execute(
                "SELECT * FROM candidates WHERE idempotency_key = ?", (idempotency_key,)
            ).fetchone()
            if existing is not None:
                return {
                    "state": "EXISTS",
                    "candidate_id": existing["candidate_id"],
                    "tree_sha": existing["tree_sha"],
                    "admission_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                }

            intent = self.conn.execute(
                "SELECT * FROM intents WHERE intent_id = ?", (intent_id,)
            ).fetchone()
            if intent is None:
                raise PolicyRefusal(
                    "FC_UNKNOWN_INTENT",
                    f"Intent '{intent_id}' is not registered",
                    "Call register_intent first",
                )
            reserved = int(intent["escrow_reserved_minor"]) + escrow_cost_minor
            if reserved > int(intent["escrow_ceiling_minor"]):
                raise PolicyRefusal(
                    "FC_ESCROW_CEILING_EXCEEDED",
                    "Atomic escrow ceiling exceeded",
                    "Raise the bounded ceiling under the founder seal",
                )

            st = self.conn.execute(
                "SELECT * FROM control_state WHERE id = 1"
            ).fetchone()
            active_q = int(
                self.conn.execute(
                    "SELECT COUNT(*) FROM candidates WHERE state IN ('ADMITTED', 'VERIFYING')"
                ).fetchone()[0]
            )
            if int(st["main_red_checks"]) > 0 and not (
                is_recovery and reduces_main_error
            ):
                raise PolicyRefusal(
                    "FC_RED_MAIN_NON_RECOVERY_THROTTLED",
                    f"main has {st['main_red_checks']} red check(s); only recovery candidates",
                    "Submit with is_recovery=True and reduces_main_error=True",
                )
            if active_q >= self.queue_cap and not is_recovery:
                raise PolicyRefusal(
                    "FC_LYAPUNOV_BACKPRESSURE_FULL",
                    f"Queue depth {active_q} >= cap {self.queue_cap}",
                    "Wait for the queue-drain event (no polling)",
                )

            tree_sha = _sha256_obj({"base": base_main_sha, "files": files})[:16]
            cand_id = f"cand-{tree_sha}-{self._bump_seq()}"
            now_f = time.time()
            self.conn.execute(
                "UPDATE intents SET escrow_reserved_minor = escrow_reserved_minor + ?,"
                " last_progress_ts = ? WHERE intent_id = ?",
                (escrow_cost_minor, int(now_f), intent_id),
            )
            self.conn.execute(
                "INSERT INTO candidates(candidate_id, idempotency_key, intent_id,"
                " producer_id, base_main_sha, tree_sha, paths_json, files_json, guarded,"
                " is_recovery, reduces_main_error, state, admitted_ts)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?)",
                (
                    cand_id,
                    idempotency_key,
                    intent_id,
                    producer_id,
                    base_main_sha,
                    tree_sha,
                    json.dumps(paths),
                    json.dumps(files, sort_keys=True),
                    1 if guarded else 0,
                    1 if is_recovery else 0,
                    1 if reduces_main_error else 0,
                    now_f,
                ),
            )
            self.conn.commit()

        return {
            "state": "ADMITTED",
            "candidate_id": cand_id,
            "tree_sha": tree_sha,
            "guarded": guarded,
            "admission_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        }

    def verify_candidates_parallel(
        self,
        candidate_ids: list[str],
        *,
        verifier_id: str,
        toolchain_image_sha256: str,
        network_isolated: bool,
        credentials_mounted: bool,
        test_oracle: Callable[[dict[str, str]], bool],
    ) -> dict[str, Any]:
        """Verify disjoint path shards in parallel; bisect a failing batch; sign certificates."""
        if toolchain_image_sha256 != PINNED_TOOLCHAIN_SHA256:
            raise PolicyRefusal(
                "FC_UNPINNED_TOOLCHAIN",
                f"Toolchain digest '{toolchain_image_sha256}' != pinned",
                "Use the immutable build container",
            )
        if not network_isolated or credentials_mounted:
            raise PolicyRefusal(
                "FC_NON_HERMETIC_VERIFIER",
                "Verifier must be networkless and credentialless",
                "Disable network egress and strip credentials",
            )

        loaded: list[tuple[dict[str, Any], float]] = []
        with self._lock:
            live_main = self.conn.execute(
                "SELECT main_sha FROM control_state WHERE id = 1"
            ).fetchone()["main_sha"]
            rows = []
            for cid in candidate_ids:
                row = self.conn.execute(
                    "SELECT * FROM candidates WHERE candidate_id = ?", (cid,)
                ).fetchone()
                if row is None:
                    continue  # #8936: a missing candidate tip is skipped, never a crash
                if row["producer_id"] == verifier_id:
                    raise PolicyRefusal(
                        "FC_SELF_VERIFICATION_FORBIDDEN",
                        f"Writer '{verifier_id}' cannot verify '{cid}'",
                        "Route to an independent verifier",
                    )
                rows.append(row)
            for row in rows:
                dispatch_ts = time.time()
                self.conn.execute(
                    "UPDATE candidates SET state = 'VERIFYING', dispatched_ts = ?"
                    " WHERE candidate_id = ?",
                    (dispatch_ts, row["candidate_id"]),
                )
                loaded.append((dict(row), dispatch_ts))
            self.conn.commit()

        shards: list[list[tuple[dict[str, Any], float]]] = []
        shard_paths: list[set[str]] = []
        for item in loaded:
            cpaths = set(json.loads(item[0]["paths_json"]))
            for idx, sp in enumerate(shard_paths):
                if sp & cpaths:
                    shards[idx].append(item)
                    sp |= cpaths
                    break
            else:
                shards.append([item])
                shard_paths.append(set(cpaths))

        def _verify_shard(
            shard_items: list[tuple[dict[str, Any], float]],
        ) -> tuple[list[tuple[str, str, float]], list[tuple[str, str]]]:
            passed: list[tuple[str, str, float]] = []
            failed: list[tuple[str, str]] = []

            def _run_batch(batch: list[tuple[dict[str, Any], float]]) -> None:
                if not batch:
                    return
                merged: dict[str, str] = {}
                conflict = False
                for cand, _dts in batch:
                    for path, body in json.loads(cand["files_json"]).items():
                        # Two candidates writing one path differently cannot be tested as one
                        # tree: the pasted merge kept the last writer's bytes and certified
                        # every candidate. Split the batch so each tree is tested as written.
                        if merged.get(path, body) != body:
                            conflict = True
                        merged[path] = body
                if conflict:
                    mid = len(batch) // 2
                    _run_batch(batch[:mid])
                    _run_batch(batch[mid:])
                    return
                try:
                    ok = bool(test_oracle(merged))
                except Exception as exc:  # fail closed: a crashed oracle is a failure
                    for cand, _dts in batch:
                        failed.append(
                            (cand["candidate_id"], f"ORACLE_CRASH:{type(exc).__name__}")
                        )
                    return
                if ok:
                    vts = time.time()
                    for cand, _dts in batch:
                        cert = {
                            "candidate_id": cand["candidate_id"],
                            "base_main_sha": cand["base_main_sha"],
                            "tree_sha": cand["tree_sha"],
                            "toolchain": toolchain_image_sha256,
                            "verifier_id": verifier_id,
                        }
                        passed.append(
                            (
                                cand["candidate_id"],
                                sign_hmac(self._verifier_key, cert),
                                vts,
                            )
                        )
                elif len(batch) == 1:
                    failed.append((batch[0][0]["candidate_id"], "HERMETIC_TEST_FAILED"))
                else:
                    mid = len(batch) // 2
                    _run_batch(batch[:mid])
                    _run_batch(batch[mid:])

            _run_batch(shard_items)
            return passed, failed

        verified_ids: list[str] = []
        failed_ids: list[str] = []
        workers = min(self.max_parallel_verifiers, max(1, len(shards)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(_verify_shard, sh) for sh in shards]
            for fut in futures:
                p_loc, f_loc = fut.result()
                with self._lock:
                    for cid, sig, vts in p_loc:
                        self.conn.execute(
                            "UPDATE candidates SET state = 'VERIFIED', verified_ts = ?,"
                            " cert_sig = ?, verifier_id = ? WHERE candidate_id = ?",
                            (vts, sig, verifier_id, cid),
                        )
                        verified_ids.append(cid)
                    for cid, reason in f_loc:
                        self.conn.execute(
                            "UPDATE candidates SET state = 'FAILED_VERIFICATION',"
                            " failure_reason = ? WHERE candidate_id = ?",
                            (reason, cid),
                        )
                        failed_ids.append(cid)
                    self.conn.commit()

        latencies = [
            round((dts - float(cand["admitted_ts"])) * 1000.0, 3)
            for cand, dts in loaded
        ]
        return {
            "shards_executed_in_parallel": len(shards),
            "verified_count": len(verified_ids),
            "failed_count": len(failed_ids),
            "verified_ids": verified_ids,
            "failed_ids": failed_ids,
            "dispatch_latencies_ms": latencies,
            "live_main_sha": live_main,
        }

    def promote_candidate(
        self,
        *,
        candidate_id: str,
        promoter_id: str,
        founder_seal: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """CAS promotion: role separation, exact-tree certificate, fresh base, single-use seal."""
        t0 = time.perf_counter()
        with self._lock:
            cand = self.conn.execute(
                "SELECT * FROM candidates WHERE candidate_id = ?", (candidate_id,)
            ).fetchone()
            if cand is None:
                raise PolicyRefusal(
                    "FC_CANDIDATE_NOT_FOUND",
                    f"Unknown candidate '{candidate_id}'",
                    "Submit the candidate via admit_candidate",
                )
            if (
                cand["state"] != "VERIFIED"
                or not cand["cert_sig"]
                or not cand["verifier_id"]
            ):
                raise PolicyRefusal(
                    "FC_UNVERIFIED_PROMOTION_BLOCKED",
                    f"Candidate '{candidate_id}' state is '{cand['state']}'",
                    "Run the hermetic verifier first",
                )
            if promoter_id in (cand["producer_id"], cand["verifier_id"]):
                raise PolicyRefusal(
                    "FC_ROLE_SEPARATION_VIOLATION",
                    "Promoter must be distinct from writer and verifier",
                    "Use the isolated promoter role",
                )

            expected = sign_hmac(
                self._verifier_key,
                {
                    "candidate_id": cand["candidate_id"],
                    "base_main_sha": cand["base_main_sha"],
                    "tree_sha": cand["tree_sha"],
                    "toolchain": PINNED_TOOLCHAIN_SHA256,
                    "verifier_id": cand["verifier_id"],
                },
            )
            if not hmac.compare_digest(expected, cand["cert_sig"]):
                raise PolicyRefusal(
                    "FC_INVALID_EXACT_TREE_CERT",
                    "Exact-tree certificate HMAC verification failed",
                    "Re-verify the candidate",
                )

            st = self.conn.execute(
                "SELECT * FROM control_state WHERE id = 1"
            ).fetchone()
            live_main = st["main_sha"]
            if cand["base_main_sha"] != live_main:
                raise PolicyRefusal(
                    "FC_STALE_BASE_PROMOTION_BLOCKED",
                    f"Candidate base '{cand['base_main_sha']}' != live main '{live_main}'",
                    "Rebase onto the current live main and re-verify",
                )

            if int(cand["guarded"]) == 1:
                self._spend_founder_seal(candidate_id, cand["tree_sha"], founder_seal)

            seq = st["state_seq"]
            new_main = _sha256_obj(
                {"parent": live_main, "tree": cand["tree_sha"], "seq": seq}
            )[:12]
            red_drop = 1 if int(cand["reduces_main_error"]) == 1 else 0
            new_red = max(0, int(st["main_red_checks"]) - red_drop)
            self.conn.execute(
                "UPDATE control_state SET main_sha = ?, last_known_good_sha = ?,"
                " main_red_checks = ?, state_seq = state_seq + 1 WHERE id = 1",
                (new_main, live_main, new_red),
            )
            self.conn.execute(
                "UPDATE candidates SET state = 'PROMOTED', promoted_ts = ?,"
                " previous_main_sha = ?, commit_sha = ? WHERE candidate_id = ?",
                (time.time(), live_main, new_main, candidate_id),
            )
            self.conn.commit()

        return {
            "state": "PROMOTED",
            "candidate_id": candidate_id,
            "previous_main_sha": live_main,
            "new_main_sha": new_main,
            "seal_revoked_immediately": int(cand["guarded"]) == 1,
            "promotion_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        }

    def _spend_founder_seal(
        self, candidate_id: str, tree_sha: str, founder_seal: dict[str, Any] | None
    ) -> None:
        """Check the seal with the injected verifier, then burn its nonce (caller holds the lock)."""
        if not founder_seal:
            raise PolicyRefusal(
                "FC_GUARDED_PATH_REQUIRES_FOUNDER_SEAL",
                f"Candidate '{candidate_id}' touches guarded paths",
                "Obtain a single-use founder seal bound to the exact tree_sha",
            )
        nonce = str(founder_seal.get("nonce", "")).strip()
        if not nonce:
            raise PolicyRefusal(
                "FC_INVALID_FOUNDER_SEAL",
                "Seal missing single-use nonce",
                "Issue a fresh seal",
            )
        burned = self.conn.execute(
            "SELECT nonce FROM burned_founder_seals WHERE nonce = ?", (nonce,)
        ).fetchone()
        if burned is not None:
            raise PolicyRefusal(
                "FC_SEAL_REPLAY_REJECTED",
                f"Founder seal nonce '{nonce}' already consumed",
                "Request a fresh single-use seal",
            )
        sig = str(founder_seal.get("seal_sig", ""))
        if not self._seal_check(candidate_id, tree_sha, nonce, sig):
            raise PolicyRefusal(
                "FC_INVALID_FOUNDER_SEAL_SIG",
                "Founder seal does not match the exact tree_sha",
                "Sign the exact tree_sha",
            )
        self.conn.execute(
            "INSERT INTO burned_founder_seals(nonce, candidate_id, tree_sha, burned_ts)"
            " VALUES (?, ?, ?, ?)",
            (nonce, candidate_id, tree_sha, int(time.time())),
        )

    def auto_revert_culprit_if_main_red(
        self, *, culprit_candidate_id: str, failing_check: str
    ) -> dict[str, Any]:
        """Restore the exact pre-culprit sha when post-submit turns main red."""
        with self._lock:
            st = self.conn.execute(
                "SELECT * FROM control_state WHERE id = 1"
            ).fetchone()
            cand = self.conn.execute(
                "SELECT previous_main_sha FROM candidates WHERE candidate_id = ?",
                (culprit_candidate_id,),
            ).fetchone()
            prev = cand["previous_main_sha"] if cand else None
            restore_sha = prev or st["last_known_good_sha"]
            broken_sha = st["main_sha"]
            self.conn.execute(
                "UPDATE control_state SET main_sha = ?, main_red_checks = 0,"
                " state_seq = state_seq + 1 WHERE id = 1",
                (restore_sha,),
            )
            self.conn.execute(
                "UPDATE candidates SET state = 'REVERTED_CULPRIT', failure_reason = ?"
                " WHERE candidate_id = ?",
                (f"AUTO_REVERTED:{failing_check}", culprit_candidate_id),
            )
            self.conn.commit()
        return {
            "reverted_from_sha": broken_sha,
            "restored_main_sha": restore_sha,
            "culprit": culprit_candidate_id,
        }

    def record_runtime_alarm(
        self, *, rollout_id: str, service_name: str, http_status: int
    ) -> dict[str, Any]:
        """A runtime fault (a 525, say) rolls the rollout back; it never freezes main."""
        with self._lock:
            self.conn.execute(
                "INSERT OR REPLACE INTO runtime_rollouts(rollout_id, commit_sha,"
                " artifact_digest, service_name, state, slo_alarm, operational_yield,"
                " updated_ts) VALUES (?, 'ROLLED_BACK', 'NONE', ?,"
                " 'ROLLED_BACK_ON_SLO_ALARM', ?, 0, ?)",
                (
                    rollout_id,
                    service_name,
                    f"HTTP_{http_status}_RUNTIME_ALARM",
                    int(time.time()),
                ),
            )
            red = self.conn.execute(
                "SELECT main_red_checks FROM control_state WHERE id = 1"
            ).fetchone()["main_red_checks"]
            self.conn.commit()
        return {
            "rollout_id": rollout_id,
            "rollout_state": "ROLLED_BACK_ON_SLO_ALARM",
            "main_frozen": int(red) > 0,
        }

    def settle_with_three_witnesses(
        self,
        *,
        rollout_id: str,
        commit_sha: str,
        artifact_digest: str,
        service_name: str,
        witnesses: list[dict[str, str]],
    ) -> dict[str, Any]:
        """Operational only when 3 witnesses in 3 failure domains saw the exact digest."""
        if len(witnesses) < 3:
            raise PolicyRefusal(
                "FC_INSUFFICIENT_WITNESS_CONVERGENCE",
                f"Only {len(witnesses)} witness(es); 3 required",
                "Collect 3 independent external witnesses",
            )
        domains = {w.get("failure_domain", "").strip() for w in witnesses}
        domains.discard("")
        ids = {w.get("witness_id", "").strip() for w in witnesses}
        ids.discard("")
        if len(domains) < 3 or len(ids) < 3:
            raise PolicyRefusal(
                "FC_WITNESS_SHARED_FAILURE_DOMAIN",
                "Witnesses must have 3 distinct ids across 3 distinct failure domains",
                "Use independent observers",
            )
        for w in witnesses:
            if w.get("observed_digest") != artifact_digest:
                raise PolicyRefusal(
                    "FC_WITNESS_DIGEST_DIVERGENCE",
                    f"Witness '{w.get('witness_id')}' observed a different digest",
                    "Reconcile the deployed artifact",
                )

        with self._lock:
            self.conn.execute(
                "INSERT OR REPLACE INTO runtime_rollouts(rollout_id, commit_sha,"
                " artifact_digest, service_name, state, slo_alarm, witnesses_json,"
                " operational_yield, updated_ts) VALUES (?, ?, ?, ?, 'SETTLED', NULL, ?, 1, ?)",
                (
                    rollout_id,
                    commit_sha,
                    artifact_digest,
                    service_name,
                    json.dumps(witnesses),
                    int(time.time()),
                ),
            )
            self.conn.execute(
                "UPDATE control_state SET last_known_good_sha = ?"
                " WHERE id = 1 AND main_sha = ?",
                (commit_sha, commit_sha),
            )
            self.conn.commit()
        return {
            "rollout_id": rollout_id,
            "operational_yield": 1,
            "converged_domains": sorted(domains),
        }

    def check_stagnation_and_retry(
        self,
        *,
        intent_id: str,
        new_evidence_hash: str,
        new_causal_basis: str,
        now: int,
        stagnation_sec: int = 600,
    ) -> dict[str, Any]:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM intents WHERE intent_id = ?", (intent_id,)
            ).fetchone()
            if row is None:
                raise PolicyRefusal(
                    "FC_UNKNOWN_INTENT",
                    f"Unknown intent '{intent_id}'",
                    "Register intent",
                )
            idle = now - int(row["last_progress_ts"])
            if new_evidence_hash == row["evidence_hash"] and idle >= stagnation_sec:
                raise PolicyRefusal(
                    "FC_STAGNATION_600S_NO_EVIDENCE_DELTA",
                    f"Intent '{intent_id}' stagnant >= {stagnation_sec}s (DA-07)",
                    "Escalate or reassign the worker",
                )
            basis = (new_causal_basis or "").strip()
            if not basis or basis == row["last_causal_basis"]:
                raise PolicyRefusal(
                    "FC_RETRY_NO_NEW_CAUSAL_BASIS",
                    "Retry requires a new causal basis (DA-08)",
                    "Attach a new commit sha or root-cause change",
                )
            self.conn.execute(
                "UPDATE intents SET evidence_hash = ?, last_progress_ts = ?,"
                " retry_count = retry_count + 1, last_causal_basis = ? WHERE intent_id = ?",
                (new_evidence_hash, now, basis, intent_id),
            )
            self.conn.commit()
            return {"intent_id": intent_id, "retry_count": int(row["retry_count"]) + 1}

    def sweep_missed_ticks(
        self, *, now: int, threshold_sec: int = 840, max_sweep_latency_sec: int = 60
    ) -> list[str]:
        """DA-02 by construction: threshold + max sweep latency must stay within 900 s."""
        if threshold_sec + max_sweep_latency_sec > 900:
            raise PolicyRefusal(
                "FC_DA02_BOUND_VIOLATION",
                "threshold + max_sweep_latency exceeds the 900s DA-02 bound",
                "Keep threshold <= 840s and sweep <= 60s",
            )
        with self._lock:
            rows = self.conn.execute(
                "SELECT tick_id FROM tick_ledger"
                " WHERE status = 'SCHEDULED' AND (? - scheduled_ts) > ?",
                (now, threshold_sec),
            ).fetchall()
            missed = [r["tick_id"] for r in rows]
            if missed:
                self.conn.executemany(
                    "UPDATE tick_ledger SET status = 'MISSED' WHERE tick_id = ?",
                    [(m,) for m in missed],
                )
                self.conn.commit()
            return missed
