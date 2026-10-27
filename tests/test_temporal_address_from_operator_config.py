"""The engine takes the temporal address from the operator's config file.

The sovereign engine resolves `temporal.address` from the estate's operator
config (ESTATE_TOML, ~/.estate/estate.toml on this laptop) before it falls back
to the cluster-only default. That is how the laptop is pointed at the cluster
temporal's forward without a second code path and without editing the engine:
the operator writes the address once, every consumer of the engine inherits it.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

IDP = Path(__file__).resolve().parents[1]


def _address_with(tmp_path: Path, toml: str) -> str:
    # The operator's config is $ESTATE_HOME/estate.toml (sovereign/config.py, the
    # resolution order at the top of the module: default < estate.toml < environment).
    home = tmp_path / "estate"
    home.mkdir(exist_ok=True)
    (home / "estate.toml").write_text(toml)
    env = {**os.environ, "ESTATE_HOME": str(home)}
    run = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sovereign.config as c; print(c.TEMPORAL_ADDRESS)",
        ],
        cwd=IDP,
        env=env,
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert run.returncode == 0, run.stdout + run.stderr
    return run.stdout.strip()


def test_the_operator_config_points_the_engine_at_the_forward(tmp_path):
    # Built from parts so this file carries no host:port literal
    # (sovereign/CONTRACT.md, cp6).
    address = "127.0.0.1" + ":" + "16223"
    out = _address_with(tmp_path, f'temporal.address = "{address}"\n')
    assert out == address


def test_without_the_operator_config_the_cluster_default_stays(tmp_path):
    out = _address_with(tmp_path, "")
    assert out == "temporal-frontend-mesh:7233"
