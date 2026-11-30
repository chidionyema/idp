"""Integration shim (not packet content): put this pack's root on sys.path so the packet's
tests import `gate.persistent_law_gate` when the repo-wide test run collects them."""

import sys
from pathlib import Path

_ROOT = str(Path(__file__).resolve().parent)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)
