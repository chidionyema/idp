#!/usr/bin/env python3
"""Point every local harness at the pennyd on BASE_URL.

There is one writer, platform/llm/router_catalog.py: it asks pennyd's own GET /v1/models and
writes that one list into opencode, pi and dsh. This file only names the router to ask (the
local listener the installer just started) and presents the key by its variable name.

    configure_clients.py http://127.0.0.1:4200
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve()


def load_catalog_writer():
    path = HERE.parents[3] / "router_catalog.py"
    spec = importlib.util.spec_from_file_location("router_catalog", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> int:
    if len(sys.argv) != 2:
        raise SystemExit("usage: configure_clients.py BASE_URL")
    rc = load_catalog_writer()
    base = sys.argv[1].rstrip("/") + "/v1"
    try:
        discovered = rc.router_models(os.environ.get(rc.KEY_ENV, ""), base)
    except OSError as e:
        print(
            f"warn  configure_clients: {base} did not list its models: {e}",
            file=sys.stderr,
        )
        print("configured local clients: 0")
        return 0
    catalog = rc.build({}, discovered, base)
    done = rc.sync(catalog, Path.home())
    ok = sum(not v.startswith(("absent", "skipped", "error")) for v in done.values())
    print(f"configured local clients: {ok} {done}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
