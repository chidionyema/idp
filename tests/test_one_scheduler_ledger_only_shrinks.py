"""bin/idp-one-scheduler refuses a ledger row that main does not already have (idp#8914).

Founder, 2026-12-01: no agent may add a launchd job, cron or CronJob outside Dagster. The old
grader accepted `add it to the ledger with the reason`, so an agent did exactly that and the gate
passed. Known-bad: a ledger row absent from the base. Known-good: the same tree with the row gone.
"""

import importlib.machinery
import importlib.util
import subprocess
from pathlib import Path

BIN = Path(__file__).resolve().parents[1] / "bin" / "idp-one-scheduler"


def _load():
    loader = importlib.machinery.SourceFileLoader("idp_one_scheduler", str(BIN))
    spec = importlib.util.spec_from_loader("idp_one_scheduler", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _git(root: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)  # noqa: S603,S607


def _tree(tmp: Path, rows: list[str]) -> Path:
    (tmp / "platform/scheduling").mkdir(parents=True)
    (tmp / "launchd").mkdir()
    body = "still_outside_dagster:\n" + "".join(
        f"- job: {r}\n  kind: launchd job on the laptop\n  fold: 'x'\n" for r in rows
    )
    (tmp / "platform/scheduling/one-scheduler.yaml").write_text(body)
    for r in rows:
        (tmp / r).write_text("")
    return tmp


def _repo_with_base(tmp: Path) -> Path:
    _tree(tmp, ["launchd/old.plist.tmpl"])
    _git(tmp, "init", "-q", "-b", "main")
    _git(tmp, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A")
    _git(tmp, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base")
    return tmp


def test_a_new_ledger_row_is_refused(tmp_path, capsys, monkeypatch):
    repo = _repo_with_base(tmp_path)
    _tree_extra = repo / "launchd/new.plist.tmpl"
    _tree_extra.write_text("")
    ledger = repo / "platform/scheduling/one-scheduler.yaml"
    ledger.write_text(
        ledger.read_text() + "- job: launchd/new.plist.tmpl\n  kind: k\n  fold: 'x'\n"
    )
    monkeypatch.setenv("ONE_SCHEDULER_BASE", "main")
    monkeypatch.setattr("sys.argv", ["idp-one-scheduler", str(repo)])
    assert _load().main() == 1
    assert "ROW ADDED  launchd/new.plist.tmpl" in capsys.readouterr().out


def test_the_unchanged_ledger_passes(tmp_path, capsys, monkeypatch):
    repo = _repo_with_base(tmp_path)
    monkeypatch.setenv("ONE_SCHEDULER_BASE", "main")
    monkeypatch.setattr("sys.argv", ["idp-one-scheduler", str(repo)])
    assert _load().main() == 0
    assert "ok    sched" in capsys.readouterr().out


def test_an_unreadable_base_is_a_refusal_not_a_pass(tmp_path, capsys, monkeypatch):
    repo = _repo_with_base(tmp_path)
    monkeypatch.setenv("ONE_SCHEDULER_BASE", "no-such-ref")
    monkeypatch.setattr("sys.argv", ["idp-one-scheduler", str(repo)])
    assert _load().main() == 1
    assert "BLIND" in capsys.readouterr().out
