"""estate-zone-gate grades configuration, not the fixtures that pin it (d278826: 320 of 597 hits).

The platform packages keep their tests in test/ and *.test.mjs|ts, not tests/ or test_*. A literal
in a source file under the same package is still a hit.
"""

import pathlib
import subprocess
import sys

GATE = pathlib.Path(__file__).resolve().parents[1] / "bin" / "estate-zone-gate"


def run(tmp_path, files):
    cfg = tmp_path / "clusters" / "x" / "estate-config.yaml"
    cfg.parent.mkdir(parents=True)
    cfg.write_text("ESTATE_ZONE: example-zone.test\n")
    for rel in files:
        f = tmp_path / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text('const u = "https://live.example-zone.test/api";\n')
    # git is the authority on what the tree is (treewalk.is_this_tree), so the files are tracked.
    git = ["git", "-C", str(tmp_path)]
    subprocess.run([*git, "init", "-q"], check=True)
    subprocess.run([*git, "add", "-A"], check=True)
    return subprocess.run(
        [sys.executable, "-I", str(GATE), "--root", str(tmp_path)],
        env={"ESTATE_ZONE_ROOT": str(tmp_path)},
        capture_output=True,
        text=True,
    )


def test_test_directories_and_test_named_files_are_not_graded(tmp_path):
    r = run(
        tmp_path,
        [
            "platform/p/test/a.mjs",
            "platform/p/src/a.test.mjs",
            "platform/p/src/a.spec.ts",
            "platform/p/__tests__/a.js",
            "crates/c/src/tests.rs",
        ],
    )
    assert r.returncode == 0, r.stdout


def test_a_source_file_beside_them_is_still_a_hit(tmp_path):
    r = run(tmp_path, ["platform/p/test/a.mjs", "platform/p/src/index.mjs"])
    assert r.returncode == 1 and "platform/p/src/index.mjs" in r.stdout
    assert "platform/p/test/a.mjs" not in r.stdout
