"""Mechanical Persistent-Law Enforcement Gate for Meridian Estate."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import date
from fnmatch import fnmatch
from pathlib import Path
from typing import Any, Mapping, Sequence


@dataclass(frozen=True)
class GateVerdict:
    ok: bool
    law_id: str
    code: str
    detail: str


EXCUSE_PATTERNS = (
    r"\bi cannot push\b",
    r"\bno github tool\b",
    r"\bnot possible from here\b",
    r"\bplease run this command\b",
    r"\bcopy and paste this\b",
    r"\bfounder_gate\b",
    r"\bowner:\s*founder\b",
)

ISSUE_REF_RE = re.compile(r"^chidionyema/[A-Za-z0-9_.-]+#[1-9][0-9]*$")
PROXY_HOSTS = ("github.com/", "api.github.com/", "localhost", "127.0.0.1")


def check_no_excuse_or_handback(text: str, has_persisted_artifact: bool) -> GateVerdict:
    lowered = text.lower()
    for pat in EXCUSE_PATTERNS:
        if re.search(pat, lowered):
            return GateVerdict(
                False,
                "LAW-RC-01",
                "ERR_EXCUSE_OR_FOUNDER_HANDBACK",
                f"Matched forbidden pattern: {pat}",
            )
    if not has_persisted_artifact:
        return GateVerdict(
            False,
            "LAW-RC-01",
            "ERR_EXCUSE_OR_FOUNDER_HANDBACK",
            "No persisted artifact or routing receipt attached",
        )
    return GateVerdict(
        True, "LAW-RC-01", "OK", "Zero excuses; persisted deliverable verified"
    )


def check_outbox_packet(manifest: Mapping[str, Any], artifact_dir: Path) -> GateVerdict:
    if manifest.get("schema") != "meridian.gemini-packet.v1":
        return GateVerdict(
            False,
            "LAW-RC-02",
            "ERR_INVALID_OUTBOX_CLAIM_BINDING",
            "Invalid packet schema",
        )
    claim = str(manifest.get("claim_issue", ""))
    if not ISSUE_REF_RE.match(claim):
        return GateVerdict(
            False,
            "LAW-RC-02",
            "ERR_INVALID_OUTBOX_CLAIM_BINDING",
            f"Invalid claim_issue: {claim!r}",
        )
    accept_url = str(manifest.get("ship_contract_accept_url", ""))
    if not accept_url.startswith("https://") or any(
        h in accept_url for h in PROXY_HOSTS
    ):
        return GateVerdict(
            False,
            "LAW-RC-02",
            "ERR_PROXY_GREEN_ACCEPT_URL",
            f"Invalid accept URL: {accept_url!r}",
        )
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list) or not artifacts:
        return GateVerdict(
            False,
            "LAW-RC-02",
            "ERR_INVALID_OUTBOX_CLAIM_BINDING",
            "Missing artifacts list",
        )
    for art in artifacts:
        fpath = artifact_dir / str(art.get("filename", ""))
        if not fpath.is_file():
            return GateVerdict(
                False,
                "LAW-RC-02",
                "ERR_MISSING_ARTIFACT",
                f"Missing artifact: {fpath.name}",
            )
        raw = fpath.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if digest != art.get("sha256") or len(raw) != art.get("bytes"):
            return GateVerdict(
                False,
                "LAW-RC-02",
                "ERR_ARTIFACT_DIGEST_MISMATCH",
                f"Digest/size mismatch on {fpath.name}",
            )
    return GateVerdict(
        True, "LAW-RC-02", "OK", f"Packet bound to {claim} with verified SHA-256"
    )


def check_repair_scope(
    touched_paths: Sequence[str],
    allowed_globs: Sequence[str],
    resolves_trailer: str,
    active_outage_issue: str,
) -> GateVerdict:
    if resolves_trailer.strip() != active_outage_issue.strip():
        return GateVerdict(
            False,
            "LAW-RC-03",
            "ERR_OUT_OF_REPAIR_SCOPE",
            f"Genesis-Resolves {resolves_trailer!r} != active outage {active_outage_issue!r}",
        )
    for p in touched_paths:
        if not any(fnmatch(p, g) for g in allowed_globs):
            return GateVerdict(
                False,
                "LAW-RC-03",
                "ERR_OUT_OF_REPAIR_SCOPE",
                f"Path {p!r} outside repairScope",
            )
    return GateVerdict(
        True, "LAW-RC-03", "OK", "All touched paths inside declared repairScope"
    )


def check_waiver_horizons(
    waivers: Sequence[Mapping[str, str]],
    today_utc: date,
    min_lead_days: int = 7,
) -> GateVerdict:
    for w in waivers:
        exp = date.fromisoformat(w["expires"])
        remaining = (exp - today_utc).days
        if remaining < min_lead_days:
            return GateVerdict(
                False,
                "LAW-RC-04",
                "ERR_WAIVER_TIME_BOMB",
                f"Waiver {w.get('id')} expires in {remaining}d (< {min_lead_days}d lead)",
            )
    return GateVerdict(
        True, "LAW-RC-04", "OK", "All waivers satisfy minimum lead horizon"
    )


def check_class_closure(closure_record: Mapping[str, Any]) -> GateVerdict:
    required = (
        "instance_fix",
        "regression_test",
        "generalized_gate",
        "issue_class_registered",
        "external_receipt_url",
    )
    for k in required:
        val = closure_record.get(k)
        if not val:
            return GateVerdict(
                False,
                "LAW-RC-05",
                "ERR_INCOMPLETE_CLASS_CLOSURE",
                f"Missing required closure proof: {k}",
            )
    url = str(closure_record["external_receipt_url"])
    if not url.startswith("https://") or any(h in url for h in PROXY_HOSTS):
        return GateVerdict(
            False,
            "LAW-RC-05",
            "ERR_INCOMPLETE_CLASS_CLOSURE",
            f"Proxy receipt URL refused: {url}",
        )
    return GateVerdict(
        True, "LAW-RC-05", "OK", "Root-cause class closed with all 5 proofs"
    )
