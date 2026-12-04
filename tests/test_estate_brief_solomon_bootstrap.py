"""Falsifier tests for Solomon Turn-1 capability advertisement & S4 cache-trim coverage (#7787)."""

from __future__ import annotations

import importlib.machinery
import importlib.util
from pathlib import Path
import sys
import tempfile
import types
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent


def _load_estate_brief():
    try:
        import pydantic  # noqa: F401
    except ModuleNotFoundError:
        if "security_core" not in sys.modules:
            stub = types.ModuleType("security_core")
            stub.OWASPWriteGuard = object  # type: ignore[attr-defined]
            stub.SecurityViolationException = RuntimeError  # type: ignore[attr-defined]
            sys.modules["security_core"] = stub
    path = REPO_ROOT / "bin" / "estate-brief"
    loader = importlib.machinery.SourceFileLoader("estate_brief_under_test", str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestEstateBriefSolomonBootstrap(unittest.TestCase):
    def test_solomon_absent_emits_no_solomon_lines(self) -> None:
        mod = _load_estate_brief()
        with tempfile.TemporaryDirectory() as tmp:
            lines = mod.solomon_bootstrap_lines(
                solomon_root=tmp,
                session_id="sess-test-1",
                disk_free_mb=2048.0,
            )
            self.assertEqual(lines, [])

    def test_solomon_s4_crisis_advertises_cache_trim_and_exact_bootstrap_door(
        self,
    ) -> None:
        mod = _load_estate_brief()
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir(parents=True)
            (bin_dir / "solomon-mitp-gate").write_text(
                "#!/usr/bin/env python3\n", encoding="ascii"
            )
            (bin_dir / "solomon-beast-dispatch").write_text(
                "#!/usr/bin/env python3\n", encoding="ascii"
            )

            s4_lines = mod.solomon_bootstrap_lines(
                solomon_root=tmp,
                session_id="60d68144-7627-4914-9101-ea3d7f030bf2",
                disk_free_mb=287.0,
            )
            joined_s4 = "\n".join(s4_lines)
            self.assertIn("Solomon S4 ACTIVE (disk_free_mb=287 < 1024 MiB)", joined_s4)
            self.assertIn("ERR_S4_WORKLOAD_RESTRICTED", joined_s4)
            self.assertIn("~/.estate/bin/estate-cache-trim", joined_s4)
            self.assertIn(
                f"{bin_dir / 'solomon-beast-dispatch'} pre-dispatch --session "
                "60d68144-7627-4914-9101-ea3d7f030bf2",
                joined_s4,
            )
            self.assertIn("founder-faceid.yml -f action=enroll", joined_s4)

            healthy_lines = mod.solomon_bootstrap_lines(
                solomon_root=tmp,
                session_id="60d68144-7627-4914-9101-ea3d7f030bf2",
                disk_free_mb=1922.0,
            )
            self.assertFalse(any("Solomon S4 ACTIVE" in line for line in healthy_lines))
            self.assertTrue(
                any("ERR_NO_EXTERNAL_AUTHORITY" in line for line in healthy_lines)
            )

    def test_cache_trim_covers_uv_cargo_and_lsof_guarded_codex_runtimes(self) -> None:
        script = (REPO_ROOT / "bin" / "estate-cache-trim").read_text(encoding="ascii")
        self.assertIn(".cache/uv", script)
        self.assertIn(".cargo/registry/src", script)
        self.assertIn(".cache/codex-runtimes", script)
        self.assertIn("lsof +D", script)


if __name__ == "__main__":
    unittest.main()
