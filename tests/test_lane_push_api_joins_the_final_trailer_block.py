"""Falsifier: bin/lane-push-api adds Claim:/Agent: to git's FINAL trailer block, never a new one.

Measured 2026-11-30: stamped() wrote a blank line before Claim:/Agent:, so a message ending in
`Genesis-Resolves: estate-doors` grew a second trailer paragraph. The Greenlane squash keeps only
the final block (%(trailers:only,unfold)), so trusted DoF judged a candidate with no
Genesis-Resolves and refused the repair (lane/8856-doors-stage 3c5c09ef5).
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _door():
    loader = importlib.machinery.SourceFileLoader(
        "lane_push_api_trailers", str(ROOT / "bin" / "lane-push-api")
    )
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[loader.name] = mod
    loader.exec_module(mod)
    return mod


def _final_block(message: str) -> list[str]:
    out = subprocess.run(
        ["git", "interpret-trailers", "--parse"],
        input=message,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [line.split(":", 1)[0] for line in out.splitlines() if line]


def test_claim_and_agent_join_an_existing_trailer_block() -> None:
    msg = "fix: x\n\nbody\n\nGenesis-Resolves: estate-doors\nCo-Authored-By: A <a@b>\n"
    out = _door().stamped(msg, "o/r#1", "agent-1")
    assert _final_block(out) == ["Genesis-Resolves", "Co-Authored-By", "Claim", "Agent"]


def test_a_message_with_no_trailer_block_gets_its_own() -> None:
    out = _door().stamped(
        "fix: x\n\nbody line: with a colon\nand prose\n", "o/r#1", "a"
    )
    assert _final_block(out) == ["Claim", "Agent"]
    assert "and prose\n\nClaim: o/r#1\n" in out


def test_a_subject_only_message_is_not_mistaken_for_a_trailer_block() -> None:
    out = _door().stamped("fix: subject only\n", "o/r#1", "a")
    assert out == "fix: subject only\n\nClaim: o/r#1\nAgent: a\n"


def test_an_already_stamped_message_is_unchanged() -> None:
    msg = "fix: x\n\nGenesis-Resolves: d\nClaim: o/r#1\nAgent: a\n"
    assert _door().stamped(msg, "o/r#1", "a") == msg


def split_trailer_blocks() -> int:
    """1 when the door moves a message's own trailers out of git's final block, else 0."""
    msg = "fix: x\n\nbody\n\nGenesis-Resolves: estate-doors\n"
    return int(
        "Genesis-Resolves" not in _final_block(_door().stamped(msg, "o/r#1", "a"))
    )


if __name__ == "__main__" and sys.argv[1:] == ["--optimus"]:
    print(f"optimus.lane_push.trailer_blocks_split={split_trailer_blocks()}")
