"""router-doctor names the lanes the laptop router dropped (idp#7352) and stops naming the
lanes it never dropped.

Measured 2026-10-28: 19 OKE lanes were absent from the laptop's rendered config (keys unreadable
while the cluster was down) and the doctor reported healthy because it only looked for 3 names.

Measured 2026-10-31: the doctor read a 2026-09-29 leftover in ~/.estate/litellm-local instead
of the config the router actually serves (~/.estate/router-state/config.runtime.yaml), and it
compared a quoted lane name ("claude-*") against an unquoted one (claude-*). Both made it
report a dropped lane every 120 s and "heal" it by reinstalling -- restarting -- a router that
was serving every call. The tests below are the falsifiers for that defect class.
"""

import importlib.machinery
import importlib.util
import json
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "platform/estate/libexec/router-doctor.py"

RUNTIME = (
    "- model_name: claude-*\n"
    "- model_name: efficiency_gateway\n"
    "- model_name: anthropic_beta_passthrough\n"
    "- model_name: default\n"
)


def load():
    loader = importlib.machinery.SourceFileLoader("router_doctor", str(SRC))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    m = importlib.util.module_from_spec(spec)
    loader.exec_module(m)
    return m


def _router(
    tmp_path, monkeypatch, runtime=RUNTIME, lanes=None, source=None, stage_runtime=None
):
    """A fake router: a live state directory and a stage directory with a leftover copy."""
    m = load()
    stage = tmp_path / "stage"
    stage.mkdir(exist_ok=True)
    (stage / "config.runtime.yaml").write_text(
        stage_runtime if stage_runtime is not None else runtime
    )
    if source is not None:
        (stage / "config.yaml").write_text(source)
    state = tmp_path / "state"
    state.mkdir(exist_ok=True)
    (state / "config.runtime.yaml").write_text(runtime)
    if lanes is not None:
        (state / "lanes.json").write_text(json.dumps(lanes))
    monkeypatch.setattr(m, "STAGE", stage)
    monkeypatch.setattr(m, "STATE", state)
    monkeypatch.setattr(m, "RUNCFG", state / "config.runtime.yaml")
    monkeypatch.setattr(m, "LANES", state / "lanes.json")
    return m


def test_dropped_lanes_are_named():
    m = load()
    source = "- model_name: minimax\n- model_name: deepseek\n- model_name: default\n"
    runtime = "- model_name: default\n"
    assert m.dropped_lanes(source, runtime) == ["deepseek", "minimax"]


def test_nothing_dropped_is_empty():
    m = load()
    s = "- model_name: default\n"
    assert m.dropped_lanes(s, s) == []


def test_a_lane_refused_with_a_reason_is_not_dropped():
    """A credential that is absent makes the renderer refuse the lane WITH A REASON.
    That is a visible refusal, not a lane dropped at render."""
    m = load()
    source = "- model_name: minimax\n- model_name: glm\n"
    runtime = "- model_name: minimax\n"
    assert m.dropped_lanes(source, runtime) == ["glm"]
    assert m.dropped_lanes(source, runtime, refused=["glm"]) == []


def test_a_quoted_and_an_unquoted_lane_name_are_the_same_lane():
    m = load()
    source = '- model_name: "claude-*"\n- model_name: minimax\n'
    runtime = "- model_name: claude-*\n"
    assert m.dropped_lanes(source, runtime) == ["minimax"]


def test_a_trailing_comment_is_not_part_of_the_lane_name():
    m = load()
    assert m.lane_names("- model_name: minimax  # the cheap lane\n") == ["minimax"]
    assert m.lane_names("- model_name: minimax\n") == ["minimax"]


def test_check_lanes_fails_and_names_when_lane_dropped(tmp_path, monkeypatch):
    m = _router(
        tmp_path,
        monkeypatch,
        runtime="- model_name: claude-*\n"
        "- model_name: efficiency_gateway\n"
        "- model_name: anthropic_beta_passthrough\n",
        lanes={
            "served": ["claude-*"],
            "declared": ["minimax", "claude-*"],
            "refused": [],
        },
        source="- model_name: minimax\n- model_name: claude-*\n",
    )
    ok, why = m.check_lanes()
    assert ok is False and "minimax" in why


def test_check_lanes_passes_when_every_declared_lane_is_served(tmp_path, monkeypatch):
    m = _router(
        tmp_path,
        monkeypatch,
        lanes={
            "served": ["claude-*", "efficiency_gateway", "minimax"],
            "declared": ["minimax", "claude-*"],
            "refused": [],
        },
        source="- model_name: minimax\n- model_name: claude-*\n",
    )
    ok, why = m.check_lanes()
    assert ok is True, why


def test_check_lanes_passes_when_a_lane_is_refused_with_a_reason(tmp_path, monkeypatch):
    m = _router(
        tmp_path,
        monkeypatch,
        lanes={
            "served": ["claude-*"],
            "declared": ["glm", "claude-*"],
            "refused": [{"lane": "glm", "reason": "credential ZAI_API_KEY absent"}],
        },
        source="- model_name: glm\n- model_name: claude-*\n",
    )
    ok, why = m.check_lanes()
    assert ok is True, why
    assert "refused with a reason" in why


def test_the_stale_stage_copy_is_not_the_truth(tmp_path, monkeypatch):
    """The stage directory holds a 2026-09-29 leftover with nine lanes. The live render is the
    one the router serves. The doctor must read the live one."""
    m = _router(
        tmp_path,
        monkeypatch,
        runtime=RUNTIME,
        lanes={
            "served": [
                "claude-*",
                "efficiency_gateway",
                "anthropic_beta_passthrough",
                "default",
            ],
            "declared": ["claude-*", "default"],
            "refused": [],
        },
        source="- model_name: claude-*\n- model_name: default\n",
        stage_runtime="- model_name: default\n",  # the leftover: no claude-* lane
    )
    ok, why = m.check_lanes()
    assert ok is True, why


def test_a_missing_rendered_config_fails_without_falling_back_to_the_stage_copy(
    tmp_path, monkeypatch
):
    m = _router(
        tmp_path,
        monkeypatch,
        runtime=RUNTIME,
        lanes={"served": ["claude-*"], "declared": ["claude-*"], "refused": []},
        source="- model_name: claude-*\n",
    )
    monkeypatch.setattr(m, "RUNCFG", tmp_path / "state/absent.yaml")
    ok, why = m.check_lanes()
    assert ok is False
    assert "absent.yaml" in why
