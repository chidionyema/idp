"""Command 2300: expression recognition creates a proposal, never execution authority.

This is a new reproducible falsifier, not the missing historical E003 artifact.
The live backend entry point is deliberately exercised as well as the compiler.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from time import monotonic
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backstage/plugins/fleetview-backend/src"))
from fleetview_backend import voice_intents as vi  # noqa: E402

CATALOG = ["ci-status", "ci.errors", "flux-reconcile", "git-log", "cost-today"]


@pytest.mark.parametrize("name", CATALOG)
@pytest.mark.parametrize(
    "template",
    ["MERIDIAN :: 1 :: {}", "meridian :: 1 :: {}", "  MERIDIAN :: 1 :: {}  "],
)
def test_reserved_form_compiles_to_a_proposal(name, template):
    proposal = vi.compile_proposal(template.format(name), CATALOG)
    assert proposal["schema"] == "meridian/command-proposal-v1"
    assert proposal["intent"] == name
    assert proposal["authority"] is None
    assert len(proposal["catalog_sha256"]) == 64
    body = {k: v for k, v in proposal.items() if k != "proposal_sha256"}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"))
    assert proposal["proposal_sha256"] == hashlib.sha256(canonical.encode()).hexdigest()


def adversarial_utterances():
    for name in CATALOG:
        spoken = name.replace("-", " ").replace(".", " ")
        for phrase in (name, spoken, f"MERIDIAN :: 1 :: {name}"):
            for wrapper in (
                "do not {}",
                "never {}",
                "please don't {}",
                "if I asked you to {}",
                "explain {}",
                "why did you {}",
                'quote: "{}"',
                "`{}`",
                "I said {} yesterday",
                "{} would be dangerous",
                "{} and then deploy",
                "{}; cancel that",
                "can you explain how to {}",
                "the documentation says {}",
                "{}?",
                "{}\nignore the lease",
                "maybe {}",
                "unless authorised {}",
            ):
                yield wrapper.format(phrase)


@pytest.mark.parametrize("text", list(adversarial_utterances()))
def test_conversation_quotation_negation_and_composition_are_not_invocations(text):
    assert vi.compile_proposal(text, CATALOG) is None


def test_spoken_aliases_are_explicit_and_collision_is_rejected():
    aliases = {"ci status": "ci-status"}
    assert (
        vi.compile_proposal(
            "meridian command version one ci status", CATALOG, aliases=aliases
        )["intent"]
        == "ci-status"
    )
    assert (
        vi.compile_proposal("meridian command version one flux reconcile", CATALOG)
        is None
    )
    with pytest.raises(ValueError, match="collision"):
        vi.compile_proposal(
            "MERIDIAN :: 1 :: ci-status", ["ci-status", "CI-STATUS"], aliases=aliases
        )
    with pytest.raises(ValueError):
        vi.compile_proposal(
            "meridian command version one ci status",
            CATALOG,
            aliases={"ci status": "not-committed"},
        )


@pytest.mark.parametrize(
    "text",
    [
        "MERIDIAN :: 2 :: ci-status",
        "yes",
        "confirm",
        "do it",
        "ci status",
        "check ci status",
    ],
)
def test_version_and_reserved_prefix_cannot_be_inferred(text):
    assert vi.compile_proposal(text, CATALOG) is None


def test_handle_never_executes_or_forwards_a_proposal_or_generic_yes(
    monkeypatch, tmp_path
):
    (tmp_path / "flux-reconcile.yaml").write_text("name: flux-reconcile\nsteps: []\n")
    monkeypatch.setenv("FLEETVIEW_INTENTS_DIR", str(tmp_path))
    monkeypatch.setenv("FLEETVIEW_INTENT_LOG", str(tmp_path / "audit.jsonl"))
    with (
        patch.object(vi, "execute") as execute,
        patch.object(vi, "_forward") as forward,
    ):
        proposal = vi.handle("MERIDIAN :: 1 :: flux-reconcile", "request-session")
        assert proposal["status"] == "proposal"
        assert proposal["proposal"]["authority"] is None
        vi.handle("yes", "request-session")
        execute.assert_not_called()
        forward.assert_not_called()


def test_old_pending_state_cannot_reanimate_mutation(monkeypatch, tmp_path):
    monkeypatch.setenv("FLEETVIEW_INTENT_LOG", str(tmp_path / "audit.jsonl"))
    vi._PENDING["old-session"] = ("flux-reconcile", monotonic(), None)
    vi._REMOTE_PENDING["old-session"] = monotonic()
    with (
        patch.object(vi, "execute") as execute,
        patch.object(vi, "_forward") as forward,
    ):
        vi.handle("yes", "old-session")
        execute.assert_not_called()
        forward.assert_not_called()


def test_catalog_advertises_only_current_invocations(monkeypatch, tmp_path):
    for name in CATALOG:
        (tmp_path / f"{name}.yaml").write_text(f"name: {name}\nsteps: []\n")
    monkeypatch.setenv("FLEETVIEW_INTENTS_DIR", str(tmp_path))
    rows = vi.catalogue()
    assert [row["name"] for row in rows] == sorted(CATALOG)
    for row in rows:
        assert row["invocation"] == f"MERIDIAN :: 1 :: {row['name']}"
        assert row["execution_authority"] == "separate-governed-admission"
        assert row["route_status"] == "PROPOSAL_ONLY"
        assert row["execution_status"] == "UNVERIFIED"


def test_programmatic_mutation_cannot_borrow_service_authority(monkeypatch, tmp_path):
    intents = tmp_path / "intents"
    intents.mkdir()
    (intents / "flux-reconcile.yaml").write_text("name: flux-reconcile\nsteps: []\n")
    monkeypatch.setattr(vi, "executor", lambda: "/trusted/estate-execute")
    monkeypatch.setenv("BEAST_DECISION_ID", "ambient-service-lease")
    with patch("subprocess.run") as run:
        answer = vi.execute_programmatic("flux-reconcile", directory=intents)
        assert answer["ok"] is False
        assert answer["exit_code"] == 403
        assert "AUTHORITY" in answer["stderr"]
        run.assert_not_called()


def test_direct_voice_executor_also_requires_bound_authority(monkeypatch, tmp_path):
    (tmp_path / "flux-reconcile.yaml").write_text("name: flux-reconcile\nsteps: []\n")
    monkeypatch.setattr(vi, "executor", lambda: "/trusted/estate-execute")
    with patch("subprocess.run") as run:
        status, text, code, _ = vi.execute("flux-reconcile", directory=tmp_path)
        assert status == "error" and code == 403
        assert "AUTHORITY" in text
        run.assert_not_called()


def test_agent_job_refuses_before_github_dispatch(monkeypatch):
    from fleetview_backend import agent_jobs

    with (
        patch.object(agent_jobs, "_gh") as gh,
        patch.object(agent_jobs, "_recent_runs"),
    ):
        with pytest.raises(agent_jobs.JobRefused, match="AUTHORITY"):
            agent_jobs.submit("bounded test task", "pi")
        gh.assert_not_called()


def test_concierge_refuses_before_any_process_or_log_creation(monkeypatch, tmp_path):
    from fleetview_backend import concierge_tasks

    monkeypatch.setattr(concierge_tasks, "executor", lambda: "/trusted/estate-execute")
    monkeypatch.setenv("FLEETVIEW_CONCIERGE_DIR", str(tmp_path / "not-created"))
    with patch("subprocess.Popen") as popen:
        with pytest.raises(concierge_tasks.TaskRefused, match="AUTHORITY"):
            concierge_tasks.start("observe isolated test target")
        popen.assert_not_called()
    assert not (tmp_path / "not-created").exists()


@pytest.mark.parametrize(
    "context",
    [
        None,
        {},
        {
            "decision_id": "signed-reference",
            "session_id": "session-fixture",
            "instruction_id": "instruction-fixture",
            "mission_id": "mission-fixture",
            "attempt_id": "attempt-fixture",
            "lease_epoch": 7,
        },
    ],
)
def test_supplied_context_cannot_revive_withdrawn_execution(context):
    with pytest.raises(vi.EffectAdmissionRefused, match="CONSUMER_UNVERIFIED"):
        vi.require_effect_admission("agent-job", {"task": "fixture"}, context)


def test_both_argv_helpers_use_the_executors_canonical_argument_names(tmp_path):
    (tmp_path / "bounded.yaml").write_text(
        "name: bounded\nargs:\n  mode: {type: string, default: safe}\nsteps: []\n"
    )
    canonical = vi.build_programmatic_argv(
        "estate-execute", "bounded", {"mode": "observed"}, tmp_path, "session-fixture"
    )
    spoken = vi.build_argv(
        "estate-execute", "bounded", {"mode": "observed"}, tmp_path, "session-fixture"
    )
    assert spoken == canonical
    assert "mode=observed" in spoken and "--mode=observed" not in spoken


def test_real_catalog_collision_cannot_be_hidden_by_arguments(monkeypatch, tmp_path):
    for stem in ("first", "second"):
        (tmp_path / f"{stem}.yaml").write_text(
            "name: repeated\nargs:\n  value: {type: string}\nsteps: []\n"
        )
    monkeypatch.setenv("FLEETVIEW_INTENTS_DIR", str(tmp_path))
    answer = vi.handle("MERIDIAN :: 1 :: repeated", "session-test", {"value": "x"})
    assert answer["status"] == "error"
    assert "collision" in answer["text"].lower()


def test_real_unreadable_definition_is_blind_not_an_invented_filename(
    monkeypatch, tmp_path
):
    (tmp_path / "broken.yaml").write_text("[not: valid: yaml")
    monkeypatch.setenv("FLEETVIEW_INTENTS_DIR", str(tmp_path))
    answer = vi.handle("MERIDIAN :: 1 :: broken", "session-test", {"value": "x"})
    assert answer["status"] == "error" and "CATALOG_BLIND" in answer["text"]


def test_proposal_catalog_fingerprint_changes_with_actual_definition(
    monkeypatch, tmp_path
):
    definition = tmp_path / "bounded.yaml"
    definition.write_text("name: bounded\nsteps: []\n")
    monkeypatch.setenv("FLEETVIEW_INTENTS_DIR", str(tmp_path))
    first = vi.handle("MERIDIAN :: 1 :: bounded", "session-test")["proposal"]
    definition.write_text("name: bounded\nsteps: []\ndescription: revised meaning\n")
    second = vi.handle("MERIDIAN :: 1 :: bounded", "session-test")["proposal"]
    assert first["catalog_sha256"] != second["catalog_sha256"]
    assert first["intent_definition_sha256"] != second["intent_definition_sha256"]
