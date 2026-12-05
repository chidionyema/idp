"""estate-kokoro-voice: Kokoro-82M for the founder surface, scale-to-zero on Modal (zero spend
inside the free credit). Deployed only by .github/workflows/kokoro-voice-release.yml.

POST /say {text, voice, speed} -> audio/wav   (Bearer token derived from the live-state read token)
GET  /health                    -> {ok, engine, voices}   (public: it names no secret or voice data)

Names come from the environment so bin/idp-rehearse-kokoro can deploy this exact commit under its
own app with NO secret mounted (idp#9198: a rehearsal never writes or mounts a secret it does not
own). With no token every /say answers 401, fail closed; /health still proves the model loaded.

No `from __future__ import annotations` here: FastAPI resolves an endpoint's annotations against
module globals, and Request is imported inside the container only, so a postponed annotation made
every route fail to register and the service answer HTTP 500 (submit-gate run 47435531587, where
selftest had already loaded the model and spoken).
"""

import os

import modal

MODEL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"
VOICES_BIN = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin"

APP_NAME = os.environ.get("KOKORO_MODAL_APP") or "estate-kokoro-voice"
SECRET_NAME = os.environ.get("KOKORO_MODAL_SECRET", "estate-kokoro-voice")

# The container re-imports this file with none of the deploying shell's environment. The names
# travel in the image so the function it rebuilds is the one that was deployed: a rehearsal
# deployed with no secret must not come up asking for the live one.
#
# The web stack is pinned exactly (WEB_STACK). A floating `fastapi>=0.115,<1` resolved, at image
# build, to a release whose native ASGI telemetry calls `_logs.get_logger(name, version,
# schema_url, attributes=...)` against a logging module that takes one argument: every request,
# /health included, raised TypeError inside the app (submit-gate run 47437447784, selftest
# traceback fastapi/telemetry/_asgi.py). The same source built on a different day was a different
# service. Exact pins make the image a function of this commit; tests/test_kokoro_voice_core.py
# refuses any web-stack requirement that is not `==`.
WEB_STACK = (
    "fastapi==0.115.12",
    "starlette==0.46.2",
    "pydantic==2.11.7",
    "httpx==0.28.1",
    "anyio==4.9.0",
)
image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install("kokoro-onnx>=0.4.7,<0.6", "numpy<3", *WEB_STACK)
    .run_commands(
        "mkdir -p /models",
        f"python -c \"import urllib.request as u; u.urlretrieve('{MODEL}', '/models/kokoro.onnx')\"",
        f"python -c \"import urllib.request as u; u.urlretrieve('{VOICES_BIN}', '/models/voices.bin')\"",
    )
    .env({"KOKORO_MODAL_APP": APP_NAME, "KOKORO_MODAL_SECRET": SECRET_NAME})
    .add_local_python_source("voice_core")
)


app = modal.App(APP_NAME)


def build_api(tts, expected: str):
    """The service itself, built the same way for web() and for selftest()."""
    from fastapi import FastAPI, Request, Response
    from fastapi.responses import JSONResponse

    import voice_core

    api = FastAPI()

    @api.get("/health")
    def health():
        return {
            "ok": True,
            "engine": "kokoro-82m-int8",
            "voices": len(voice_core.VOICES),
        }

    @api.post("/say")
    async def say(request: Request):
        if not voice_core.authorized(request.headers.get("authorization"), expected):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        c = voice_core.clause(await request.json())
        if c is None:
            return JSONResponse({"error": "nothing to say"}, status_code=422)
        samples, rate = tts.create(
            c["text"], voice=c["voice"], speed=c["speed"], lang=c["lang"]
        )
        return Response(
            voice_core.wav_bytes(samples, rate),
            media_type="audio/wav",
            headers={"cache-control": "no-store"},
        )

    return api


def load_model():
    from kokoro_onnx import Kokoro

    return Kokoro("/models/kokoro.onnx", "/models/voices.bin")


@app.function(image=image, cpu=2.0, memory=2048, timeout=300)
def selftest() -> dict:
    """Stand the service up in-process and call it, exactly as a request to web() would.

    bin/idp-rehearse-kokoro runs this before every deploy, so a service that cannot start fails
    the gate with its own traceback in the log instead of an HTTP 500 with no reason: /health 200,
    /say without the token 401, and /say with a token returns a real WAV.
    """
    import secrets

    from fastapi.testclient import TestClient

    def need(ok: bool, what: str, r) -> None:
        if not ok:
            raise RuntimeError(
                f"kokoro-selftest {what}: HTTP {r.status_code} {r.text[:300]}"
            )

    token = secrets.token_urlsafe(24)
    client = TestClient(build_api(load_model(), token))
    h = client.get("/health")
    need(h.status_code == 200, "/health", h)
    refused = client.post("/say", json={"text": "Ready."})
    need(refused.status_code == 401, "/say without the token", refused)
    spoken = client.post(
        "/say", json={"text": "Ready."}, headers={"authorization": f"Bearer {token}"}
    )
    need(
        spoken.status_code == 200 and spoken.content[:4] == b"RIFF",
        "/say with the token",
        spoken,
    )
    out = {
        "health": h.json(),
        "unauthorized": refused.status_code,
        "wav_bytes": len(spoken.content),
    }
    print(f"ok      kokoro-selftest  {out}")
    return out


@app.function(
    image=image,
    secrets=[modal.Secret.from_name(SECRET_NAME)] if SECRET_NAME else [],
    cpu=2.0,
    memory=2048,
    min_containers=0,
    max_containers=2,
    scaledown_window=600,
    timeout=60,
)
@modal.concurrent(max_inputs=4)
@modal.asgi_app(label=APP_NAME)
def web():
    return build_api(load_model(), os.environ.get("KOKORO_VOICE_TOKEN", ""))
