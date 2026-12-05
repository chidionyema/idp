"""A session learns at its start what it can submit and where its work goes (founder P0, 2026-12-04).

idp#8719: a session with another ruff and no package network could not commit Python; a session
that cannot push strands its work. The preflight names the capability gap by machine and routes
the work: the cloud door when only a local tool is unpinned, an authorised executor when the
session cannot submit at all. It never disables a hook.
"""

import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
TOOL = REPO / "bin" / "estate-session-preflight"


def stub(tmp_path, name, body):
    path = tmp_path / name
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o755)
    return str(path)


def run(tmp_path, git_ok=True, gh_ok=True, ruff="0.15.18", yamllint="1.37.1"):
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    for name, version in (("ruff", ruff), ("yamllint", yamllint)):
        if version:
            stub(bindir, name, 'echo "%s %s"' % (name, version))
    env = {
        "PATH": "%s:/usr/bin:/bin" % bindir,
        "ESTATE_PREFLIGHT_GIT": stub(tmp_path, "git", "exit %d" % (0 if git_ok else 1)),
        "ESTATE_PREFLIGHT_GH": stub(tmp_path, "gh", "exit %d" % (0 if gh_ok else 1)),
    }
    done = subprocess.run(
        ["bash", str(TOOL)], capture_output=True, text=True, env=env, timeout=60
    )
    return done.returncode, done.stdout


def test_a_session_matching_the_pins_is_ready(tmp_path):
    rc, out = run(tmp_path)
    assert rc == 0, out
    assert "ok     toolchain.ruff" in out
    assert "ROUTE  submit-door" in out


def test_another_ruff_defers_to_the_cloud_door_and_does_not_refuse(tmp_path):
    rc, out = run(tmp_path, ruff="0.16.9")
    assert rc == 0, out
    assert "DEFER  toolchain.ruff  have 0.16.9, pinned 0.15.18" in out
    assert "ROUTE  submit-door" in out


def test_a_missing_tool_defers_too(tmp_path):
    rc, out = run(tmp_path, yamllint=None)
    assert rc == 0, out
    assert "DEFER  toolchain.yamllint  not installed" in out


def test_a_session_that_cannot_push_transfers_its_obligation(tmp_path):
    rc, out = run(tmp_path, git_ok=False)
    assert rc == 3, out
    assert "BLIND  permissions.git" in out
    assert "ROUTE  transfer" in out
    assert "git bundle create" in out


def test_no_rest_access_transfers_too(tmp_path):
    rc, out = run(tmp_path, gh_ok=False)
    assert rc == 3, out
    assert "BLIND  permissions.rest" in out


def test_hooks_are_never_disabled_by_the_route(tmp_path):
    _, out = run(tmp_path, ruff="0.16.9")
    assert "hooks  never disabled" in out
    assert "--no-verify" not in out
