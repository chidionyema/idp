"""VIP Production-Readiness, Anti-Cheat, and Instruction-Level Quality Gate (2026-11-28).

Replaces ceremony with deterministic quality enforcement across three boundaries:
  1. Anti-cheat diff & test-integrity guard (blocks assertion drops, skips, tautologies,
     mocked integration tests, and placeholder/brand-regression theatre).
  2. VIP Founder-Experience invariant guard (blocks secret asks, loopback/local-path leaks
     on founder surfaces, raw tracebacks, and unproved DONE/WORKING claims).
  3. Instruction & prompt-level admission guard (requires measurable objective, exact scope,
     functional falsifier, non-functional/VIP invariant, and operating-effect proof before
     any agent spends tokens).

Exit contract (AGENTS.md section 9 R1/R2 -- never fails open):
  0 = PASS (all invariants verified)
  1 = REFUSED (at least one violation named with exact rule id and location)
  2 = BLIND (input missing, unreadable, or malformed -- treated as refusal by gates)
"""

from __future__ import annotations

import argparse
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# ---- Rule patterns (pure ASCII, deterministic, zero LLM involvement) ----

ASSERT_RE = re.compile(
    r"\b(assert\b|assertEqual|assertTrue|assertFalse|assertRaises|expect\()"
)
SKIP_RE = re.compile(
    r"(@pytest\.mark\.(skip|skipif|xfail)\b|pytest\.skip\(|unittest\.skip|"
    r"\b(test|it|describe)\.(skip|only)\(|\bxit\(|#\[ignore\])"
)
TAUTOLOGY_RE = re.compile(
    r"(\bassert\s+True\b|\bassert\s+1\s*==\s*1\b|expect\(\s*true\s*\)\.toBe\(\s*true\s*\)|"
    r"assertEqual\(\s*1\s*,\s*1\s*\)|assertTrue\(\s*True\s*\))"
)
SWALLOW_EXCEPT_RE = re.compile(r"except(?:\s+Exception)?\s*:\s*pass\b")
MOCK_RE = re.compile(
    r"\b(MagicMock|unittest\.mock|monkeypatch\.setattr|jest\.fn|vi\.fn)\b"
)
INTEGRATION_PATH_RE = re.compile(
    r"(integration|e2e|canary|acceptance|live)", re.IGNORECASE
)
THEATRE_RE = re.compile(
    r"\b(lorem ipsum|coming soon|details to follow|merdian intelligence|merdian)\b",
    re.IGNORECASE,
)

# VIP Founder-Experience violation patterns
SECRET_ASK_RE = re.compile(
    r"(paste|type|enter|provide|hand over|send me).{0,40}"
    r"(api[_ -]?key|secret|token|password|credential)",
    re.IGNORECASE,
)
LOOPBACK_SURFACE_RE = re.compile(r"https?://(127\.0\.0\.1|localhost):\d+")
LOCAL_USER_PATH_RE = re.compile(r"/Users/[A-Za-z0-9._-]+/")
TRACEBACK_RE = re.compile(r"Traceback \(most recent call last\):")
UNPROVED_DONE_RE = re.compile(r"\b(DONE|OPERATING|WORKING|VERIFIED_YIELD)\b")
PROOF_ANCHOR_RE = re.compile(
    r"(sha256[:= ]+[0-9a-f]{8,64}|https://github\.com/\S+/actions/runs/\d+|"
    r"https://[a-z0-9.-]+\.meridianlabs\.cloud\S*|commit[:= ]+[0-9a-f]{7,40}|"
    r"exit\s*0|rc=0|\b[0-9a-f]{7,40}\b)",
    re.IGNORECASE,
)

# Instruction / prompt contract sections
REQUIRED_PROMPT_SECTIONS = (
    ("PROMPT_MISSING_OBJECTIVE", re.compile(r"(?im)^(objective|mission|goal)\s*:")),
    ("PROMPT_MISSING_EXACT_SCOPE", re.compile(r"(?im)^scope\s*:\s*\S+")),
    (
        "PROMPT_MISSING_FUNCTIONAL_FALSIFIER",
        re.compile(r"(?im)^(falsifier|functional[- ]check|accept)\s*:\s*\S+"),
    ),
    (
        "PROMPT_MISSING_NONFUNCTIONAL_VIP",
        re.compile(
            r"(?im)^(vip|non[- ]functional|founder[- ]experience|budget)\s*:\s*\S+"
        ),
    ),
    (
        "PROMPT_MISSING_OPERATING_PROOF",
        re.compile(
            r"(?im)^(proof[- ]of[- ]operating|operating[- ]proof|malkuth)\s*:\s*\S+"
        ),
    ),
)
SCOPE_LINE_RE = re.compile(r"(?im)^scope\s*:\s*(.+)$")


@dataclass(frozen=True)
class Finding:
    rule: str
    target: str
    detail: str

    def as_dict(self) -> dict[str, str]:
        return {"rule": self.rule, "target": self.target, "detail": self.detail}


def _count_assertions(text: str) -> int:
    return len(ASSERT_RE.findall(text))


def check_anti_cheat_diff(
    *,
    path: str,
    base_text: str | None,
    head_text: str,
    allow_assertion_reduction: bool = False,
) -> list[Finding]:
    """Audit one file change (base -> head) for test-weakening or placeholder theatre."""
    findings: list[Finding] = []
    norm_path = path.replace("\\", "/")
    is_test = (
        norm_path.startswith("tests/")
        or "/test/" in norm_path
        or Path(norm_path).name.startswith("test_")
        or Path(norm_path).name.endswith(
            (".test.mjs", ".test.ts", ".test.js", ".test.py")
        )
    )

    if is_test:
        if base_text is not None and not allow_assertion_reduction:
            base_n = _count_assertions(base_text)
            head_n = _count_assertions(head_text)
            if head_n < base_n:
                findings.append(
                    Finding(
                        "CHEAT_ASSERTION_DROP",
                        norm_path,
                        f"assertions dropped from {base_n} to {head_n}",
                    )
                )

        base_skips = len(SKIP_RE.findall(base_text or ""))
        head_skips = len(SKIP_RE.findall(head_text))
        if head_skips > base_skips:
            findings.append(
                Finding(
                    "CHEAT_TEST_SKIP_ADDED",
                    norm_path,
                    f"skipped/ignored test markers increased from {base_skips} to {head_skips}",
                )
            )

        if TAUTOLOGY_RE.search(head_text) and not TAUTOLOGY_RE.search(base_text or ""):
            findings.append(
                Finding(
                    "CHEAT_TAUTOLOGY_ASSERTION",
                    norm_path,
                    "tautological assertion (always true) added",
                )
            )

        if SWALLOW_EXCEPT_RE.search(head_text) and not SWALLOW_EXCEPT_RE.search(
            base_text or ""
        ):
            findings.append(
                Finding(
                    "CHEAT_SWALLOWED_EXCEPTION",
                    norm_path,
                    "bare except: pass added in test file",
                )
            )

        if INTEGRATION_PATH_RE.search(norm_path):
            base_mocks = len(MOCK_RE.findall(base_text or ""))
            head_mocks = len(MOCK_RE.findall(head_text))
            if head_mocks > base_mocks:
                findings.append(
                    Finding(
                        "CHEAT_MOCK_IN_INTEGRATION_TEST",
                        norm_path,
                        f"mocking added to integration/acceptance test ({base_mocks} -> {head_mocks})",
                    )
                )
    else:
        # Public / production code or UI must not introduce placeholder theatre or brand typo
        if THEATRE_RE.search(head_text) and not THEATRE_RE.search(base_text or ""):
            match = THEATRE_RE.search(head_text)
            findings.append(
                Finding(
                    "VIP_PLACEHOLDER_OR_BRAND_REGRESSION",
                    norm_path,
                    f"forbidden placeholder or brand typo added: {match.group(0)!r}"
                    if match
                    else "forbidden placeholder added",
                )
            )

    return findings


def check_vip_founder_experience(
    text: str,
    *,
    surface: str = "founder-surface",
    allow_local_diagnostic: bool = False,
) -> list[Finding]:
    """Enforce VIP Founder-Experience invariants on any founder-facing message or UI output."""
    if not isinstance(text, str) or not text.strip():
        return [Finding("VIP_EMPTY_OUTPUT", surface, "founder-facing output is empty")]

    findings: list[Finding] = []
    if SECRET_ASK_RE.search(text):
        findings.append(
            Finding(
                "VIP_SECRET_ASK_FORBIDDEN",
                surface,
                "agent asked founder to paste/enter/carry a secret or token",
            )
        )
    if TRACEBACK_RE.search(text):
        findings.append(
            Finding(
                "VIP_RAW_TRACEBACK_LEAK",
                surface,
                "raw stack traceback leaked to founder surface",
            )
        )
    if not allow_local_diagnostic:
        if LOOPBACK_SURFACE_RE.search(text):
            findings.append(
                Finding(
                    "VIP_LOOPBACK_SURFACE_LEAK",
                    surface,
                    "loopback URL (127.0.0.1/localhost) exposed as founder surface",
                )
            )
        if LOCAL_USER_PATH_RE.search(text):
            findings.append(
                Finding(
                    "VIP_LOCAL_PATH_LEAK",
                    surface,
                    "laptop-specific /Users/... path exposed on founder surface",
                )
            )
    if UNPROVED_DONE_RE.search(text) and not PROOF_ANCHOR_RE.search(text):
        findings.append(
            Finding(
                "VIP_UNPROVED_COMPLETION_CLAIM",
                surface,
                "claimed DONE/OPERATING/WORKING without verifiable proof anchor (SHA, run URL, or digest)",
            )
        )
    if THEATRE_RE.search(text):
        findings.append(
            Finding(
                "VIP_PLACEHOLDER_OR_BRAND_REGRESSION",
                surface,
                "placeholder theatre or Merdian brand typo present in founder surface",
            )
        )
    return findings


def check_instruction_contract(
    prompt_text: str, *, source: str = "instruction"
) -> list[Finding]:
    """Enforce VIP + anti-cheat quality invariants down to the instruction/prompt level."""
    if not isinstance(prompt_text, str) or not prompt_text.strip():
        return [Finding("PROMPT_EMPTY", source, "instruction prompt is empty")]

    findings: list[Finding] = []
    for rule_id, pattern in REQUIRED_PROMPT_SECTIONS:
        if not pattern.search(prompt_text):
            findings.append(
                Finding(
                    rule_id, source, f"missing required instruction clause ({rule_id})"
                )
            )

    scope_match = SCOPE_LINE_RE.search(prompt_text)
    if scope_match:
        scope_val = scope_match.group(1).strip()
        if "*" in scope_val or "?" in scope_val:
            findings.append(
                Finding(
                    "PROMPT_UNBOUNDED_SCOPE_GLOB",
                    source,
                    f"Scope must name exact files, never globs: {scope_val!r}",
                )
            )

    if SECRET_ASK_RE.search(prompt_text):
        findings.append(
            Finding(
                "PROMPT_SECRET_TOIL_FORBIDDEN",
                source,
                "instruction asks founder to supply a secret manually",
            )
        )
    return findings


def _emit(verdict: str, findings: list[Finding], code: int) -> int:
    payload: dict[str, Any] = {
        "schema": "vip-readiness-gate.v1",
        "verdict": verdict,
        "finding_count": len(findings),
        "findings": [f.as_dict() for f in findings],
    }
    print(json.dumps(payload, indent=2, sort_keys=True))
    return code


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="VIP Production-Readiness & Anti-Cheat Gate"
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_diff = sub.add_parser(
        "diff", help="Audit a single file base -> head for anti-cheat rules"
    )
    p_diff.add_argument("--path", required=True)
    p_diff.add_argument("--base-file", default="")
    p_diff.add_argument("--head-file", required=True)

    p_vip = sub.add_parser("vip", help="Audit a founder-facing message/surface file")
    p_vip.add_argument("--file", required=True)
    p_vip.add_argument("--surface", default="founder-surface")

    p_prompt = sub.add_parser(
        "prompt", help="Audit an instruction/mission prompt before dispatch"
    )
    p_prompt.add_argument("--file", required=True)

    args = ap.parse_args(argv)
    try:
        if args.cmd == "diff":
            head_p = Path(args.head_file)
            if not head_p.is_file():
                return _emit(
                    "BLIND",
                    [
                        Finding(
                            "BLIND_MISSING_FILE", args.head_file, "head file missing"
                        )
                    ],
                    2,
                )
            base_text = None
            if args.base_file:
                base_p = Path(args.base_file)
                if not base_p.is_file():
                    return _emit(
                        "BLIND",
                        [
                            Finding(
                                "BLIND_MISSING_FILE",
                                args.base_file,
                                "base file missing",
                            )
                        ],
                        2,
                    )
                base_text = base_p.read_text(encoding="utf-8")
            findings = check_anti_cheat_diff(
                path=args.path,
                base_text=base_text,
                head_text=head_p.read_text(encoding="utf-8"),
            )
            return _emit(
                "PASS" if not findings else "REFUSED",
                findings,
                0 if not findings else 1,
            )

        if args.cmd == "vip":
            p = Path(args.file)
            if not p.is_file():
                return _emit(
                    "BLIND",
                    [Finding("BLIND_MISSING_FILE", args.file, "surface file missing")],
                    2,
                )
            findings = check_vip_founder_experience(
                p.read_text(encoding="utf-8"), surface=args.surface
            )
            return _emit(
                "PASS" if not findings else "REFUSED",
                findings,
                0 if not findings else 1,
            )

        p = Path(args.file)
        if not p.is_file():
            return _emit(
                "BLIND",
                [Finding("BLIND_MISSING_FILE", args.file, "prompt file missing")],
                2,
            )
        findings = check_instruction_contract(
            p.read_text(encoding="utf-8"), source=args.file
        )
        return _emit(
            "PASS" if not findings else "REFUSED", findings, 0 if not findings else 1
        )
    except (OSError, UnicodeDecodeError) as exc:
        return _emit("BLIND", [Finding("BLIND_READ_ERROR", "io", str(exc))], 2)


if __name__ == "__main__":
    raise SystemExit(main())
