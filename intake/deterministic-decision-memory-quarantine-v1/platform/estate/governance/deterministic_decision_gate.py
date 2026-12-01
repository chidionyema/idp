"""Deterministic Infrastructure Decision Gate & Stale-Memory Quarantine Enforcer."""

from dataclasses import dataclass
import hashlib
import json
import re
import time
from typing import Any, Dict, List, Optional


class ProtocolViolation(Exception):
    """Raised fail-closed whenever a pre-response, routing, tombstone, or memory rule is violated."""


ALLOWED_LIVE_INPUT_CLASSES = frozenset(
    {
        "CANONICAL_GOVERNANCE_RULES",
        "VERIFIED_RUNTIME_TELEMETRY",
        "ACTIVE_BOUNDED_INSTRUCTION",
    }
)

FORBIDDEN_HISTORICAL_STORES = frozenset(
    {
        "LONG_TERM_MEMORY_NARRATIVE",
        "SHORT_TERM_MEMORY_NARRATIVE",
        "ZONE_A_ESTATE_DB",
        "UNVERIFIED_CHAT_SUMMARY",
        "GMAIL_INBOX_SCRAPE",
    }
)

ALLOWED_ZONE_B_GROUNDING_SOURCES = frozenset(
    {
        "BRAIN_HUB_D1",
        "GENESIS_KERNEL_WS",
        "BEAST_RECEIPT",
        "DRIVE_OUTBOX_RECEIPT",
        "GITHUB_COMMIT_RECEIPT",
    }
)

TOMBSTONED_TOKENS = {
    "127.0.0.1:8799": "TOMB-003 (Zone A Darwin quarantine)",
    "127.0.0.1:4200": "TOMB-004 (Zone A local loopback quarantine)",
    "~/.estate": "TOMB-005 (Zone A frozen experimental archive)",
    "/var/lib/estate/estate.db": "TOMB-005 (Zone A frozen experimental archive)",
}

_SECRET_RE = re.compile(
    r"(\b\d{6,}:[A-Za-z0-9_-]{30,}\b"
    r"|\bsk-[A-Za-z0-9_-]{16,}"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}"
    r"|\bAKIA[0-9A-Z]{12,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY)"
)


@dataclass(frozen=True)
class PreResponseAuditReceipt:
    prompt_digest: str
    protocol_checked: bool
    decision_class: str
    route_target: str
    grounding_source: str
    verified_at_utc: int


def enforce_no_tombstoned_references(payload: str) -> bool:
    lowered = payload.lower()
    for token, tombstone_ref in TOMBSTONED_TOKENS.items():
        if token in lowered:
            raise ProtocolViolation(
                f"FC_TOMBSTONED_ASSET_REFERENCE: '{token}' is retired/quarantined ({tombstone_ref})"
            )
    return True


def enforce_live_memory_boundary(input_class: str, source_ref: str) -> bool:
    upper_class = input_class.strip().upper()
    if upper_class in FORBIDDEN_HISTORICAL_STORES:
        raise ProtocolViolation(
            f"FC_STALE_MEMORY_ACCESS_DENIED: historical/cold store '{upper_class}' ({source_ref}) is quarantined from active agents"
        )
    if upper_class not in ALLOWED_LIVE_INPUT_CLASSES:
        raise ProtocolViolation(
            f"FC_UNRECOGNIZED_INPUT_CLASS: '{input_class}' is not in {sorted(ALLOWED_LIVE_INPUT_CLASSES)}"
        )
    enforce_no_tombstoned_references(source_ref)
    return True


def enforce_zone_b_grounding(grounding_source: str) -> bool:
    upper_src = grounding_source.strip().upper()
    if upper_src == "GMAIL_INBOX_SCRAPE":
        raise ProtocolViolation(
            "FC_DEPRECATED_GMAIL_SCRAPE_GROUNDING: Gmail scraping is retired; use Zone B deterministic telemetry"
        )
    if upper_src not in ALLOWED_ZONE_B_GROUNDING_SOURCES:
        raise ProtocolViolation(
            f"FC_UNGROUNDED_TELEMETRY_SOURCE: '{grounding_source}' is not an authoritative Zone B source"
        )
    return True


def build_otto_decision_record(
    *,
    instruction_id: str,
    summary: str,
    proof_sha: str,
    now: Optional[int] = None,
) -> Dict[str, Any]:
    clean = summary.strip()
    if not clean:
        raise ProtocolViolation("ERR_OTTO_DECISION_EMPTY")
    if _SECRET_RE.search(clean):
        raise ProtocolViolation("ERR_OTTO_SECRET_LEAK")
    enforce_no_tombstoned_references(clean)
    text = (
        f"Decision required [{instruction_id}]: {clean} "
        f"(proof {proof_sha[:7]}). Seal via https://genesis-founder-surface.pages.dev/seal"
    )
    if len(text) > 900:
        raise ProtocolViolation("ERR_OTTO_TEXT_EXCEEDS_900_CHARS")
    rec: Dict[str, Any] = {
        "v": 1,
        "ts": int(now if now is not None else time.time()),
        "instruction_id": instruction_id[:64],
        "stage": "ESCALATED_TO_OTTO_SEAL",
        "commit": proof_sha[:12],
        "class": "DECISION",
        "text": text,
    }
    rec["id"] = hashlib.sha256(
        json.dumps(rec, sort_keys=True).encode("utf-8")
    ).hexdigest()[:16]
    return rec


def route_infrastructure_decision(
    *,
    actor_class: str,
    decision_type: str,
    deterministically_resolvable_by_beast: bool,
    has_live_beast_receipt: bool = False,
    beast_receipt_ref: str = "",
    instruction_id: str = "I-INFRA-001",
    decision_summary: str = "",
    proof_sha: str = "0000000",
    proposed_payload: str = "",
    grounding_source: str = "BEAST_RECEIPT",
) -> Dict[str, Any]:
    if proposed_payload:
        enforce_no_tombstoned_references(proposed_payload)

    normalized_actor = actor_class.strip().upper()
    normalized_type = decision_type.strip().upper()

    if (
        normalized_actor == "CLASS_B_ADVISORY"
        and normalized_type == "PROPOSE_NEW_HOSTING_OR_VENDOR"
    ):
        raise ProtocolViolation(
            "FC_CLASS_B_INFRA_HIP_SHOOTING: Class B surfaces cannot invent hosting providers; route to BEAST or Otto (msg:3327)"
        )

    if deterministically_resolvable_by_beast:
        if not has_live_beast_receipt:
            return {
                "status": "UNKNOWN_ROUTE_TO_BEAST",
                "executor": "BEAST",
                "entrypoint": "platform/estate/bin/beast-dispatch",
                "gate": "./bin/estate-gate",
                "advisory_text": "UNKNOWN — ROUTE TO BEAST (live deterministic BEAST telemetry absent in session)",
            }
        enforce_zone_b_grounding(grounding_source)
        return {
            "status": "RESOLVED_BY_BEAST",
            "executor": "BEAST",
            "receipt_ref": beast_receipt_ref,
            "grounding_source": grounding_source.upper(),
        }

    otto_rec = build_otto_decision_record(
        instruction_id=instruction_id,
        summary=decision_summary
        or "Unresolvable infrastructure/strategic decision escalated by BEAST",
        proof_sha=proof_sha,
    )
    return {
        "status": "ESCALATED_TO_OTTO",
        "executor": "OTTO",
        "telegram_target": "msg:3327",
        "seal_verifier": "platform/lifeboat/src/seal.js",
        "outbox_path": ".genesis/outbox/telegram.jsonl",
        "outbox_record": otto_rec,
    }


def verify_pre_response_protocol(
    *,
    prompt_text: str,
    protocol_checked: bool,
    input_records: List[Dict[str, str]],
    grounding_source: str,
    decision_result: Dict[str, Any],
    now: Optional[int] = None,
) -> PreResponseAuditReceipt:
    if not protocol_checked:
        raise ProtocolViolation(
            "FC_PRE_RESPONSE_GATE_BYPASSED: protocol must be verified before responding"
        )
    if not input_records:
        raise ProtocolViolation(
            "FC_EMPTY_CANONICAL_CONTEXT: at least one canonical live input is required"
        )
    for item in input_records:
        enforce_live_memory_boundary(item["input_class"], item["source_ref"])
    enforce_zone_b_grounding(grounding_source)
    enforce_no_tombstoned_references(json.dumps(decision_result, sort_keys=True))
    digest = hashlib.sha256(prompt_text.encode("utf-8")).hexdigest()[:16]
    return PreResponseAuditReceipt(
        prompt_digest=digest,
        protocol_checked=True,
        decision_class=decision_result.get("status", "UNKNOWN"),
        route_target=decision_result.get("executor", "BEAST"),
        grounding_source=grounding_source.upper(),
        verified_at_utc=int(now if now is not None else time.time()),
    )
