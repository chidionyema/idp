"""Kokoro voice core: the pure parts of the founder surface's voice (no Modal, no model).

The edge (platform/estate-live-state/src/kokoro-voice.mjs) sends one clause with a token derived
from the live-state read token; this checks the token, bounds the clause and turns Kokoro's float
samples into a 16-bit mono WAV the browser decodes. Kept apart from modal_app.py so every rule here
is unit-tested without the 88MB model.
"""

from __future__ import annotations

import hmac
import io
import re
import wave
from hashlib import sha256

LABEL = b"estate-kokoro-voice:say:v1"
VOICES = (
    "af_heart",
    "af_bella",
    "bf_emma",
    "bf_isabella",
    "bm_george",
    "bm_lewis",
    "am_michael",
)
DEFAULT_VOICE = "af_heart"
MAX_CHARS = 600
SAMPLE_RATE = 24_000


def token_for(read_token: str) -> str:
    """HMAC-SHA256(read_token, LABEL): the same value the edge derives (kokoroToken)."""
    return hmac.new(read_token.encode(), LABEL, sha256).hexdigest()


def authorized(header: str | None, expected: str) -> bool:
    if not expected or not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[7:], expected)


def clause(body: dict) -> dict | None:
    text = re.sub(
        r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]+", " ", str(body.get("text", "")))
    ).strip()[:MAX_CHARS]
    if not text:
        return None
    voice = body.get("voice") if body.get("voice") in VOICES else DEFAULT_VOICE
    try:
        speed = min(1.3, max(0.8, float(body.get("speed", 1.0))))
    except (TypeError, ValueError):
        speed = 1.0
    lang = "en-gb" if voice.startswith("b") else "en-us"
    return {"text": text, "voice": voice, "speed": speed, "lang": lang}


def wav_bytes(samples, sample_rate: int = SAMPLE_RATE) -> bytes:
    """Float samples in [-1, 1] -> 16-bit PCM mono WAV."""
    pcm = bytearray()
    for x in samples:
        v = max(-1.0, min(1.0, float(x)))
        pcm += int(v * 32767).to_bytes(2, "little", signed=True)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(bytes(pcm))
    return buf.getvalue()
