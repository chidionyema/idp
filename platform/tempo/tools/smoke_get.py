#!/usr/bin/env python3
"""Read a JSON response file and print one dotted path from it.

Usage: smoke_get.py <file.json> <dotted.path> [index]

Prints the value as a plain string (JSON-encoded for containers), or `null`
when the path is absent. Exits 1 when the file is not valid JSON.
"""

import json
import sys


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        with open(sys.argv[1]) as fh:
            data = json.load(fh)
    except Exception as exc:  # noqa: BLE001 - the script reports, never hides
        print("null", file=sys.stdout)
        print(f"smoke_get: {exc}", file=sys.stderr)
        return 1

    cur = data
    for part in sys.argv[2].split("."):
        if part == "":
            continue
        try:
            if isinstance(cur, list):
                cur = cur[int(part)]
            else:
                cur = cur[part]
        except Exception:  # noqa: BLE001
            cur = None
            break
        if cur is None:
            break

    if cur is None:
        print("null")
    elif isinstance(cur, str):
        print(cur)
    elif isinstance(cur, bool):
        print("true" if cur else "false")
    else:
        print(json.dumps(cur, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
