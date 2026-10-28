"""bin/litellm-local: vendor keys fall back to the sops vault when kubectl yields none (#7352)."""

import re
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "bin" / "litellm-local"
SRC = SCRIPT.read_text()


def _fn():
    m = re.search(r"^vault_keys_fallback\(\) \{.*?^\}\n", SRC, re.S | re.M)
    assert m, "vault_keys_fallback missing"
    return m.group(0)


def test_structure():
    assert "vault_keys_fallback" in SRC.split("unset bw_py bw_env", 1)[1]
    assert "warn  vendor lanes dropped:" in SRC
    assert 'echo "$k=$v"' not in SRC and 'echo "$v"' not in _fn()


def test_fallback_runs_with_stubbed_sops(tmp_path):
    sec = tmp_path / "secrets" / "dev"
    sec.mkdir(parents=True)
    for n in ("DEEPSEEK_API_KEY", "GROQ_API_KEY", "MCP_GATEWAY_KEY"):
        (sec / f"{n}.yaml").write_text("x")
    stub = tmp_path / "bin"
    stub.mkdir()
    sops = stub / "sops"
    sops.write_text(
        '#!/bin/sh\n[ "$3" = \'["GROQ_API_KEY"]\' ] && exit 1\necho SECRETVALUE\n'
    )
    sops.chmod(0o755)
    script = (
        f"HERE=/nonexistent; ESTATE_SECRETS={tmp_path}; PATH={stub}:$PATH\n{_fn()}\n"
        'vault_keys_fallback; echo "ds=${DEEPSEEK_API_KEY:-}"; echo "groq=${GROQ_API_KEY:-}"; '
        'echo "mcp=${MCP_GATEWAY_KEY:-}"'
    )
    r = subprocess.run(
        ["bash", "-c", script],
        capture_output=True,
        text=True,
        env={"PATH": "/usr/bin:/bin"},
    )
    out = r.stdout
    assert "keys   vault: 1 DEEPSEEK_API_KEY" in out
    assert "ds=SECRETVALUE" in out and "groq=\n" in out and "mcp=\n" in out
    assert (
        out.count("SECRETVALUE") == 1
    )  # the value is only the explicit probe, never logged


def test_no_sops_is_silent_noop(tmp_path):
    script = f"HERE=/nonexistent; ESTATE_SECRETS={tmp_path}; PATH=/nonexistent\n{_fn()}\nvault_keys_fallback; echo rc=$?"
    r = subprocess.run(
        ["/bin/bash", "-c", script], capture_output=True, text=True, env={}
    )
    assert "rc=0" in r.stdout and "keys" not in r.stdout
