"""#8825: bin/idp-flux-bootstrap refuses OKE before it calls any cloud or cluster tool."""

import pathlib
import stat
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "bin" / "idp-flux-bootstrap"
TOOLS = ("flux", "oci", "kubectl", "tofu", "sops")


def _fake_path(tmp_path: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path]:
    bindir = tmp_path / "bin"
    bindir.mkdir()
    marker = tmp_path / "called"
    for name in TOOLS:
        tool = bindir / name
        tool.write_text(f'#!/bin/sh\necho {name} >> "{marker}"\nexit 0\n')
        tool.chmod(stat.S_IRWXU)
    return bindir, marker


def test_bootstrap_refuses_oke_before_any_tool(tmp_path: pathlib.Path) -> None:
    bindir, marker = _fake_path(tmp_path)
    proc = subprocess.run(
        ["/bin/bash", str(SCRIPT)],
        capture_output=True,
        text=True,
        timeout=20,
        env={"PATH": f"{bindir}:/usr/bin:/bin", "HOME": str(tmp_path)},
        check=False,
    )
    assert proc.returncode == 78, proc.stderr
    assert "REFUSED: OKE is retired" in proc.stderr
    assert "0048" in proc.stderr
    assert not marker.exists(), marker.read_text()


def test_refusal_is_the_first_command() -> None:
    lines = SCRIPT.read_text().splitlines()
    start = lines.index("set -euo pipefail") + 1
    body = [
        ln.strip()
        for ln in lines[start:]
        if ln.strip() and not ln.strip().startswith("#")
    ]
    assert body[0].startswith("printf '%s\\n' 'REFUSED: OKE is retired"), body[0]
    assert body[1] == "exit 78", body[1]
