#!/usr/bin/env python3
"""Build the exact request bodies the Tempo node signs.

Every body is emitted as compact JSON on stdout with no trailing newline.
The shell script writes that to a file, signs *the file bytes* with
`tempo-sign --body-file`, and posts the file with `curl --data-binary @file`
— so the signature always covers the bytes on the wire (invariant #2).

Usage:
  smoke_body.py ingest      <nonce> <ts_ms> <principal> <kind> <payload_json>
  smoke_body.py command     <nonce> <ts_ms> <action>
  smoke_body.py crossscope  <nonce> <ts_ms> <action>
  smoke_body.py cosign      <nonce> <ts_ms> <req_id> <action> <cosign_sig_hex>
  smoke_body.py evaluate    <nonce> <ts_ms> <req_id>
  smoke_body.py cosignmsg   <req_id> <action> <signer>
"""

import json
import sys


def emit(obj) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":")))


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    kind = sys.argv[1]
    a = sys.argv[2:]

    if kind == "ingest":
        nonce, ts, principal, evkind, payload = a
        emit(
            {
                "nonce": nonce,
                "ts": int(ts),
                "event": {
                    "ts": int(ts),
                    "device_ts": None,
                    "low_time_confidence": False,
                    "principal": principal,
                    "source": "smoke",
                    "kind": evkind,
                    "scope": "",
                    "payload": json.loads(payload),
                },
            }
        )
    elif kind == "command":
        nonce, ts, action = a
        emit({"action": action, "nonce": nonce, "ts": int(ts)})
    elif kind == "crossscope":
        nonce, ts, action = a
        emit({"action": action, "nonce": nonce, "ts": int(ts)})
    elif kind == "cosign":
        nonce, ts, req_id, action, cosign_sig = a
        emit(
            {
                "req_id": req_id,
                "action": action,
                "cosign_sig": cosign_sig,
                "nonce": nonce,
                "ts": int(ts),
            }
        )
    elif kind == "evaluate":
        nonce, ts, req_id = a
        emit({"req_id": req_id, "nonce": nonce, "ts": int(ts)})
    elif kind == "cosignmsg":
        req_id, action, signer = a
        # The canonical co-sign message (tempo_core::policy::cosign_message):
        # serde_json object with B-tree (sorted) keys, compact separators.
        emit({"action": action, "req_id": req_id, "signer": signer})
    else:
        print(f"unknown body kind `{kind}`", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
