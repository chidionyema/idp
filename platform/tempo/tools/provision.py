#!/usr/bin/env python3
"""Provision a real Tempo node: a unique config plus the keys to sign with.

The shipped `config/tempo.json` is a *development* config: its node seed and
its three principal keys are deterministic constants in the repository. A node
that guards a person's liveness must not be owned by anyone who has read this
repository, so provisioning generates fresh Ed25519 material and writes a
config that references only public keys.

What it writes, under `--dir`:

    tempo.json              the node config (public keys + a seed FILE path)
    .run/tempo.run.json     tempo.json with the inline seed, mode 0600
    keys/<principal>.seed   that principal's 32-byte private seed, mode 0600
    keys/node.seed          the node's checkpoint-signing seed, mode 0600
    provision.json          what was generated, when, and the public keys

`tempo.json` holds no private key, so it is safe to read, copy or commit; the
node's private material lives only in `keys/` and in the materialised run
config, both mode 0600.

Nothing secret ever reaches `tempo.json`. Re-running refuses to overwrite an
existing provisioning unless `--force` is given, because overwriting a seed
destroys the identity that already signed checkpoints into the ledger.
"""

import argparse
import json
import os
import subprocess
import sys
import time

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEV_SEEDS = {
    "node": "0909090909090909090909090909090909090909090909090909090909090909",
}


def cargo_bin(name):
    """Locate a built workspace binary, building it is the caller's job."""
    candidates = [
        os.environ.get("TEMPO_BIN_DIR", ""),
        os.path.join(REPO_ROOT, "target", "release"),
        os.path.join(REPO_ROOT, "target", "debug"),
    ]
    for d in candidates:
        if not d:
            continue
        p = os.path.join(d, name)
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None


def keygen(count=1):
    """Generate `count` Ed25519 key pairs through the estate's own generator.

    `tempo-keygen` is the workspace's generator (OS entropy in Rust); there is
    no second implementation of key derivation here, so a provisioned node and
    a hand-signed request can never disagree about how a key is derived.
    """
    gen = cargo_bin("tempo-keygen")
    if not gen:
        raise SystemExit(
            "provision: tempo-keygen is not built — run `cargo build --workspace --bins` first"
        )
    out = subprocess.run(
        [gen, "--count", str(count)], check=True, capture_output=True, text=True
    ).stdout
    return [json.loads(line) for line in out.splitlines() if line.strip()]


def main(argv=None):
    ap = argparse.ArgumentParser(description="provision a Tempo node config")
    ap.add_argument("--dir", default="node", help="directory to provision into")
    ap.add_argument("--principal", default="owner", help="the person's principal id")
    ap.add_argument(
        "--extra-principal",
        action="append",
        default=[],
        help="an additional device principal id (repeatable)",
    )
    ap.add_argument(
        "--node-id", default=None, help="node id (default: node-<dir basename>)"
    )
    ap.add_argument("--listen", default="127.0.0.1:8080", help="listen address")
    ap.add_argument(
        "--quorum",
        type=int,
        default=None,
        help="co-sign quorum (default: number of principals)",
    )
    ap.add_argument("--grant", default="U2", help="authority granted to each principal")
    ap.add_argument(
        "--force", action="store_true", help="overwrite an existing provisioning"
    )
    args = ap.parse_args(argv)

    out_dir = os.path.abspath(args.dir)
    config_path = os.path.join(out_dir, "tempo.json")
    if os.path.exists(config_path) and not args.force:
        raise SystemExit(
            f"provision: {config_path} already exists — refusing to overwrite a node identity "
            "(use --force to replace it, which destroys the keys that signed the existing ledger)"
        )

    principals = [args.principal] + list(args.extra_principal)
    keys = keygen(1 + len(principals))
    node_key = keys[0]
    principal_keys = keys[1:]

    if node_key["seed_hex"] in DEV_SEEDS.values():
        raise SystemExit(
            "provision: generator returned the development seed — refusing"
        )

    data_dir = os.path.join(out_dir, "data")
    os.makedirs(os.path.join(out_dir, "keys"), exist_ok=True)
    os.makedirs(data_dir, exist_ok=True)

    def write_secret(path, seed_hex):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, (seed_hex + "\n").encode())
        finally:
            os.close(fd)
        os.chmod(path, 0o600)

    write_secret(os.path.join(out_dir, "keys", "node.seed"), node_key["seed_hex"])
    principal_cfgs = []
    for pid, k in zip(principals, principal_keys, strict=True):
        write_secret(os.path.join(out_dir, "keys", f"{pid}.seed"), k["seed_hex"])
        principal_cfgs.append(
            {"id": pid, "pubkey_hex": k["pubkey_hex"], "granted": args.grant}
        )

    node_id = args.node_id or f"node-{os.path.basename(out_dir)}"
    config = {
        "node_id": node_id,
        "listen": args.listen,
        "log_path": os.path.join(data_dir, "ledger.jsonl"),
        # Reference the seed FILE, not the seed. The engine reads an inline hex
        # seed, so provisioning also writes a materialised run config (below)
        # that run-node.sh boots from — the private key never sits in a file
        # that is safe to read, copy or commit.
        "node_seed_file": os.path.join(out_dir, "keys", "node.seed"),
        "checkpoint_every": 100,
        "stale_after_ms": 1800000,
        "dormant_after_ms": 86400000,
        "max_backstep_ms": 2000,
        "device_ts_skew_ms": 600000,
        "quorum": args.quorum if args.quorum is not None else len(principals),
        "time_lock_ms": 86400000,
        "bus_queue_capacity": 256,
        "principals": principal_cfgs,
    }
    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2)
        f.write("\n")
    os.chmod(config_path, 0o644)

    # What the node actually runs on: the config above with `node_seed_file`
    # replaced by the inline `node_seed_hex` the engine understands.
    materialised = dict(config)
    materialised.pop("node_seed_file", None)
    materialised["node_seed_hex"] = node_key["seed_hex"]
    os.makedirs(os.path.join(out_dir, ".run"), exist_ok=True)
    run_config = os.path.join(out_dir, ".run", "tempo.run.json")
    fd = os.open(run_config, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (json.dumps(materialised, indent=2) + "\n").encode())
    finally:
        os.close(fd)
    os.chmod(run_config, 0o600)

    record = {
        "provisioned_at_ms": int(time.time() * 1000),
        "node_id": node_id,
        "listen": args.listen,
        "config": config_path,
        "run_config": run_config,
        "ledger": config["log_path"],
        "principals": [
            {"id": p["id"], "pubkey_hex": p["pubkey_hex"]} for p in principal_cfgs
        ],
        "node_pubkey_hex": node_key["pubkey_hex"],
        "secrets": sorted(["keys/node.seed"] + [f"keys/{p}.seed" for p in principals]),
    }
    with open(os.path.join(out_dir, "provision.json"), "w", encoding="utf-8") as f:
        json.dump(record, f, indent=2)
        f.write("\n")

    print(json.dumps(record, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
