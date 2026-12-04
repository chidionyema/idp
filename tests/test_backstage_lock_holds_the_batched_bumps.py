"""The four backstage lock bumps that dependabot opened as four pull requests land as one (idp#9221)."""

import re
from pathlib import Path

LOCK = (Path(__file__).resolve().parents[1] / "backstage/yarn.lock").read_text(
    encoding="utf-8"
)

BUMPS = {
    "fast-xml-parser": "5.12.1",
    "node-forge": "1.4.4",
    "http-proxy-middleware": "4.2.2",
    "webpack-dev-middleware": "7.4.6",
}


def test_each_batched_bump_is_resolved_in_the_lock():
    for name, version in BUMPS.items():
        pattern = rf'^"?{re.escape(name)}@.*\n  version: {re.escape(version)}$'
        assert re.search(pattern, LOCK, re.M), (
            f"{name} {version} is not in backstage/yarn.lock"
        )
