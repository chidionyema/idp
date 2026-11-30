"""Falsifier for greenlane/lessons.py: the machine records what a lane learned, no agent needed.

Founder, 2026-11-30: "I don't want anything risked in agents forgetting". A lane that went red and
then landed green must leave exactly one lesson per red commit on refs/greenlane/lessons; a lane
that never went red must leave none; replaying the same land must add nothing.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from greenlane import lessons  # noqa: E402
from greenlane.github import _run  # noqa: E402

RED = [{"check": "lane-tests", "message": "test_x -- AssertionError: boom", "url": "u"}]


def _c(sha: str, msg: str = "subject") -> dict:
    return {"sha": sha, "message": msg}


def test_red_then_green_is_one_lesson() -> None:
    commits = [_c("a", "first\n\nClaim: o/r#1\nAgent: agent-1"), _c("b", "fix it")]
    out = lessons.derive("lane/x", commits, {"a": RED}, {"b": ["src/x.py"]}, "L", "T")
    assert len(out) == 1
    (one,) = out
    assert (one["red_sha"], one["fixed_by"], one["fix_paths"]) == (
        "a",
        "b",
        ["src/x.py"],
    )
    assert (one["claim"], one["agent"]) == ("o/r#1", "agent-1")
    assert one["failed"] == RED and one["id"] == lessons.lesson_id("lane/x", "a")


def test_all_green_lane_records_nothing() -> None:
    commits = [_c("a"), _c("b"), _c("c")]
    assert lessons.derive("lane/x", commits, {}, {}, "L", "T") == []


def test_red_landed_head_alone_is_not_a_lesson() -> None:
    # nothing after the last commit fixed it; the batch's own green is not a fix on this lane
    assert lessons.derive("lane/x", [_c("a"), _c("b")], {"b": RED}, {}, "L", "T") == []


def test_red_red_green_both_fixed_by_the_green_with_every_path_between() -> None:
    commits = [_c("a"), _c("b"), _c("c")]
    paths = {"b": ["one.py"], "c": ["two.py"]}
    out = lessons.derive("lane/x", commits, {"a": RED, "b": RED}, paths, "L", "T")
    assert [(x["red_sha"], x["fixed_by"]) for x in out] == [("a", "c"), ("b", "c")]
    assert out[0]["fix_paths"] == ["one.py", "two.py"]
    assert out[1]["fix_paths"] == ["two.py"]


def test_merge_is_idempotent_and_keeps_unparseable_history() -> None:
    new = lessons.derive("lane/x", [_c("a"), _c("b")], {"a": RED}, {}, "L", "T")
    text, added, dup = lessons.merge("not json\n", new)
    assert (added, dup) == (1, 0)
    assert text.splitlines()[0] == "not json"
    again, added2, dup2 = lessons.merge(text, new)
    assert (again, added2, dup2) == (text, 0, 1)


def test_noise_annotations_are_not_lessons() -> None:
    assert lessons.is_noise("Process completed with exit code 1.")
    assert lessons.is_noise("the selected tests failed (see the annotations above)")
    assert not lessons.is_noise("test_x -- AssertionError: boom")


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, check=True, capture_output=True, text=True
    ).stdout.strip()


def test_record_writes_the_ref_on_origin_once(tmp_path: Path, monkeypatch) -> None:
    origin, work = tmp_path / "origin.git", tmp_path / "work"
    subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
    subprocess.run(["git", "init", "-q", str(work)], check=True)
    # Hermetic: a developer machine may sign every commit or run a global hook; this throwaway
    # repo must behave the same everywhere, so it pins both off in its own config only.
    for k, v in (
        ("user.name", "t"),
        ("user.email", "t@example.invalid"),
        ("commit.gpgsign", "false"),
        ("core.hooksPath", str(tmp_path / "no-hooks")),
    ):
        _git(work, "config", k, v)
    _git(work, "remote", "add", "origin", str(origin))
    (work / "f").write_text("0")
    _git(work, "add", "f")
    _git(work, "commit", "-qm", "main")
    main = _git(work, "rev-parse", "HEAD")
    (work / "f").write_text("1")
    _git(work, "commit", "-qam", "red\n\nClaim: o/r#7\nAgent: agent-7")
    red = _git(work, "rev-parse", "HEAD")
    (work / "g").write_text("2")
    _git(work, "add", "g")
    _git(work, "commit", "-qm", "green\n\nClaim: o/r#7\nAgent: agent-7")
    head = _git(work, "rev-parse", "HEAD")
    monkeypatch.chdir(work)

    def git(*args: str, check: bool = True) -> str:
        return _run("git", *args, check=check)

    def gh(path: str):
        if path == f"commits/{red}/check-runs?per_page=100":
            return {
                "check_runs": [
                    {
                        "id": 9,
                        "name": "lane-tests",
                        "conclusion": "failure",
                        "html_url": "u",
                    }
                ]
            }
        if path.startswith("commits/"):
            return {
                "check_runs": [{"id": 1, "name": "lane-tests", "conclusion": "success"}]
            }
        if path.startswith("check-runs/9/annotations"):
            return [
                {
                    "annotation_level": "failure",
                    "message": "Process completed with exit code 1.",
                },
                {
                    "annotation_level": "failure",
                    "message": "test_y -- AssertionError: wired",
                },
            ]
        raise AssertionError(path)

    members = [("lane/demo", head, main)]
    assert lessons.record(git, _run, gh, members, "2026-11-30T00:00:00Z") == (1, 0)
    assert lessons.record(git, _run, gh, members, "2026-11-30T00:00:01Z") == (0, 1)

    stored = _git(origin, "show", f"{lessons.LESSONS_REF}:{lessons.LESSONS_FILE}")
    (row,) = [json.loads(x) for x in stored.splitlines()]
    assert (row["red_sha"], row["fixed_by"], row["fix_paths"]) == (red, head, ["g"])
    assert row["failed"] == [
        {
            "check": "lane-tests",
            "message": "test_y -- AssertionError: wired",
            "url": "u",
        }
    ]
    assert (row["claim"], row["agent"], row["lane"]) == (
        "o/r#7",
        "agent-7",
        "lane/demo",
    )


def _backend(land_raises: bool, record_raises: bool = False):
    """A GitHubBackend whose land and recorder are stubbed, to test only land()'s wiring."""
    from greenlane import github

    calls: list[str] = []
    backend = github.GitHubBackend.__new__(github.GitHubBackend)
    backend.RECORD_LESSONS = True

    def fake_land(members, tip):
        calls.append("land")
        if land_raises:
            raise RuntimeError("refused")

    def fake_record(git, run, gh, members, landed_at):
        calls.append("record")
        if record_raises:
            raise RuntimeError("ref kept moving")
        return 1, 0

    backend._land = fake_land
    backend.git = lambda *a, **k: ""
    return github, backend, calls, fake_record


def test_land_records_lessons_after_a_land_that_worked() -> None:
    github, backend, calls, fake_record = _backend(land_raises=False)
    real = github.lessons.record
    github.lessons.record = fake_record
    try:
        backend.land([("lane/x", "h", "r")], "tip")
    finally:
        github.lessons.record = real
    assert calls == ["land", "record"]


def test_a_refused_land_records_nothing() -> None:
    github, backend, calls, fake_record = _backend(land_raises=True)
    real = github.lessons.record
    github.lessons.record = fake_record
    try:
        try:
            backend.land([("lane/x", "h", "r")], "tip")
        except RuntimeError:
            pass
    finally:
        github.lessons.record = real
    assert calls == ["land"]


def test_a_recorder_failure_never_undoes_a_landing() -> None:
    github, backend, calls, fake_record = _backend(
        land_raises=False, record_raises=True
    )
    real = github.lessons.record
    github.lessons.record = fake_record
    try:
        backend.land([("lane/x", "h", "r")], "tip")  # must not raise
    finally:
        github.lessons.record = real
    assert calls == ["land", "record"]


def test_recording_is_off_unless_the_production_entry_turns_it_on() -> None:
    # The default must be off: ~25 older tests call land() on a backend they built themselves, and
    # a recorder that runs there reads the real origin and GitHub (it hung lane-tests past 25 min).
    github, backend, calls, fake_record = _backend(land_raises=False)
    del (
        backend.RECORD_LESSONS
    )  # back to the class default, as a test-built backend has it
    assert github.GitHubBackend.RECORD_LESSONS is False
    real = github.lessons.record
    github.lessons.record = fake_record
    try:
        backend.land([("lane/x", "h", "r")], "tip")
    finally:
        github.lessons.record = real
    assert calls == ["land"]


def test_the_production_entry_turns_recording_on() -> None:
    entry = (ROOT / "bin" / "idp-greenlane").read_text()
    assert "b.RECORD_LESSONS = True" in entry


def test_an_all_green_landing_still_creates_the_ref_once(
    tmp_path: Path, monkeypatch
) -> None:
    # The ref's existence is the proof the recorder ran and may push; a landing with no red commit
    # must create it empty, and a second landing must not move it.
    origin, work = tmp_path / "origin.git", tmp_path / "work"
    subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
    subprocess.run(["git", "init", "-q", str(work)], check=True)
    for k, v in (
        ("user.name", "t"),
        ("user.email", "t@example.invalid"),
        ("commit.gpgsign", "false"),
        ("core.hooksPath", str(tmp_path / "no-hooks")),
    ):
        _git(work, "config", k, v)
    _git(work, "remote", "add", "origin", str(origin))
    (work / "f").write_text("0")
    _git(work, "add", "f")
    _git(work, "commit", "-qm", "main")
    main = _git(work, "rev-parse", "HEAD")
    (work / "f").write_text("1")
    _git(work, "commit", "-qam", "green")
    head = _git(work, "rev-parse", "HEAD")
    monkeypatch.chdir(work)

    def git(*args: str, check: bool = True) -> str:
        return _run("git", *args, check=check)

    def gh(path: str):
        return {
            "check_runs": [{"id": 1, "name": "lane-tests", "conclusion": "success"}]
        }

    members = [("lane/demo", head, main)]
    assert lessons.record(git, _run, gh, members, "2026-11-30T00:00:00Z") == (0, 0)
    first = _git(origin, "rev-parse", lessons.LESSONS_REF)
    assert _git(origin, "show", f"{lessons.LESSONS_REF}:{lessons.LESSONS_FILE}") == ""
    assert lessons.record(git, _run, gh, members, "2026-11-30T00:00:01Z") == (0, 0)
    assert _git(origin, "rev-parse", lessons.LESSONS_REF) == first
