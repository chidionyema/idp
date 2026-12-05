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


ROOT = Path(__file__).resolve().parents[1]


def _web_stack() -> tuple[str, ...]:
    """WEB_STACK as written in modal_app.py, read without importing modal."""
    import ast

    tree = ast.parse((ROOT / "platform/kokoro-voice/modal_app.py").read_text())
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == "WEB_STACK" for t in node.targets
        ):
            return tuple(ast.literal_eval(node.value))
    raise AssertionError("modal_app.py has no WEB_STACK")


def test_web_stack_is_pinned_exactly():
    # run 47437447784: a floating fastapi pulled native telemetry that crashed every request.
    stack = _web_stack()
    names = {req.split("==")[0] for req in stack}
    assert {"fastapi", "starlette", "pydantic", "httpx", "anyio"} <= names
    assert all(req.count("==") == 1 and not set("<>~!*,[") & set(req) for req in stack)
    src = (ROOT / "platform/kokoro-voice/modal_app.py").read_text()
    install = [ln for ln in src.splitlines() if ".pip_install(" in ln]
    assert install and all("*WEB_STACK" in ln and "fastapi" not in ln for ln in install)


def test_teardown_of_an_app_modal_already_stopped_is_success(tmp_path):
    import os
    import subprocess

    fake = tmp_path / "modal"
    fake.write_text(
        "#!/usr/bin/env bash\n"
        "echo \"App is already stopped. (Stopped at 2026-12-04 22:18:00+00:00 by 'x').\"\n"
        "exit 1\n"
    )
    fake.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"}
    r = subprocess.run(
        [str(ROOT / "bin/idp-rehearse-kokoro"), "teardown"],
        capture_output=True,
        text=True,
        env=env,
        timeout=20,
    )
    assert r.returncode == 0 and "already stopped" in r.stdout, r.stdout + r.stderr
    fake.write_text("#!/usr/bin/env bash\necho 'permission denied'\nexit 1\n")
    r = subprocess.run(
        [str(ROOT / "bin/idp-rehearse-kokoro"), "teardown"],
        capture_output=True,
        text=True,
        env=env,
        timeout=20,
    )
    assert r.returncode == 1 and r.stdout.startswith("FAIL"), r.stdout
