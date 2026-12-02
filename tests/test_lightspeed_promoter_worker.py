"""CI door for platform/lightspeed-promoter (idp#8986).

No workflow runs the Worker's node tests, and .github/workflows is a guarded path. CI already runs
tests/*.py, so this test runs the package's falsifiers with node. A runner without a node that can
strip types fails here with its version; it never skips, because a test that executes nothing is
not a test.
"""

from __future__ import annotations

import re
import subprocess
import unittest
from pathlib import Path

PKG = Path(__file__).resolve().parents[1] / "platform" / "lightspeed-promoter"
MIN_STRIP = (22, 6, 0)  # --experimental-strip-types first shipped here
NATIVE_STRIP = (22, 18, 0)  # type stripping on by default from here


def _node_version() -> tuple[int, int, int]:
    out = subprocess.run(
        ["node", "--version"], capture_output=True, text=True, timeout=20, check=True
    ).stdout.strip()
    m = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", out)
    if not m:
        raise AssertionError(f"BLIND: cannot parse node version {out!r}")
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


class LightspeedPromoterWorker(unittest.TestCase):
    def test_package_falsifiers_pass_under_node(self) -> None:
        version = _node_version()
        self.assertGreaterEqual(
            version, MIN_STRIP, f"node {version} cannot strip TypeScript types"
        )
        flags = [] if version >= NATIVE_STRIP else ["--experimental-strip-types"]
        tests = sorted(p.name for p in (PKG / "test").glob("*.test.ts"))
        self.assertTrue(tests, "BLIND: no *.test.ts found, nothing would be judged")
        run = subprocess.run(
            [
                "node",
                *flags,
                "--test",
                "--test-reporter=tap",
                *[f"test/{t}" for t in tests],
            ],
            cwd=PKG,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        self.assertEqual(run.returncode, 0, run.stdout[-2000:] + run.stderr[-1000:])
        self.assertRegex(run.stdout, r"# pass (\d+)")
        passed = int(re.search(r"# pass (\d+)", run.stdout).group(1))  # type: ignore[union-attr]
        self.assertGreaterEqual(passed, 26, f"expected 26 falsifiers, ran {passed}")
        self.assertRegex(run.stdout, r"# fail 0")


def _optimus() -> int:
    """Print `optimus.lightspeed.promoter_failing_falsifiers=<n>`: 26 minus the passing count."""
    flags = [] if _node_version() >= NATIVE_STRIP else ["--experimental-strip-types"]
    tests = sorted(p.name for p in (PKG / "test").glob("*.test.ts"))
    run = subprocess.run(
        [
            "node",
            *flags,
            "--test",
            "--test-reporter=tap",
            *[f"test/{t}" for t in tests],
        ],
        cwd=PKG,
        capture_output=True,
        text=True,
        timeout=50,
        check=False,
    )
    m = re.search(r"# pass (\d+)", run.stdout)
    passed = int(m.group(1)) if (m and run.returncode == 0) else 0
    print(f"optimus.lightspeed.promoter_failing_falsifiers={max(26 - passed, 0)}")
    return 0


if __name__ == "__main__":
    import sys

    if "--optimus" in sys.argv:
        raise SystemExit(_optimus())
    unittest.main()
