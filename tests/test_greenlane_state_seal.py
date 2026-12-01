"""Falsifier for idp#8933: the queue refuses a state it did not seal.

2026-12-01: an agent reordered refs/greenlane/state with one API commit (33833792) and the queue
acted on it. With GREENLANE_STATE_KEY present, that write is refused; these cases prove the gate
rejects known-bad states and admits known-good ones.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from greenlane.github import state_message, state_refusal, state_seal  # noqa: E402

KEY = "a3" * 32
OTHER_KEY = "5c" * 32
TEXT = '{"lanes": {}, "queued": [["lane/x"]], "seq": 7}'
HEAD = "33833792ab9857b612b21886faf6ead51f75d42e"


def test_a_state_the_queue_sealed_is_admitted():
    assert state_refusal(KEY, TEXT, state_message(KEY, TEXT), HEAD, "") == ""


def test_the_2026_12_01_hand_write_is_refused():
    message = "greenlane: admit lane/recovery-unfreeze-8929 first\n\nAgent: claude-doors-retire"
    assert "state-unsealed" in state_refusal(KEY, TEXT, message, HEAD, "")


def test_copying_the_bots_message_without_the_key_is_refused():
    assert "state-unsealed" in state_refusal(KEY, TEXT, "greenlane state", HEAD, "")


def test_editing_a_sealed_state_is_refused():
    sealed = state_message(KEY, TEXT)
    tampered = TEXT.replace('"seq": 7', '"seq": 8')
    assert "state-forged" in state_refusal(KEY, tampered, sealed, HEAD, "")


def test_a_seal_made_with_another_key_is_refused():
    assert "state-forged" in state_refusal(
        KEY, TEXT, state_message(OTHER_KEY, TEXT), HEAD, ""
    )


def test_bootstrap_admits_only_the_named_unsealed_head():
    assert state_refusal(KEY, TEXT, "greenlane state", HEAD, HEAD) == ""
    assert "state-unsealed" in state_refusal(
        KEY, TEXT, "greenlane state", HEAD, "0" * 40
    )


def test_bootstrap_never_excuses_a_wrong_seal():
    bad = state_message(OTHER_KEY, TEXT)
    assert "state-forged" in state_refusal(KEY, TEXT, bad, HEAD, HEAD)


def test_the_seal_survives_git_stripping_the_text():
    assert state_seal(KEY, TEXT + "\n") == state_seal(KEY, TEXT)
    assert state_refusal(KEY, TEXT, state_message(KEY, TEXT + "\n"), HEAD, "") == ""


def test_without_the_key_the_engine_runs_as_before():
    assert state_message("", TEXT) == "greenlane state"
    assert state_refusal("", TEXT, "anything", HEAD, "") == ""


def test_the_optimus_reading_is_zero_while_the_gate_holds():
    from greenlane.github import unsealed_states_admitted

    assert unsealed_states_admitted() == 0


def test_the_optimus_reading_counts_every_state_a_broken_gate_admits(monkeypatch):
    import greenlane.github as g

    monkeypatch.setattr(g, "state_refusal", lambda *a: "")
    assert g.unsealed_states_admitted() == 6


def test_a_gate_that_refuses_everything_is_blind_not_clean(monkeypatch):
    import greenlane.github as g

    monkeypatch.setattr(g, "state_refusal", lambda *a: "refused")
    try:
        g.unsealed_states_admitted()
    except RuntimeError:
        return
    raise AssertionError("an instrument that cannot admit a sealed state read a number")
