"""Give the MiniMax speech lane a voice it knows, whatever voice the caller asked for.

WHY (measured 2026-10-14, LiteLLM 1.98.0 in the cluster router). `voice-tts` was three Groq
Orpheus deployments and nothing else, so when Groq refused -- `model_terms_required` on
canopylabs/orpheus-v1-english -- every /voice/say answered 502 and the face went silent. The
backup lane is MiniMax T2A v2 (`voice-tts-backup`), but the callers name Groq's voices: the
fleetview sidecar sends `voice: "hannah"`. LiteLLM's MiniMax adapter only renames the six OpenAI
voices and passes anything else through as `voice_id`, and MiniMax answers

    base_resp.status_code 2054 "voice id not exist"

for `hannah` on both speech-02-turbo and speech-2.6-turbo, while English_Graceful_Lady returned a
RIFF WAV in 1.2-2.3s. A voice pinned in the deployment's litellm_params does not help: the router
builds the call as {**deployment_params, "voice": <request voice>}, so the request always wins.

HOW. `async_pre_call_deployment_hook` runs after the router picked a deployment and before the
request is sent, with the deployment's own model string. On a `minimax/` speech call it swaps a
Groq voice for the MiniMax voice of the same register, and any other name MiniMax cannot know for
the face's own voice. Names MiniMax or the adapter already understand go through untouched.
"""

import logging

from litellm.integrations.custom_logger import CustomLogger

log = logging.getLogger("estate.voice-remap")

# Groq Orpheus (fleetview CLOUD_VOICES) -> MiniMax system voice, woman for woman, man for man.
# Every id here answered status_code 0 with audio on speech-02-turbo, 2026-10-14.
GROQ_TO_MINIMAX = {
    "hannah": "English_Graceful_Lady",
    "diana": "Calm_Woman",
    "autumn": "Lively_Girl",
    "troy": "Deep_Voice_Man",
    "austin": "Casual_Guy",
    "daniel": "Patient_Man",
}
# The estate face is a woman's face; a voice MiniMax has never heard of speaks as hers.
DEFAULT_MINIMAX_VOICE = GROQ_TO_MINIMAX["hannah"]
# The adapter's own OpenAI-name table (alloy, nova, ...), which it maps itself.
OPENAI_VOICES = {"alloy", "echo", "fable", "onyx", "nova", "shimmer"}


def minimax_voice(voice):
    if not isinstance(voice, str) or not voice.strip():
        return voice
    name = voice.strip()
    if name.lower() in GROQ_TO_MINIMAX:
        return GROQ_TO_MINIMAX[name.lower()]
    # MiniMax system ids are capitalised (English_Graceful_Lady, Wise_Woman); an all-lowercase
    # name that is not an OpenAI one is another vendor's voice.
    if name.islower() and name.lower() not in OPENAI_VOICES:
        return DEFAULT_MINIMAX_VOICE
    return name


def _is_minimax_speech(kwargs, call_type):
    kind = getattr(call_type, "value", call_type)
    model = kwargs.get("model") or ""
    provider = kwargs.get("custom_llm_provider") or ""
    return kind in ("speech", "aspeech") and (
        provider == "minimax" or str(model).startswith("minimax/")
    )


class VoiceRemap(CustomLogger):
    async def async_pre_call_deployment_hook(self, kwargs, call_type):
        if not _is_minimax_speech(kwargs, call_type):
            return None
        asked = kwargs.get("voice")
        spoken = minimax_voice(asked)
        if spoken == asked:
            return None
        log.info("voice-remap minimax: %s -> %s", asked, spoken)
        return {**kwargs, "voice": spoken}


proxy_handler_instance = VoiceRemap()
