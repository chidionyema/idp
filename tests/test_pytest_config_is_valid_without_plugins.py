"""idp#9130: every [tool.pytest.ini_options] key must be one bare pytest understands.

PR #9150 put `timeout = 900` (a pytest-timeout key) in pyproject.toml. production-readiness installs
pytest alone and runs --strict-config, so it died with "ERROR: Unknown config option: timeout"
before a single test ran. The suite timeout now travels as PYTEST_TIMEOUT from the root conftest.
"""

import os
import subprocess
import sys
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OPTIONAL_PLUGINS = (
    "timeout",
    "xdist",
    "xdist.looponfail",
    "pytest_bdd",
    "asyncio",
    "anyio",
)


def _collect_with_bare_pytest(tmp_path: Path) -> subprocess.CompletedProcess:
    probe = tmp_path / "test_probe.py"
    probe.write_text(textwrap.dedent("def test_probe():\n    pass\n"))
    disable = [arg for name in OPTIONAL_PLUGINS for arg in ("-p", f"no:{name}")]
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTEST_")}
    return subprocess.run(
        [
            sys.executable,
            "-B",
            "-m",
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            "--strict-config",
            "--strict-markers",
            "--co",
            *disable,
            "--rootdir",
            str(ROOT),
            "-c",
            str(ROOT / "pyproject.toml"),
            str(probe),
        ],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def test_bare_pytest_accepts_the_repository_config(tmp_path):
    run = _collect_with_bare_pytest(tmp_path)
    assert run.returncode == 0, run.stdout[-2000:] + run.stderr[-2000:]


def test_the_suite_timeout_travels_as_the_plugin_environment_variable():
    conftest = (ROOT / "conftest.py").read_text()
    assert 'os.environ.setdefault("PYTEST_TIMEOUT"' in conftest
    pyproject = (ROOT / "pyproject.toml").read_text()
    section = pyproject.split("[tool.pytest.ini_options]", 1)[1].split("\n[", 1)[0]
    keys = [
        line.split("=", 1)[0].strip()
        for line in section.splitlines()
        if "=" in line and not line.lstrip().startswith("#")
    ]
    assert "timeout" not in keys, keys


def test_a_hung_test_is_dumped_whole_and_ends_the_run():
    """The conftest picks pytest-timeout's thread method unless the caller chose one."""
    import importlib.util
    from types import SimpleNamespace

    spec = importlib.util.spec_from_file_location("root_conftest", ROOT / "conftest.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.pytest_configure.pytest_impl["tryfirst"] is True

    unset = SimpleNamespace(option=SimpleNamespace(timeout_method=None))
    module.pytest_configure(unset)
    assert unset.option.timeout_method == "thread"

    chosen = SimpleNamespace(option=SimpleNamespace(timeout_method="signal"))
    module.pytest_configure(chosen)
    assert chosen.option.timeout_method == "signal"

    without_plugin = SimpleNamespace(option=SimpleNamespace())
    module.pytest_configure(without_plugin)
    assert not hasattr(without_plugin.option, "timeout_method")
