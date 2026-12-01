"""idp#8914: the deploy manifest names the host the lifeboat is deployed to and answers on.

Measured 2026-12-01: platform/deploy/targets.json named https://lifeboat.meridianlabs.cloud, which
answers HTTP 525, while bin/idp-otto-homes deploys the worker to lifeboat-llm.<zone> and that host
answers 200. A probe built from the manifest read the lifeboat as down while it was serving.
"""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _lifeboat_url() -> str:
    targets = json.loads((ROOT / "platform/deploy/targets.json").read_text())
    return next(
        t["url"] for t in targets["cloudflare_workers"] if t["name"] == "otto-lifeboat"
    )


def test_the_manifest_host_is_the_one_the_worker_is_deployed_to():
    host = re.sub(r"^https://", "", _lifeboat_url()).split("/")[0]
    homes = (ROOT / "bin/idp-otto-homes").read_text()
    assert 'f"lifeboat-llm.{z}/*"' in homes
    assert host.startswith("lifeboat-llm."), host
