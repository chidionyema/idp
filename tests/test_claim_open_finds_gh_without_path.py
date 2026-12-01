"""A door must find its own tools, not depend on the caller's PATH.

Measured 2026-11-11: the executor runs with a PATH that omits `~/.local/bin`, where `gh` lives on
this machine. Two doors failed differently on the same missing lookup, and the quieter one was the
worse one:

  * `bin/claim-open` called a bare `gh`, so every claim attempt died with
        FileNotFoundError: [Errno 2] No such file or directory: 'gh'
    -- loud, and each agent hand-wrapped it (absolute path here, `export PATH` there), which is the
    environment-fighting defect class rather than a fix.

  * `platform/estate/memory/focus.py` called `shutil.which("gh")` and returned `None` when it was
    not found. The write-guard read that as "there are no claims" and refused EVERY edit in the
    estate, for a reason it could not show. An empty result indistinguishable from a real absence:
    the guard failed closed into a total stop, silently.

These tests grade the resolution, which is the whole defect. They do not post a claim: that needs a
network and a live issue, and a gate that depends on GitHub is not a gate.

2026-12-01, idp#8949: the environment is built here, not assumed. The first version used
PATH=/usr/bin:/bin and assumed gh was not in it. That held on the Mac where the defect was measured,
but GitHub's Ubuntu runners ship gh as /usr/bin/gh, so the falsifier failed on every runner and the
resolver tests passed without reaching their fallback. Now HOME is a temp dir whose ~/.local/bin
holds a planted gh, and PATH is an empty dir. A resolver passes only by returning that planted file.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLAIM_OPEN = REPO / "bin" / "claim-open"
FOCUS = REPO / "platform" / "estate" / "memory" / "focus.py"
PYTHON = "/usr/bin/python3"


def _bare_env(tmp_path: Path) -> tuple[dict[str, str], str]:
    """A PATH that holds nothing, and a HOME whose ~/.local/bin holds the only gh there is.

    This is the executor's situation when the defect was measured, rebuilt on any machine: gh lives
    in ~/.local/bin and the process's PATH does not reach it.
    """
    empty = tmp_path / "empty-path"
    empty.mkdir()
    planted = tmp_path / "home" / ".local" / "bin" / "gh"
    planted.parent.mkdir(parents=True)
    planted.write_text("#!/bin/sh\necho planted-gh\n")
    planted.chmod(0o755)
    return {**os.environ, "HOME": str(tmp_path / "home"), "PATH": str(empty)}, str(
        planted
    )


def _run(script: str, env: dict[str, str]) -> str:
    out = subprocess.run(  # noqa: S603 - fixed argv, no shell string
        [PYTHON, "-c", script],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    assert out.returncode == 0, f"probe failed: {out.stderr[-800:]}"
    return out.stdout.strip()


def _load(source: Path) -> str:
    return (
        "import importlib.machinery, types\n"
        "m = types.ModuleType('probe')\n"
        f"m.__file__ = {str(source)!r}\n"
        f"importlib.machinery.SourceFileLoader('probe', {str(source)!r}).exec_module(m)\n"
    )


def test_the_bare_path_really_cannot_see_gh(tmp_path: Path) -> None:
    """The falsifier: in the environment the other tests use, a bare `gh` is unresolvable.

    Without this, the other tests could pass for the wrong reason -- because the machine happened
    to put gh somewhere the PATH can see, not because the resolver did the work.
    """
    env, _ = _bare_env(tmp_path)
    found = _run("import shutil;print(shutil.which('gh') or '')", env)
    assert found == "", f"gh is visible on the test's empty PATH as {found!r}"


def test_claim_open_invokes_an_absolute_gh(tmp_path: Path) -> None:
    """The caller must not invoke a bare name, because a bare name is what broke."""
    src = CLAIM_OPEN.read_text()
    assert 'run(["gh", *a])' not in src, (
        "claim-open is back to invoking a bare 'gh'; on the executor's PATH that raises "
        "FileNotFoundError and every session hand-wraps it again"
    )
    env, planted = _bare_env(tmp_path)
    gh = _run(_load(CLAIM_OPEN) + "print(getattr(m, 'GH', ''))\n", env)
    assert gh == planted, (
        f"claim-open resolved GH to {gh!r}, not the gh in ~/.local/bin ({planted!r})"
    )


def test_focus_resolves_gh_where_shutil_which_would_fail(tmp_path: Path) -> None:
    """focus.py must find gh even though `shutil.which` cannot, or the guard goes dark."""
    src = FOCUS.read_text()
    assert 'gh = shutil.which("gh")' not in src, (
        "focus.py is back to a bare shutil.which('gh'); on the executor's PATH that returns None "
        "and the write-guard reads it as 'no claims' and refuses every edit in the estate"
    )
    assert "resolve_tool(" in src, (
        "focus.py has no resolver; it cannot find gh off the PATH"
    )
    env, planted = _bare_env(tmp_path)
    gh = _run(_load(FOCUS) + "print(m.resolve_tool('gh'))\n", env)
    assert gh == planted, (
        f"focus.py resolved gh to {gh!r}, not the gh in ~/.local/bin ({planted!r})"
    )
