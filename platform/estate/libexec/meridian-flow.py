#!/usr/bin/env python3
"""meridian-flow: ask the compiled FLOW engine what to do with a task, against the real registry.

Outcome: one JSON decision line (event meridian.flow.decision) saying REUSE_OPERATING,
DECLARED_NOT_VERIFIED or IMPLEMENT_NEW for the task, read from catalog/estate-capability-registry.json.
It never runs a capability. DECLARED_NOT_VERIFIED means the registry only claims the route; it is
reported with its path and is not a service. Refusals print meridian.flow.refused and exit 2.

Each decision is also appended to ~/.estate/results/flow-decide.jsonl so there is a durable log line.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ENGINE = ROOT / "crates" / "meridian-estate-engine"
REGISTRY = ROOT / "catalog" / "estate-capability-registry.json"
CARGO = Path.home() / ".cargo" / "bin" / "cargo"
TARGET = Path(
    os.environ.get(
        "ESTATE_FLOW_TARGET",
        str(Path.home() / ".estate" / "cache" / "meridian-engine-target"),
    )
)
LOG = Path.home() / ".estate" / "results" / "flow-decide.jsonl"


def refuse(why: str) -> int:
    print(json.dumps({"event": "meridian.flow.refused", "reason": why}))
    return 2


def main(argv: list[str]) -> int:
    intent = " ".join(argv).strip()
    if not intent:
        return refuse("no task text: pass the task as the argument")
    if not ENGINE.joinpath("Cargo.toml").exists():
        return refuse(f"engine workspace missing at {ENGINE}")
    cargo = os.environ.get("CARGO") or (str(CARGO) if CARGO.exists() else "cargo")
    env = {**os.environ, "CARGO_TARGET_DIR": str(TARGET)}
    done = subprocess.run(
        [
            cargo,
            "run",
            "-q",
            "--locked",
            "-p",
            "meridian-army",
            "--",
            "--registry",
            str(REGISTRY),
            "--intent",
            intent,
        ],
        cwd=ENGINE,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    lines = done.stdout.strip().splitlines()
    if done.returncode not in (0, 2) or not lines:
        return refuse(
            f"engine exit {done.returncode}: {(done.stderr or '').strip()[-300:]}"
        )
    print(lines[-1])
    try:
        record = json.loads(lines[-1])
        record["at"] = int(time.time())
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record) + "\n")
    except (OSError, ValueError) as exc:
        print(
            f"meridian-flow: decision printed, log append failed: {exc}",
            file=sys.stderr,
        )
    return done.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
