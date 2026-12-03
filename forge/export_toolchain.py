"""The GGUF export toolchain: one definition, every GPU home (Modal, Kaggle, any CUDA box).

WHY THIS FILE EXISTS (runs 34401515600, 34597942691, 34623164859 and the two before them).
Five ci-flake-triage runs passed both pre-registered gates (agreement 0.977-0.985, abstain
0.16-0.19) and published nothing. The cause each time was the export, never the model:

1. unsloth's save_pretrained_gguf built llama.cpp mid-run and read EOF from a terminal prompt.
2. llama.cpp's converter ran on the TRAINING interpreter, so it inherited the training stack's
   transformers (4.57.2, the ceiling unsloth 2025.11 allows). 4.57.2 reads `model_type` off a
   plain dict in `_from_pretrained` for any local tokenizer with a vocab over 100k -- Qwen2.5's
   is 151k -- and raises AttributeError: 'dict' object has no attribute 'model_type'.
   Fixed upstream in 4.57.3 (`_config.get("model_type")`), which unsloth 2025.11 refuses.
3. The attempted fix passed `--tokenizer-json` to convert_hf_to_gguf.py. No such flag exists at
   b10883 (27 flags, none of them that), so every run since would have died in argparse.

The class, not the instance: the converter shared an interpreter with the trainer, so any
upgrade of either side could break the other, and nothing exercised the real converter before
the GPU was billed. Here the converter gets its OWN virtualenv, installed from llama.cpp's own
pinned requirements at the pinned tag, and `preflight()` runs the exact failing call
(AutoTokenizer on a local Qwen2 snapshot, inside that venv) before a single gradient step.

    python export_toolchain.py --dir /opt/llama.cpp            # install (idempotent)
    python export_toolchain.py --dir /opt/llama.cpp --check    # list what is missing
"""

import argparse
import os
import shlex
import subprocess  # noqa: S404  argv lists and our own pinned commands only
import sys

LLAMA_CPP_TAG = "b10883"
LLAMA_CPP_REPO = "https://github.com/ggml-org/llama.cpp"
DEFAULT_DIR = "/opt/llama.cpp"
CONVERT_REQUIREMENTS = "requirements/requirements-convert_hf_to_gguf.txt"


def paths(llama_dir: str) -> dict:
    return {
        "dir": llama_dir,
        "convert": os.path.join(llama_dir, "convert_hf_to_gguf.py"),
        "python": os.path.join(llama_dir, ".venv", "bin", "python"),
        "quantize": os.path.join(llama_dir, "build", "bin", "llama-quantize"),
    }


def install_commands(llama_dir: str, python: str = "python3") -> list[str]:
    """Shell commands that build the toolchain. Modal runs them at image build; every other
    home runs them at first use. The same list, so the homes cannot drift apart."""
    d = shlex.quote(llama_dir)
    return [
        f"git clone --depth 1 --branch {LLAMA_CPP_TAG} {LLAMA_CPP_REPO} {d}",
        # The converter's own interpreter, isolated from the trainer's transformers and torch.
        f"{shlex.quote(python)} -m venv {d}/.venv",
        f"{d}/.venv/bin/python -m pip install --quiet --no-cache-dir -r {d}/{CONVERT_REQUIREMENTS}",
        # Only the quantiser is built: nothing here fetches a model, so the rest of llama.cpp is
        # minutes of build time for a binary no run opens.
        f"cmake -S {d} -B {d}/build -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF"
        " -DGGML_NATIVE=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF"
        " -DLLAMA_BUILD_SERVER=OFF",
        f"cmake --build {d}/build --target llama-quantize -j 4",
    ]


def missing(llama_dir: str) -> list[str]:
    p = paths(llama_dir)
    return [k for k in ("convert", "python", "quantize") if not os.path.exists(p[k])]


def ensure(llama_dir: str) -> dict:
    """Install whatever is missing, then refuse loudly if anything still is."""
    gone = missing(llama_dir)
    if gone:
        cmds = install_commands(llama_dir, sys.executable)
        if os.path.exists(os.path.join(llama_dir, ".git")):
            cmds = cmds[1:]  # checkout present: venv and quantiser only
        for cmd in cmds:
            subprocess.run(cmd, shell=True, check=True)  # noqa: S602  our own pinned list
    still = missing(llama_dir)
    if still:
        raise RuntimeError(
            f"export toolchain incomplete in {llama_dir}: missing {still}"
        )
    return paths(llama_dir)


PREFLIGHT = """
import sys
from huggingface_hub import snapshot_download
from transformers import AutoTokenizer
d = snapshot_download(sys.argv[1], allow_patterns=["*.json", "*.txt", "*.model", "*.tiktoken"])
tok = AutoTokenizer.from_pretrained(d)
print("PREFLIGHT_OK", sys.argv[1], type(tok).__name__, len(tok))
"""


def preflight(llama_dir: str, base: str) -> None:
    """The exact call that killed run 34623164859, made before training is billed.

    convert_hf_to_gguf.py falls back to AutoTokenizer.from_pretrained(<local dir>) for Qwen2.
    This loads the base's tokenizer from a LOCAL snapshot inside the converter's venv: if that
    interpreter cannot read a Qwen2 tokenizer, the export cannot either, and the run stops here.
    """
    p = ensure(llama_dir)
    subprocess.run([p["python"], "-c", PREFLIGHT, base], check=True)  # noqa: S603


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dir", default=os.environ.get("LLAMA_CPP_DIR", DEFAULT_DIR))
    ap.add_argument(
        "--check", action="store_true", help="list missing parts; install nothing"
    )
    ap.add_argument(
        "--preflight", metavar="BASE", help="also load BASE's tokenizer in the venv"
    )
    args = ap.parse_args()
    if args.check:
        gone = missing(args.dir)
        print("missing:", gone or "nothing")
        raise SystemExit(1 if gone else 0)
    ensure(args.dir)
    if args.preflight:
        preflight(args.dir, args.preflight)
    print("export toolchain ready:", paths(args.dir))


if __name__ == "__main__":
    main()
