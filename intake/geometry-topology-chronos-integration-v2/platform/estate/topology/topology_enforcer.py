"""Deterministic Geometry, Topology & Chronos Coordination Enforcer (Zone B)."""

from dataclasses import dataclass, field
import hashlib
import hmac
import json
import re
import sqlite3
import time
from typing import Any, Dict, List, Optional, Tuple


FORBIDDEN_ZONE_A_TOKENS = (
    "127.0.0.1",
    "localhost",
    "~/.estate",
    "/var/lib/estate/estate.db",
    "launchctl",
    "launchagents",
    "launchdaemons",
    "trycloudflare.com",
    "vm.standard.e2.1.micro",
)

TRANSIENT_HTTP_CODES = {400, 401, 429, 502, 503, 504}
OUTBOX_CLASSES = ("DECISION", "ALERT", "RECEIPT")
MAX_OUTBOX_TEXT = 900
MAX_OUTBOX_LINES = 12

_SECRET_RE = re.compile(
    r"(\b\d{6,}:[A-Za-z0-9_-]{30,}\b"
    r"|\bsk-[A-Za-z0-9_-]{16,}"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}"
    r"|\bAKIA[0-9A-Z]{12,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY"
    r"|\bAGE-SECRET-KEY-[A-Z0-9]+"
    r"|(?i:\b(?:token|secret|password|passwd|api[_-]?key)\b)\s*[=:]\s*\S{8,})"
)


class TopologyViolation(Exception):
    """Raised when a ring, plane, zone, escrow, outbox, or capability invariant fails."""


@dataclass(frozen=True)
class CapabilitySet:
    tools: frozenset
    paths: frozenset
    max_spend_minor: int

    def is_subset_of(self, parent: "CapabilitySet") -> bool:
        return (
            self.tools.issubset(parent.tools)
            and self.paths.issubset(parent.paths)
            and self.max_spend_minor <= parent.max_spend_minor
        )


@dataclass
class EscrowLedger:
    ceiling_minor: int
    spent_parent_minor: int = 0
    reserved_children_minor: Dict[str, int] = field(default_factory=dict)
    revocation_epoch: int = 1
    used_nonces: set = field(default_factory=set)

    def reserve_child(
        self, child_id: str, amount_minor: int, nonce: str, expected_epoch: int
    ) -> None:
        if expected_epoch != self.revocation_epoch:
            raise TopologyViolation(
                f"ERR_REVOCATION_EPOCH_MISMATCH: expected {self.revocation_epoch}, got {expected_epoch}"
            )
        if nonce in self.used_nonces:
            raise TopologyViolation(f"ERR_REPLAY_NONCE: {nonce}")
        if amount_minor < 0:
            raise TopologyViolation("ERR_NEGATIVE_ESCROW")
        projected = (
            sum(self.reserved_children_minor.values())
            + self.spent_parent_minor
            + amount_minor
        )
        if projected > self.ceiling_minor:
            raise TopologyViolation(
                f"ERR_ESCROW_EXCEEDED: projected={projected} > ceiling={self.ceiling_minor}"
            )
        self.used_nonces.add(nonce)
        self.reserved_children_minor[child_id] = amount_minor


def check_denning_flow(source_ring: int, target_ring: int) -> bool:
    """Enforce Denning taint isolation: Ring 3 private sanctum never flows to Rings 0..2."""
    if source_ring == 3 and target_ring in (0, 1, 2):
        raise TopologyViolation(
            "FC_RING3_TAINT_LEAK: Ring 3 data cannot bridge to Rings 0..2"
        )
    if source_ring == 0 and target_ring in (1, 2, 3):
        raise TopologyViolation(
            "FC_RING0_MUTATION_FORBIDDEN: Ring 0 holds GET-only projection authority"
        )
    return True


def check_zone_b_binding(endpoint_or_path: str) -> bool:
    """Reject Zone A loopback/Darwin paths and unverified E2.1.Micro bindings."""
    lowered = endpoint_or_path.strip().lower()
    for bad in FORBIDDEN_ZONE_A_TOKENS:
        if bad in lowered:
            raise TopologyViolation(
                f"FC_ZONE_A_DARWIN_REGRESSION: forbidden binding '{endpoint_or_path}'"
            )
    return True


def make_vetted_outbox_record(
    text: str,
    *,
    instruction_id: str = "",
    stage: str = "",
    commit: str = "",
    branch: str = "",
    cls: str = "RECEIPT",
    now: Optional[int] = None,
) -> Dict[str, Any]:
    """Build a schema-valid .genesis/outbox/telegram.jsonl record matching genesis_outbox.py."""
    if not isinstance(text, str) or not text.strip():
        raise TopologyViolation("ERR_OUTBOX_EMPTY_TEXT")
    clean = text.strip()
    if len(clean) > MAX_OUTBOX_TEXT:
        raise TopologyViolation(
            f"ERR_OUTBOX_TOO_LONG: {len(clean)} > {MAX_OUTBOX_TEXT}"
        )
    if clean.count("\n") + 1 > MAX_OUTBOX_LINES:
        raise TopologyViolation("ERR_OUTBOX_TOO_MANY_LINES")
    if clean[0] in "{[" and clean[-1] in "}]":
        raise TopologyViolation("ERR_OUTBOX_RAW_JSON")
    if _SECRET_RE.search(clean):
        raise TopologyViolation("ERR_OUTBOX_SECRET_LEAK")
    if "127.0.0.1" in clean or "localhost" in clean.lower():
        raise TopologyViolation("ERR_OUTBOX_LOOPBACK_URL_UNREACHABLE_FROM_PHONE")
    upper_cls = cls.upper()
    if upper_cls not in OUTBOX_CLASSES:
        raise TopologyViolation(f"ERR_OUTBOX_INVALID_CLASS: {cls}")

    rec: Dict[str, Any] = {"v": 1, "ts": int(now if now is not None else time.time())}
    for k, v in (
        ("instruction_id", instruction_id),
        ("stage", stage),
        ("commit", commit),
        ("branch", branch),
    ):
        if v:
            rec[k] = str(v)[:64]
    rec["class"] = upper_cls
    rec["text"] = clean
    rec["id"] = hashlib.sha256(
        json.dumps(rec, sort_keys=True).encode("utf-8")
    ).hexdigest()[:16]
    return rec


def compile_chronos_obligation(
    *,
    job_id: str,
    parent_commitment_id: str,
    predicate_spec: str,
    expected_outcomes_regex: str,
    main_is_green: bool,
    is_main_remediation: bool,
    ledger: EscrowLedger,
    child_id: str,
    amount_minor: int,
    nonce: str,
    expected_epoch: int,
    cap_h: CapabilitySet,
    cap_m: CapabilitySet,
    cap_e: CapabilitySet,
) -> Dict[str, Any]:
    """Compile a Class B Chronos/Dagster schedule trigger into an admitted FLOW envelope."""
    if not main_is_green and not is_main_remediation:
        raise TopologyViolation(
            "ERR_YIELD_FIRST_MORATORIUM: main is RED on greenlane; non-remediation paused"
        )
    if not (cap_e.is_subset_of(cap_m) and cap_m.is_subset_of(cap_h)):
        raise TopologyViolation("ERR_CAPABILITY_ESCALATION: requires A_E <= A_M <= A_H")
    ledger.reserve_child(
        child_id=child_id,
        amount_minor=amount_minor,
        nonce=nonce,
        expected_epoch=expected_epoch,
    )
    predicate_hash = hashlib.sha256(predicate_spec.encode("utf-8")).hexdigest()
    return {
        "envelope_type": "FLOW",
        "emitter_authority": "CLASS_B_INTENT_ONLY",
        "job_id": job_id,
        "parent_commitment_id": parent_commitment_id,
        "acceptance_predicate_hash": predicate_hash,
        "expected_outcomes": expected_outcomes_regex,
        "escrow_reserved_minor": amount_minor,
        "revocation_epoch": ledger.revocation_epoch,
        "worker_ttl_seconds": 300,
        "ambient_secrets": [],
        "operational_yield": 0,
    }


def triage_effect(
    *,
    effect_class: str,
    touches_constitutional_power: bool,
    has_idempotency_key: bool,
    has_saga_compensator: bool,
    explicitly_authorized_in_h: bool,
    issue_ref: str,
    change_summary: str,
    proof_sha: str,
) -> Dict[str, Any]:
    """Triage R/I/C/P effects and emit secret-free Telegram DECISION outbox record when required."""
    if touches_constitutional_power:
        msg = (
            f"Seal required for {issue_ref}: {change_summary} "
            f"(proof {proof_sha[:7]}). Tap https://genesis-founder-surface.pages.dev/seal"
        )
        outbox_rec = make_vetted_outbox_record(
            msg,
            instruction_id=issue_ref,
            stage="AWAITING_FOUNDER_SEAL",
            commit=proof_sha[:12],
            cls="DECISION",
        )
        return {
            "action": "ESCALATE_FOUNDER_SEAL",
            "outbox_path": ".genesis/outbox/telegram.jsonl",
            "outbox_record": outbox_rec,
            "verifier": "platform/lifeboat/src/seal.js",
            "telegram_target": "msg:3327",
        }
    if effect_class in ("R", "I"):
        return {"action": "ADMIT_AUTONOMOUS"}
    if effect_class == "C":
        if not (has_idempotency_key and has_saga_compensator):
            raise TopologyViolation("ERR_CLASS_C_MISSING_SAGA_OR_IDEMPOTENCY")
        return {"action": "ADMIT_COMPENSATABLE"}
    if effect_class == "P":
        if not explicitly_authorized_in_h:
            raise TopologyViolation("ERR_CLASS_P_UNBOUND_PIVOT")
        return {"action": "ADMIT_AUTHORIZED_PIVOT"}
    raise TopologyViolation(f"ERR_UNKNOWN_EFFECT_CLASS: {effect_class}")


def reconcile_before_retry(sink_probe_state: str) -> str:
    """Enforce RECONCILING state probe before retrying ambiguous external writes."""
    if sink_probe_state == "COMMITTED":
        return "SETTLED_IDEMPOTENT_NOOP"
    if sink_probe_state == "ABSENT":
        return "SAFE_TO_RETRY"
    return "HOLD_RECONCILING"


def sign_cif_receipt(
    secret_key: bytes,
    ticket_id: str,
    step_idx: int,
    cmd: str,
    exit_code: int,
    stdout: str,
) -> str:
    stdout_hash = hashlib.sha256(stdout.encode("utf-8")).hexdigest()
    payload = f"{ticket_id}:{step_idx}:{cmd}:{exit_code}:{stdout_hash}".encode("utf-8")
    return hmac.new(secret_key, payload, hashlib.sha256).hexdigest()


def verify_cif_receipt(
    secret_key: bytes,
    ticket_id: str,
    step_idx: int,
    cmd: str,
    exit_code: int,
    stdout: str,
    signature: str,
) -> bool:
    expected = sign_cif_receipt(secret_key, ticket_id, step_idx, cmd, exit_code, stdout)
    return hmac.compare_digest(expected, signature)


def verify_groupoid_invertibility(
    conn: sqlite3.Connection,
    forward_sql: str,
    inverse_sql: str,
    state_query: str = "SELECT name FROM sqlite_master ORDER BY name",
) -> Tuple[bool, int]:
    """Verify SHA256(T_n^-1(T_n(S_{n-1}))) == SHA256(S_{n-1}) inside a dry-run SAVEPOINT."""

    def snapshot_hash() -> str:
        rows = conn.execute(state_query).fetchall()
        return hashlib.sha256(
            json.dumps(rows, sort_keys=True).encode("utf-8")
        ).hexdigest()

    before = snapshot_hash()
    conn.execute("SAVEPOINT cif_groupoid_check")
    try:
        conn.execute(forward_sql)
        conn.execute(inverse_sql)
        after = snapshot_hash()
        if before != after:
            conn.execute("ROLLBACK TO cif_groupoid_check")
            conn.execute("RELEASE cif_groupoid_check")
            row = conn.execute(
                "SELECT authoritative_token FROM kernel_fence_state WHERE id = 1"
            ).fetchone()
            new_token = (row[0] if row else 0) + 1
            conn.execute(
                "INSERT INTO kernel_fence_state(id, authoritative_token) VALUES(1, ?) "
                "ON CONFLICT(id) DO UPDATE SET authoritative_token = ?",
                (new_token, new_token),
            )
            return False, new_token
        conn.execute("ROLLBACK TO cif_groupoid_check")
        conn.execute("RELEASE cif_groupoid_check")
        conn.execute(forward_sql)
        row = conn.execute(
            "SELECT authoritative_token FROM kernel_fence_state WHERE id = 1"
        ).fetchone()
        return True, (row[0] if row else 1)
    except Exception:
        conn.execute("ROLLBACK TO cif_groupoid_check")
        conn.execute("RELEASE cif_groupoid_check")
        raise


class SovereignRoleRouter:
    """Role-based indirection with sub-second hot-reload, circuit breakers & Ring 3 survival mode."""

    def __init__(self, role_pools: Dict[str, List[str]], ring: int = 1):
        self.role_pools = {k: list(v) for k, v in role_pools.items()}
        self.tripped: set = set()
        self.ring = ring

    def hot_reload(self, new_role_pools: Dict[str, List[str]]) -> None:
        self.role_pools = {k: list(v) for k, v in new_role_pools.items()}
        self.tripped.clear()

    def record_outcome(self, model_id: str, status_code: int) -> None:
        if status_code in TRANSIENT_HTTP_CODES:
            self.tripped.add(model_id)

    def select_provider(self, role: str) -> str:
        pool = self.role_pools.get(role, [])
        for candidate in pool:
            if candidate not in self.tripped:
                return candidate
        if self.ring == 3:
            return "DETERMINISTIC_ZERO_LLM_SURVIVAL_MODE"
        raise TopologyViolation(f"ERR_ALL_PROVIDERS_TRIPPED_FOR_ROLE: {role}")
