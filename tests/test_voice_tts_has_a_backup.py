"""voice-tts must have somewhere to go when Groq will not speak.

2026-10-14: Groq answered every Orpheus call 400 `model_terms_required`, the voice-tts group was
three Groq deployments with no fallback, and every /voice/say on the face answered 502. The backup
is MiniMax (`voice-tts-backup`), which rejects Groq's voice names, so voice_remap.py has to be
loaded wherever the backup is routed to.
"""

from __future__ import annotations

import asyncio
import importlib.util
import os

import pytest
import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIGS = ["platform/llm/config.yaml", "llm/config.yaml"]
MODULE_PATH = os.path.join(ROOT, "platform", "llm", "voice_remap.py")


def _load_config(rel):
    with open(os.path.join(ROOT, rel)) as f:
        return yaml.safe_load(f)


def _group(cfg, name):
    return [m for m in cfg["model_list"] if m["model_name"] == name]


@pytest.mark.parametrize("rel", CONFIGS)
def test_voice_tts_falls_back_to_a_speech_lane_off_groq(rel):
    cfg = _load_config(rel)
    chains = {
        k: v for row in cfg["router_settings"]["fallbacks"] for k, v in row.items()
    }
    assert chains.get("voice-tts") == ["voice-tts-backup"], rel
    backup = _group(cfg, "voice-tts-backup")
    assert backup, rel
    for m in backup:
        assert m["model_info"]["mode"] == "audio_speech"
        assert "groq" not in str(m["litellm_params"]).lower()
    primary = _group(cfg, "voice-tts")
    assert primary and all(m["model_info"]["mode"] == "audio_speech" for m in primary)


@pytest.mark.parametrize("rel", CONFIGS)
def test_the_voice_remap_is_loaded_where_the_backup_is_routed(rel):
    callbacks = _load_config(rel)["litellm_settings"]["callbacks"]
    assert "voice_remap.proxy_handler_instance" in callbacks, rel


def test_the_cluster_router_ships_the_module():
    kust = _load_config("platform/llm/kustomization.yaml")
    files = {
        f
        for g in kust["configMapGenerator"]
        if g["name"] == "litellm-request-ceiling"
        for f in g["files"]
    }
    assert "voice_remap.py" in files
    with open(os.path.join(ROOT, "bin/litellm-local")) as f:
        assert "voice_remap.py" in f.read()


def _hook():
    pytest.importorskip("litellm.integrations.custom_logger")
    spec = importlib.util.spec_from_file_location("voice_remap", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _run(mod, model, voice, call_type="aspeech"):
    return asyncio.run(
        mod.proxy_handler_instance.async_pre_call_deployment_hook(
            {"model": model, "voice": voice, "input": "hi"}, call_type
        )
    )


@pytest.mark.parametrize(
    ("asked", "spoken"),
    [
        ("hannah", "English_Graceful_Lady"),
        ("troy", "Deep_Voice_Man"),
        ("Daniel", "Patient_Man"),
        ("af_aoede", "English_Graceful_Lady"),
    ],
)
def test_a_groq_voice_becomes_a_minimax_voice(asked, spoken):
    out = _run(_hook(), "minimax/speech-02-turbo", asked)
    assert out["voice"] == spoken


@pytest.mark.parametrize("voice", ["Wise_Woman", "nova", ""])
def test_a_voice_minimax_knows_goes_through(voice):
    assert _run(_hook(), "minimax/speech-02-turbo", voice) is None


def test_groq_and_chat_calls_are_left_alone():
    mod = _hook()
    assert _run(mod, "openai/canopylabs/orpheus-v1-english", "hannah") is None
    assert _run(mod, "minimax/MiniMax-M2", "hannah", "acompletion") is None
