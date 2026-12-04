"""The mutation gate must be able to fail (idp#8708, unified assurance #7819).

Every case below exited 0 before: unsupported language, missing tool, mutmut 3.x, crash, unparsed
output, zero mutants, tests failing unmutated, no test file, no scope, and syntax/import errors in the
quick tiers. Positive controls prove it still passes what it should. No subprocess is run: the runner
is a fake that answers the way the real tools do.
"""
from __future__ import annotations

import io
import json
import importlib.util
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
GATE = str(ROOT / "bin" / "mutation-orchestrator")


def _load(name):
    spec = importlib.util.spec_from_loader(name, SourceFileLoader(name, GATE))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


mo = _load("mutation_orchestrator")

KILLED_ALL = "1/1  KILLED 12  TIMEOUT 0  SUSPICIOUS 0  SURVIVED 0  SKIPPED 0"
SURVIVORS = "15/15  KILLED 10  TIMEOUT 1  SUSPICIOUS 0  SURVIVED 4  SKIPPED 0"


class Fake:
    """Answers like the real tools: mutmut version, `python`, py_compile, import, mutmut run."""

    def __init__(self, version="2.4.4", python_ok=True, run=(0, KILLED_ALL), syntax=0, imp=0):
        self.version, self.python_ok, self.run, self.syntax, self.imp = version, python_ok, run, syntax, imp
        self.calls = []

    def __call__(self, cmd, timeout=60, cwd="."):
        self.calls.append(cmd)
        text = " ".join(cmd)
        if "importlib.metadata" in text:
            return {"rc": 0 if self.version else 1, "stdout": self.version or "", "stderr": ""}
        if cmd[:2] == ["python", "-c"]:
            return {"rc": 0 if self.python_ok else 127, "stdout": "1", "stderr": ""}
        if "py_compile" in text:
            return {"rc": self.syntax, "stdout": "", "stderr": "SyntaxError: bad"}
        if cmd[1:2] == ["-c"] and text.split()[-2] == "import":
            return {"rc": self.imp, "stdout": "", "stderr": "ModuleNotFoundError: x"}
        rc, out = self.run
        return {"rc": rc, "stdout": out, "stderr": "", "elapsed": 1.0}


@pytest.fixture
def repo(tmp_path, monkeypatch):
    monkeypatch.setattr(mo, "LEDGER", tmp_path / "ledger.jsonl")
    (tmp_path / "lib").mkdir()
    (tmp_path / "tests").mkdir()
    (tmp_path / "lib" / "thing.py").write_text("x = 1\n")
    (tmp_path / "tests" / "test_thing.py").write_text("def test_x(): pass\n")
    (tmp_path / "lib" / "lonely.py").write_text("y = 2\n")
    return tmp_path


def gate(repo, files, runner, tier="pr"):
    code = mo.main([f"--tier={tier}", "--stdin", f"--cwd={repo}"], runner=runner,
                   stdin=io.StringIO("\n".join(files)))
    return code, json.loads((repo / "ledger.jsonl").read_text().splitlines()[-1])


# -- positive controls: what should pass, passes ---------------------------------------------------
def test_all_mutants_killed_is_proven(repo):
    code, s = gate(repo, ["lib/thing.py"], Fake())
    assert code == 0 and s["verdict"] == "PROVEN" and s["results"][0]["score"] == 100.0


def test_docs_only_change_has_nothing_to_verify_and_says_so(repo):
    code, s = gate(repo, ["README.md", "docs/x.md"], Fake())
    assert code == 0 and s["verdict"] == "NOTHING_TO_VERIFY" and s["ignored"] == ["README.md", "docs/x.md"]


def test_quick_tiers_pass_clean_python_and_say_they_did_not_mutate(repo):
    code, s = gate(repo, ["lib/thing.py"], Fake(), tier="diff")
    assert code == 0 and s["results"][0]["mutation"] == "not run in this tier"


# -- negative controls: every former false green now refuses --------------------------------------
def test_surviving_mutants_fail(repo):
    code, s = gate(repo, ["lib/thing.py"], Fake(run=(2, SURVIVORS)))
    assert code == 1 and s["results"][0]["verdict"] == "FAILED" and s["results"][0]["survived"] == 4


@pytest.mark.parametrize("fake,reason", [
    (Fake(version=None), "not installed"),
    (Fake(version="3.3.0"), "mutmut 3.3.0 is installed"),
    (Fake(python_ok=False), "`python` on PATH does not run"),
    (Fake(run=(1, "Traceback: boom")), "no mutmut result"),
    (Fake(run=(1, "KILLED 3  TIMEOUT 0  SUSPICIOUS 0  SURVIVED 0")), "mutmut failed (rc=1)"),
    (Fake(run=(0, "1/1  KILLED 0  TIMEOUT 0  SUSPICIOUS 0  SURVIVED 0  SKIPPED 4")), "zero mutants"),
    (Fake(run=(1, "Tests don't run cleanly without mutations. Test command was: ...")), "do not pass unmutated"),
    (Fake(run=(-1, "")), "timed out"),
])
def test_a_gate_that_could_not_establish_the_property_is_unproven_never_green(repo, fake, reason):
    code, s = gate(repo, ["lib/thing.py"], fake)
    assert code == 2 and s["verdict"] == "UNPROVEN"
    assert reason in s["results"][0]["reason"]


@pytest.mark.parametrize("path", ["crates/x/src/lib.rs", "web/app.ts", "web/c.tsx", "svc/main.go", "x/Y.cs"])
def test_a_language_with_no_mutator_is_unproven_not_skipped(repo, path):
    code, s = gate(repo, [path], Fake())
    assert code == 2 and "no mutator for" in s["results"][0]["reason"]


def test_a_source_with_no_test_cannot_be_proven(repo):
    code, s = gate(repo, ["lib/lonely.py"], Fake())
    assert code == 2 and "no test file" in s["results"][0]["reason"]


def test_one_unproven_file_is_not_hidden_by_a_proven_one(repo):
    code, s = gate(repo, ["lib/thing.py", "web/app.ts"], Fake())
    assert code == 2 and [r["verdict"] for r in s["results"]] == ["PROVEN", "UNPROVEN"]


def test_failed_outranks_unproven(repo):
    code, _ = gate(repo, ["lib/thing.py", "web/app.ts"], Fake(run=(2, SURVIVORS)))
    assert code == 1


def test_no_scope_is_unproven_not_a_pass(repo):
    """The nightly ran `--tier=full` with no files, printed "no files" and exited 0."""
    code = mo.main(["--tier=full", f"--cwd={repo}"], runner=Fake())
    assert code == 2


@pytest.mark.parametrize("fake,reason", [(Fake(syntax=1), "syntax error"), (Fake(imp=1), "import error")])
def test_quick_tier_errors_fail(repo, fake, reason):
    code, s = gate(repo, ["lib/thing.py"], fake, tier="diff")
    assert code == 1 and reason in s["results"][0]["reason"]


# -- the parser reads what mutmut 2 actually prints ------------------------------------------------
def test_parser_reads_the_last_simple_and_emoji_lines():
    out = "1/3  KILLED 1  TIMEOUT 0  SUSPICIOUS 0  SURVIVED 0  SKIPPED 0\n" + SURVIVORS
    assert mo.parse_mutmut2(out)["survived"] == 4
    emoji = "10/10  \U0001f389 9  ⏰ 0  \U0001f914 0  \U0001f641 1  \U0001f507 0"
    assert mo.parse_mutmut2(emoji) == {"killed": 9, "timeout": 0, "suspicious": 0, "survived": 1, "skipped": 0}
    assert mo.parse_mutmut2("Killed 3 Survived 0") is None   # the old parser's words count for nothing


def test_threshold_applies_even_without_survivors():
    out = "KILLED 7  TIMEOUT 0  SUSPICIOUS 3  SURVIVED 0  SKIPPED 0"
    assert mo.judge_run(8, out)["verdict"] == "FAILED"


def test_importing_the_gate_has_no_side_effects(tmp_path, monkeypatch):
    """It used to create ~/bin/python -> a macOS-only path at import, dangling on Linux CI."""
    monkeypatch.setenv("HOME", str(tmp_path))
    _load("mo2")
    assert not (tmp_path / "bin").exists() and not (tmp_path / ".estate").exists()
