"""Command 2300: expression recognition creates a proposal, never execution authority.

This is a new reproducible falsifier, not the missing historical E003 artifact.
The live backend entry point is deliberately exercised as well as the compiler.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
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
    vi._PENDING["old-session"] = ("flux-reconcile", vi.time.monotonic(), None)
    vi._REMOTE_PENDING["old-session"] = vi.time.monotonic()
    with (
        patch.object(vi, "execute") as execute,
        patch.object(vi, "_forward") as forward,
    ):
        vi.handle("yes", "old-session")
        execute.assert_not_called()
        forward.assert_not_called()


def test_catalog_advertises_only_current_invocations(monkeypatch):
    monkeypatch.setattr(vi, "load_catalog", lambda directory=None: CATALOG)
    monkeypatch.setattr(vi, "description", lambda *a: "declared capability")
    monkeypatch.setattr(vi, "intent_args", lambda *a: {})
    monkeypatch.setattr(vi, "input_schema", lambda *a: {})
    for row in vi.catalogue():
        assert row["invocation"] == f"MERIDIAN :: 1 :: {row['name']}"
        assert row["execution_authority"] == "separate-governed-admission"


def test_programmatic_mutation_cannot_borrow_service_authority(monkeypatch, tmp_path):
    intents = tmp_path / "intents"
    intents.mkdir()
    (intents / "flux-reconcile.yaml").write_text("name: flux-reconcile\nsteps: []\n")
    monkeypatch.setattr(vi, "executor", lambda: "/trusted/estate-execute")
    monkeypatch.setenv("BEAST_DECISION_ID", "ambient-service-lease")
    with patch.object(vi.subprocess, "run") as run:
        answer = vi.execute_programmatic("flux-reconcile", directory=intents)
        assert answer["ok"] is False
        assert answer["exit_code"] == 403
        assert "AUTHORITY" in answer["stderr"]
        run.assert_not_called()


def test_direct_voice_executor_also_requires_bound_authority(monkeypatch, tmp_path):
    (tmp_path / "flux-reconcile.yaml").write_text("name: flux-reconcile\nsteps: []\n")
    monkeypatch.setattr(vi, "executor", lambda: "/trusted/estate-execute")
    with patch.object(vi.subprocess, "run") as run:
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
    with patch.object(concierge_tasks.subprocess, "Popen") as popen:
        with pytest.raises(concierge_tasks.TaskRefused, match="AUTHORITY"):
            concierge_tasks.start("observe isolated test target")
        popen.assert_not_called()
    assert not (tmp_path / "not-created").exists()


@pytest.fixture
def admitted_mission(monkeypatch, tmp_path):
    """Unit fixture for composition; the native policy is tested separately on its host."""
    monkeypatch.syspath_prepend(str(ROOT / "platform/estate"))
    from continuity import MissionStore
    from governance import executor_permission

    database = tmp_path / "existing-custody.sqlite"
    store = MissionStore(database)
    store.accept_mission(
        {
            "mission_id": "mission-8415",
            "instruction_id": "instruction-8415",
            "mandate_id": "isolated-unit-fixture",
            "goal": "bounded fixture objective",
            "acceptance_contract_digest": "predicate-fixture",
            "risk_class": "I",
        }
    )
    store.transition("mission-8415", "READY", "fixture-controller", "dispatch")
    attempt = store.acquire_lease(
        "mission-8415",
        dict.fromkeys(
            [
                "agent_adapter",
                "provider",
                "model",
                "execution_host",
                "failure_domain",
                "worktree_id",
                "base_sha",
            ],
            "explicit-unit-fixture",
        ),
    )
    store.transition(
        "mission-8415",
        "EXECUTING",
        "fixture-worker",
        "run fixture",
        attempt_id=attempt["attempt_id"],
        lease_epoch=attempt["lease_epoch"],
    )
    store.close()
    monkeypatch.setenv("FLEETVIEW_CUSTODY_DB", str(database))
    monkeypatch.setattr(
        executor_permission,
        "read",
        lambda session: {
            "session": session,
            "granted": True,
            "claim_verified": True,
            "locked": False,
            "laws": 1,
        },
    )
    context = {
        "decision_id": "decision-fixture",
        "session_id": "session-fixture",
        "instruction_id": "instruction-8415",
        "mission_id": "mission-8415",
        "attempt_id": attempt["attempt_id"],
        "lease_epoch": attempt["lease_epoch"],
    }

    def native(request):
        assert request["consume_step"] is True
        assert request["action"]["protected_effect"] is True
        assert request["action"]["mutating"] is True
        assert request["action"]["read_only"] is False
        lease = {
            "decision_id": context["decision_id"],
            "session_id": context["session_id"],
            "fence": 7,
            "policy_sha256": "a" * 64,
            "expires_at": int(vi.time.time()) + 300,
            "allowed_files": [request["action"]["target"]],
            "delivery_plan": {"goal": "bounded fixture objective"},
        }
        return {
            "ok": True,
            "admitted": True,
            "decision_id": context["decision_id"],
            "fence": 7,
            "policy_sha256": "a" * 64,
            "lease": lease,
        }

    monkeypatch.setattr(vi, "_native_admission", native)
    return context, database, native


def test_common_admission_persists_before_effect_and_refuses_replay(admitted_mission):
    from continuity import MissionStore

    context, database, _ = admitted_mission
    permit = vi.require_effect_admission(
        "isolated-fixture", {"target": "pytest-owned"}, context
    )
    store = MissionStore(database)
    try:
        pending = store.pending_effects(context["mission_id"])
        assert len(pending) == 1 and pending[0]["effect_id"] == permit["effect_id"]
        assert pending[0]["state"] == "INTENDED"
        with pytest.raises(vi.EffectAdmissionRefused, match="RECONCILIATION_REQUIRED"):
            vi.require_effect_admission(
                "isolated-fixture", {"target": "pytest-owned"}, context
            )
        assert len(store.pending_effects(context["mission_id"])) == 1
        assert store.get_mission(context["mission_id"])["state"] == "EXECUTING"
    finally:
        store.close()


def test_wrong_session_never_reaches_native_admission(admitted_mission, monkeypatch):
    context, _, _ = admitted_mission
    with patch.object(vi, "_native_admission") as native:
        with pytest.raises(vi.EffectAdmissionRefused, match="AUTHORITY_SESSION"):
            vi.require_effect_admission(
                "fixture", {}, context, session_id="another-session"
            )
        native.assert_not_called()


def test_unbound_native_allow_does_not_authorise_effect(admitted_mission, monkeypatch):
    context, _, real_fixture = admitted_mission

    def wrong_target(request):
        response = real_fixture(request)
        response["lease"]["allowed_files"] = ["source-file-edit-lease"]
        return response

    monkeypatch.setattr(vi, "_native_admission", wrong_target)
    with pytest.raises(vi.EffectAdmissionRefused, match="not bound"):
        vi.require_effect_admission("fixture", {"different": "arguments"}, context)


def test_executor_permission_remains_a_separate_prerequisite(
    admitted_mission, monkeypatch
):
    from governance import executor_permission

    context, _, _ = admitted_mission
    monkeypatch.setattr(executor_permission, "read", lambda _: {"granted": False})
    with patch.object(vi, "_native_admission") as native:
        with pytest.raises(vi.EffectAdmissionRefused, match="ELIGIBILITY"):
            vi.require_effect_admission("fixture", {}, context)
        native.assert_not_called()
