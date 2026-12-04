"""The founder surface's Kokoro voice: token, clause bounds and WAV shape (2026-12-04)."""

from __future__ import annotations

import hmac
import sys
import wave
from hashlib import sha256
from io import BytesIO
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "platform/kokoro-voice"))

import voice_core  # noqa: E402


def test_token_is_the_edges_derivation():
    expected = hmac.new(
        b"read-token", b"estate-kokoro-voice:say:v1", sha256
    ).hexdigest()
    assert voice_core.token_for("read-token") == expected


def test_only_the_exact_bearer_passes():
    t = voice_core.token_for("r")
    assert voice_core.authorized(f"Bearer {t}", t)
    assert not voice_core.authorized(f"Bearer {t}x", t)
    assert not voice_core.authorized(None, t)
    assert not voice_core.authorized(f"Bearer {t}", "")


def test_clause_is_bounded_and_voiced():
    assert voice_core.clause({"text": "  \n "}) is None
    c = voice_core.clause({"text": "x" * 5000, "voice": "robot", "speed": 7})
    assert (
        len(c["text"]) == voice_core.MAX_CHARS
        and c["voice"] == "af_heart"
        and c["speed"] == 1.3
    )
    assert voice_core.clause({"text": "hi", "voice": "bf_emma"})["lang"] == "en-gb"


def test_wav_is_16bit_mono_at_the_model_rate():
    data = voice_core.wav_bytes([0.0, 0.5, -0.5, 2.0], 24000)
    with wave.open(BytesIO(data)) as w:
        assert (
            w.getnchannels(),
            w.getsampwidth(),
            w.getframerate(),
            w.getnframes(),
        ) == (1, 2, 24000, 4)
