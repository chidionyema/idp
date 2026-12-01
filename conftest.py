"""crew#85, 2026-08-25: load 236 on a 16 GB Mac while Chrome, agent scans and a pytest suite ran
at the same priority. Row 1 of that issue: a suite started from an interactive session must not
compete with the founder's foreground work. pytest loads this root conftest before collection,
so every run of this suite, from any checkout, any shell and any agent, lowers its own priority
first. `nice` on the command line was the rule that depended on every caller remembering it.

2026-08-29: estate#13 put the operator's git hooks on `core.hooksPath` in the global config, so
every `git commit` on the Mac runs python-strict and shell-strict, including the commits a test
makes inside its own throwaway repo. `sovereign/tests/test_incident_r29_spec_gate.py` commits a
fixture `.py` that ruff format rejects, and the pre-push hook refused an unrelated branch on it
(this session, 12:0xZ). CI has no global hooks, so the same test was green there: a red only
the Mac can see. A fixture repository is a test's own data, not the operator's checkout: the
suite copies the operator's global config (credentials, identity, aliases
stay) and points the hooks directory at an empty one. `GIT_CONFIG_GLOBAL` is set once here,
before collection, so every git the suite spawns inherits it."""

import os
import sys
import tempfile
from pathlib import Path

import pytest

SUITE_NICE = 10

# 2026-10-31: the suite inherited the repository it was told to use. In a linked worktree,
# git exports GIT_DIR to the pre-push hook, and every `git init` a test makes inherits it:
# git then re-initialises THAT directory as a bare repository, writes `core.bare = true`
# into it, and never creates the repository the test asked for. Measured in /tmp/gitdirtest:
# `core.bare` went false -> true, the temporary directory stayed empty, and the following
# `git commit --allow-empty` exited 128 with "not a git repository". That is how the shared
# repository was corrupted and how the pre-push language gate failed.
# These are the variables git honours when it is told where the repository is. They are
# removed here, at the earliest layer every test passes through, so that every `git init` a
# test makes creates the repository it meant to create. GIT_CONFIG_GLOBAL is untouched: it
# names a configuration, not a location, and the suite sets it on purpose just below.
GIT_REPOSITORY_LOCATION_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
)


def _sanitize_git_repository_environment() -> list[str]:
    """Remove the inherited repository-location variables. Returns the names removed."""
    removed = [name for name in GIT_REPOSITORY_LOCATION_VARS if name in os.environ]
    for name in removed:
        os.environ.pop(name, None)
    return removed


REMOVED_GIT_LOCATION_VARS = _sanitize_git_repository_environment()

if os.getpriority(os.PRIO_PROCESS, 0) < SUITE_NICE:
    os.nice(SUITE_NICE - os.getpriority(os.PRIO_PROCESS, 0))


def _git_config_without_operator_hooks() -> Path:
    """The operator's global config, copied verbatim, then the hooks directory overridden
    (last value wins). A copy rather than an `[include]`: git 2.39 on the Mac did not follow
    the include from a file named by GIT_CONFIG_GLOBAL, and credentials must not drop."""
    home = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    real = [
        p for p in (home / "git" / "config", Path.home() / ".gitconfig") if p.is_file()
    ]
    root = Path(tempfile.mkdtemp(prefix="idp-suite-git-"))
    (root / "hooks").mkdir()
    text = "".join(p.read_text() + "\n" for p in real)
    text += f"[core]\n\thooksPath = {root / 'hooks'}\n"
    cfg = root / "gitconfig"
    cfg.write_text(text)
    return cfg


if "GIT_CONFIG_GLOBAL" not in os.environ:
    os.environ["GIT_CONFIG_GLOBAL"] = str(_git_config_without_operator_hooks())


# 2026-11-30: a test of the Greenlane dialled the real event bus. GitHubBackend.report() calls
# _announce(), which runs asyncio.run(nats.connect("nats://127.0.0.1:4222") + publish). Where
# nats-py is installed (every GitHub runner: sovereign/requirements-dev.txt pulls it in through
# backstage/plugins/fleetview-backend) that call sat in selectors.poll until the job died: lane-tests
# held 12-25 min on four lanes, named by the per-test ceiling as
# test_greenlane_github.py::test_statuses_map_the_engines_verdicts (run 46450536686) and
# test_greenlane_spends_no_cycle_twice.py::test_the_lane_status_links_the_failing_job_and_keeps_the_words
# (run 46452027802). On the Mac nats-py is absent, so `import nats` failed and _announce took its
# documented missing-bus path: green there, a hang on the runner. A unit test never owns a bus, so
# every test module that holds anything from greenlane/ gets the Mac's condition, deterministically.
# A module that drives _announce on purpose fakes asyncio.run itself and never imports nats.
def _holds_the_greenlane(module) -> bool:
    """True when the test module holds anything from the greenlane package (the only caller
    of the bus there is greenlane/github.py, reached through the engine as well)."""

    def of_greenlane(name) -> bool:
        return isinstance(name, str) and (
            name == "greenlane" or name.startswith("greenlane.")
        )

    return any(
        of_greenlane(getattr(v, "__module__", None))
        or of_greenlane(getattr(v, "__name__", None))
        for v in vars(module).values()
    )


@pytest.fixture(autouse=True)
def _greenlane_tests_never_dial_the_bus(request, monkeypatch):
    module = getattr(request, "module", None)
    if module is not None and _holds_the_greenlane(module):
        monkeypatch.setitem(sys.modules, "nats", None)  # `import nats` -> ImportError
    yield
