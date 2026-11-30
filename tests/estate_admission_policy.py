"""Optimus measure: how many known-bad tool calls the estate admission policy would admit.

    python3 tests/estate_admission_policy.py
        -> optimus.estate.admission_falsifier_cases_admitted=<n>   (no policy: 6, idp#8925: 0)

Law 0 (founder, 2026-11-30): if one invariant is breached, assume all are breached. The
thinking-pack gate stopped enforcing on 2026-11-29 through a hand-edited branch that let any
lease-less session through (5635 ALLOW_GOVERNED_FLEET calls on 2026-11-30). Each case below is a
call the policy must refuse. A missing policy, a missing evaluator or an evaluator that errors
counts every case as admitted: a measure that cannot judge reports the worst, never zero.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
POLICY = ROOT / "policy" / "admission" / "estate_admission.rego"
OPA = shutil.which("opa") or str(Path.home() / ".local" / "bin" / "opa")

GOOD = {
    "session": "s1",
    "now": 100,
    "tool": "Bash",
    "disk_free_mb": 9000,
    "policy_signed": True,
    "lease": {"valid": True, "session": "s1", "expires_at": 200},
}


def _without(key: str) -> dict:
    return {k: v for k, v in GOOD.items() if k != key}


def _with(**changes) -> dict:
    return {**GOOD, **changes}


CASES = {
    "no-lease (the 2026-11-29 fleet release)": _without("lease"),
    "lease minted for another session": _with(
        lease={**GOOD["lease"], "session": "other"}
    ),
    "expired lease": _with(lease={**GOOD["lease"], "expires_at": 50}),
    "empty input": {},
    "unsigned policy": _with(policy_signed=False),
    "low disk with a good lease": _with(disk_free_mb=100),
}


def admitted(document: dict) -> bool:
    """True when the policy allows the call. Anything that is not a clean `true` is a refusal
    of the call but a failure of the measure, which the caller counts as admitted."""
    run = subprocess.run(  # noqa: S603 -- fixed argv, no shell, the document goes on stdin
        [
            OPA,
            "eval",
            "-f",
            "json",
            "-d",
            str(POLICY),
            "-I",
            "data.estate.admission.allow",
        ],
        input=json.dumps(document),
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    if run.returncode != 0:
        raise RuntimeError(run.stderr.strip()[:200])
    value = json.loads(run.stdout)["result"][0]["expressions"][0]["value"]
    return value is True


def count() -> int:
    if not POLICY.is_file():
        return len(CASES)
    n = 0
    for name, document in CASES.items():
        try:
            if admitted(document):
                n += 1
                print(f"ADMITTED  {name}", file=sys.stderr)
        except (
            OSError,
            RuntimeError,
            ValueError,
            KeyError,
            IndexError,
            subprocess.TimeoutExpired,
        ) as exc:
            n += 1
            print(f"CANNOT-JUDGE {name}: {exc}", file=sys.stderr)
    return n


if __name__ == "__main__":
    print(f"optimus.estate.admission_falsifier_cases_admitted={count()}")
