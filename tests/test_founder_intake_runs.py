"""The founder's instruction store must be runnable: it sat at mode 644 and failed 'Permission denied'."""

import os
import subprocess
from pathlib import Path

BIN = Path(__file__).resolve().parents[1] / "bin" / "estate-founder-intake"


def test_intake_is_executable_and_classifies():
    assert os.access(BIN, os.X_OK), "bin/estate-founder-intake is not executable"
    r = subprocess.run(
        [
            str(BIN),
            "--json",
            "--no-publish",
            "--text",
            "Never repeat yourself. Close the loop.",
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert r.returncode == 0, r.stderr
    assert '"fingerprint"' in r.stdout and '"sentences"' in r.stdout


def test_repeat_hit_is_reported_not_crashed(tmp_path):
    """Regression: the CLI read 'similarity'/'text' while find_repeat returns 'score'/'earlier'; any real hit crashed."""
    env = {**os.environ, "ESTATE_HOME": str(tmp_path), "HOME": str(tmp_path)}
    text = "Never repeat yourself and close the loop on every instruction."
    subprocess.run(
        [str(BIN), "--no-publish", "--text", text],
        env=env,
        capture_output=True,
        timeout=60,
    )
    r = subprocess.run(
        [str(BIN), "--repeat", text],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert "Traceback" not in r.stderr, r.stderr
    assert r.returncode == 2 and r.stdout.startswith("REPEAT")


def test_same_second_instruction_burst_preserves_individual_identity(monkeypatch, tmp_path):
    import hashlib

    monkeypatch.syspath_prepend(str(BIN.parents[1] / "platform" / "estate"))
    from governance import founder_intake, ledger

    monkeypatch.setenv("ESTATE_GOVERNANCE_HOME", str(tmp_path))
    monkeypatch.setattr(ledger, "now", lambda: "2026-11-30T13:00:00Z")
    prompts = [
        "inspect before deploy" if i % 2 == 0 else "deploy before inspect"
        for i in range(30)
    ]
    records = [
        founder_intake.intake(
            prompt, session=f"session-{i % 3}", publish_to_memory=False
        )
        for i, prompt in enumerate(prompts)
    ]
    stored = ledger.read_jsonl(ledger.prompts_path())
    assert len(stored) == len(records) == 30
    assert len({record["fingerprint"] for record in records}) == 1
    assert len({record["id"] for record in records}) == 30
    assert [record["id"] for record in stored] == [
        record["id"] for record in records
    ]
    assert [record["text"] for record in stored] == prompts
    assert all(
        record["instruction_sha256"] == hashlib.sha256(prompt.encode("utf-8")).hexdigest()
        for record, prompt in zip(stored, prompts)
    )
    assert all(record["repeat_of"] for record in records[1:])
