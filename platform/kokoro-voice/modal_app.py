"""estate-kokoro-voice: Kokoro-82M for the founder surface, scale-to-zero on Modal (zero spend
inside the free credit). Deployed only by .github/workflows/kokoro-voice-release.yml.

POST /say {text, voice, speed} -> audio/wav   (Bearer token derived from the live-state read token)
GET  /health                    -> {ok, engine, voices}   (public: it names no secret or voice data)

Names come from the environment so bin/idp-rehearse-kokoro can deploy this exact commit under its
own app with NO secret mounted (idp#9198: a rehearsal never writes or mounts a secret it does not
own). With no token every /say answers 401, fail closed; /health still proves the model loaded.
"""

from __future__ import annotations

import os

import modal

MODEL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"
VOICES_BIN = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin"

APP_NAME = os.environ.get("KOKORO_MODAL_APP") or "estate-kokoro-voice"
SECRET_NAME = os.environ.get("KOKORO_MODAL_SECRET", "estate-kokoro-voice")

# The container re-imports this file with none of the deploying shell's environment. The names
# travel in the image so the function it rebuilds is the one that was deployed: a rehearsal
# deployed with no secret must not come up asking for the live one.
image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install("kokoro-onnx>=0.4.7,<0.6", "fastapi[standard]>=0.115,<1", "numpy<3")
    .run_commands(
        "mkdir -p /models",
        f"python -c \"import urllib.request as u; u.urlretrieve('{MODEL}', '/models/kokoro.onnx')\"",
        f"python -c \"import urllib.request as u; u.urlretrieve('{VOICES_BIN}', '/models/voices.bin')\"",
    )
    .env({"KOKORO_MODAL_APP": APP_NAME, "KOKORO_MODAL_SECRET": SECRET_NAME})
    .add_local_python_source("voice_core")
)


app = modal.App(APP_NAME)


@app.function(image=image, cpu=2.0, memory=2048, timeout=300)
def selftest() -> dict:
    """Load the model and speak one clause, exactly as web() will, with no HTTP in between.

    bin/idp-rehearse-kokoro runs this before every deploy, so a container that cannot start
    fails the gate with its own traceback in the log instead of an HTTP 500 with no reason
    (submit-gate run 47431272148).
    """
    from kokoro_onnx import Kokoro

    import voice_core

    tts = Kokoro("/models/kokoro.onnx", "/models/voices.bin")
    c = voice_core.clause({"text": "Ready."})
    samples, rate = tts.create(
        c["text"], voice=c["voice"], speed=c["speed"], lang=c["lang"]
    )
    out = {
        "voice": c["voice"],
        "sample_rate": rate,
        "samples": len(samples),
        "wav_bytes": len(voice_core.wav_bytes(samples, rate)),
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
    from fastapi import FastAPI, Request, Response
    from fastapi.responses import JSONResponse
    from kokoro_onnx import Kokoro

    import voice_core

    tts = Kokoro("/models/kokoro.onnx", "/models/voices.bin")
    expected = os.environ.get("KOKORO_VOICE_TOKEN", "")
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
