# ruff: noqa: S101
"""The GGUF export must never depend on a terminal.

Run 34401515600 (2026-09-09) trained ci-flake-triage, passed both gates -- held-out agreement
0.9773 against a 0.95 floor, abstain 0.175 against a 0.20 ceiling -- and published nothing,
because unsloth's save_pretrained_gguf builds llama.cpp during the run and asks the terminal to
approve an apt-get first. On a headless GPU container that read EOF:
"RuntimeError: Unsloth: GGUF conversion failed: EOF when reading a line". The GPU was billed and
the model was lost. These two tests are the guard.
"""

import ast
import importlib
import sys
import types
from pathlib import Path

import pytest

FORGE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FORGE))


NEEDED = {"torch": "no_grad", "datasets": "load_dataset"}


def _train_module():
    """train.py without a GPU.

    torch and datasets are stubbed unless the real ones are importable AND carry the name
    train.py imports. `sys.path` holds forge/, which contains a datasets/ directory of JSONL
    files, so a bare `import datasets` can resolve to that folder and pass an import check while
    having no load_dataset at all.
    """
    for name, attr in NEEDED.items():
        try:
            if hasattr(importlib.import_module(name), attr):
                continue
        except ImportError:
            pass
        mod = types.ModuleType(name)
        setattr(mod, attr, lambda *a, **k: None)
        sys.modules[name] = mod
    return importlib.import_module("train")


TOOLS = {
    "dir": "/opt/llama.cpp",
    "convert": "/opt/llama.cpp/convert_hf_to_gguf.py",
    "python": "/opt/llama.cpp/.venv/bin/python",
    "quantize": "/opt/llama.cpp/build/bin/llama-quantize",
}


class FakeModel:
    def __init__(self):
        self.merged_to = None

    def save_pretrained_merged(self, path, tokenizer, save_method):
        self.merged_to = (path, save_method)
        Path(path).mkdir(parents=True, exist_ok=True)
        (Path(path) / "tokenizer.json").write_text("{}")


def test_export_gguf_converts_and_quantises_through_llama_cpp(tmp_path, monkeypatch):
    train = _train_module()
    calls = []

    def fake_run(argv, **kwargs):
        calls.append([str(a) for a in argv])
        if "--outfile" in argv:
            Path(argv[argv.index("--outfile") + 1]).write_bytes(b"f16")
        if argv[0].endswith("llama-quantize"):
            Path(argv[2]).write_bytes(b"q4")
        return types.SimpleNamespace(returncode=0)

    monkeypatch.setattr(train.subprocess, "run", fake_run)
    monkeypatch.setattr(train.export_toolchain, "ensure", lambda d: TOOLS)
    model = FakeModel()
    out = tmp_path / "artifact"
    out.mkdir()
    train.export_gguf(model, object(), str(out))

    assert model.merged_to[1] == "merged_16bit"
    convert, quantize = calls
    # the converter runs on its OWN venv interpreter, never the trainer's (run 34623164859)
    assert convert[0] == TOOLS["python"] != sys.executable
    assert convert[1].endswith("convert_hf_to_gguf.py")
    # only flags the pinned converter defines: `--tokenizer-json` killed every run in argparse
    assert {a for a in convert if a.startswith("--")} == {"--outfile", "--outtype"}
    assert convert[convert.index("--outtype") + 1] == "f16"
    assert quantize[0].endswith("llama-quantize")
    assert quantize[-1] == "Q4_K_M"
    # the artifact the Runtime pulls, and nothing else: no f16 intermediate, no merged weights
    assert (out / "model.gguf").exists()
    assert sorted(p.name for p in out.iterdir()) == ["model.gguf"]


def test_export_gguf_refuses_when_llama_cpp_fails(tmp_path, monkeypatch):
    """A converter that exits non-zero must raise, not leave a half-written model.gguf."""
    train = _train_module()

    def fake_run(argv, **kwargs):
        raise train.subprocess.CalledProcessError(1, argv)

    monkeypatch.setattr(train.subprocess, "run", fake_run)
    monkeypatch.setattr(train.export_toolchain, "ensure", lambda d: TOOLS)
    out = tmp_path / "artifact"
    out.mkdir()
    with pytest.raises(train.subprocess.CalledProcessError):
        train.export_gguf(FakeModel(), object(), str(out))
    assert not (out / "model.gguf").exists()


def test_no_call_builds_llama_cpp_during_the_run():
    """No exporter that installs its own toolchain mid-run may be called from train.py."""
    tree = ast.parse((FORGE / "train.py").read_text(encoding="utf-8"))
    called = {
        node.func.attr
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
    }
    assert "save_pretrained_gguf" not in called


def _calls(path: Path) -> list[str]:
    """Dotted names of every call in source order, e.g. `export_toolchain.preflight`."""
    out = []
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Call):
            out.append((node.lineno, ast.unparse(node.func)))
    return [name for _, name in sorted(out)]


def test_export_is_proven_before_the_gpu_trains():
    """The preflight runs before the base model loads: a broken export costs seconds, not a run."""
    calls = _calls(FORGE / "train.py")
    assert calls.index("export_toolchain.preflight") < calls.index(
        "FastLanguageModel.from_pretrained"
    )


def test_every_home_builds_the_same_toolchain():
    """Modal bakes exactly install_commands(); no second llama.cpp pin anywhere in the forge."""
    import export_toolchain

    modal_src = (FORGE / "modal_app.py").read_text(encoding="utf-8")
    assert "*install_commands(LLAMA_CPP_DIR)" in modal_src
    assert "llama.cpp {" not in modal_src and "LLAMA_CPP_TAG" not in modal_src
    cmds = export_toolchain.install_commands("/opt/llama.cpp")
    assert f"--branch {export_toolchain.LLAMA_CPP_TAG} " in cmds[0]
    assert "-m venv /opt/llama.cpp/.venv" in cmds[1]
    assert cmds[2].startswith("/opt/llama.cpp/.venv/bin/python -m pip install")
    assert export_toolchain.CONVERT_REQUIREMENTS in cmds[2]


def test_ensure_refuses_a_half_built_toolchain(tmp_path, monkeypatch):
    """If installing leaves a part missing, ensure() names it instead of letting the export guess."""
    import export_toolchain

    ran = []
    monkeypatch.setattr(
        export_toolchain.subprocess, "run", lambda c, **k: ran.append(c)
    )
    with pytest.raises(RuntimeError, match="missing"):
        export_toolchain.ensure(str(tmp_path / "llama.cpp"))
    assert len(ran) == len(export_toolchain.install_commands("x"))


def test_ensure_installs_nothing_when_complete(tmp_path, monkeypatch):
    import export_toolchain

    p = export_toolchain.paths(str(tmp_path))
    for key in ("convert", "python", "quantize"):
        Path(p[key]).parent.mkdir(parents=True, exist_ok=True)
        Path(p[key]).write_text("")
    monkeypatch.setattr(
        export_toolchain.subprocess,
        "run",
        lambda *a, **k: pytest.fail("installed again"),
    )
    assert export_toolchain.ensure(str(tmp_path)) == p


if __name__ == "__main__" and "--optimus" in sys.argv:
    # optimus.forge.export_guards_failing: guards in this file that fail or do not run. The
    # expected count is read from the file itself, so a run that executes nothing reads them all.
    import re
    import subprocess

    expected = len(
        re.findall(r"^def test_", Path(__file__).read_text(encoding="utf-8"), re.M)
    )
    out = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", __file__],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    passed = re.search(r"(\d+) passed", out)
    print(
        f"optimus.forge.export_guards_failing {expected - (int(passed.group(1)) if passed else 0)}"
    )
