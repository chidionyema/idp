"""Falsifier tests for platform/tempo import (#7833) and Tempo -> live-state heartbeat emitter."""

from __future__ import annotations

import json
import re
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPO_DIR = ROOT / "platform" / "tempo"
EMITTER = TEMPO_DIR / "tools" / "emit-live-heartbeats.mjs"
SWEEP = ROOT / "platform" / "estate-live-state" / "scripts" / "sweep.mjs"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class _TempoMockServer:
    def __init__(self, health_body: dict, state_body: dict, status: int = 200) -> None:
        self.health_body = health_body
        self.state_body = state_body
        self.status = status
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/health":
                    payload = json.dumps(outer.health_body).encode()
                elif self.path == "/state":
                    payload = json.dumps(outer.state_body).encode()
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(outer.status)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, fmt: str, *args: object) -> None:
                return

        self._server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> _TempoMockServer:
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._server.shutdown()
        self._server.server_close()


class PlatformTempoImportTests(unittest.TestCase):
    def test_import_tree_and_pinned_sha_present(self) -> None:
        import_sha = (TEMPO_DIR / "IMPORT-SHA").read_text(encoding="utf-8").strip()
        self.assertRegex(import_sha, SHA_RE)
        for rel in (
            "Cargo.toml",
            "Cargo.lock",
            "PLATFORM-INTEGRATION.md",
            "docs/upstream-tree.sha256",
            "crates/tempo-core/src/lib.rs",
            "crates/tempo-adapters/src/lib.rs",
            "crates/tempo-estate/src/estate.rs",
            "tools/emit-live-heartbeats.mjs",
        ):
            self.assertTrue((TEMPO_DIR / rel).is_file(), f"missing {rel}")

    def test_emitter_healthy_tempo_node_produces_receipted_atoms(self) -> None:
        health = {
            "ok": True,
            "node_id": "tempo-prod-1",
            "last_seq": 42,
            "time_confidence": "high",
        }
        state = {
            "node_id": "tempo-prod-1",
            "version": "2.0.0",
            "time": {"ts": 1764750000000, "confidence": "high"},
            "ledger": {
                "last_seq": 42,
                "records": 42,
                "torn_recovered": False,
                "refused": None,
            },
            "bus": {"loss_counts": {}, "total_dropped": 0},
            "principals": [
                {
                    "id": "alice",
                    "granted": "U2",
                    "liveness": "alive",
                    "effective_authority": "U2",
                    "last_seen_ms": 1764750000000,
                    "anomaly_reasons": [],
                    "frozen": False,
                    "demoted": False,
                },
                {
                    "id": "bob",
                    "granted": "U2",
                    "liveness": "anomaly",
                    "effective_authority": "U1",
                    "last_seen_ms": 1764749990000,
                    "anomaly_reasons": ["pulse_drop"],
                    "frozen": False,
                    "demoted": True,
                },
            ],
        }
        with _TempoMockServer(health, state) as srv:
            out = subprocess.run(
                ["node", str(EMITTER), "--dry-run", "--url", srv.url],
                capture_output=True,
                text=True,
                check=True,
            )
        parsed = json.loads(out.stdout)
        self.assertEqual(parsed["count"], 3)
        node_atom, alice_atom, bob_atom = parsed["atoms"]
        self.assertEqual(node_atom["entity_id"], "liveness:tempo-node")
        self.assertEqual(node_atom["tempo_kind"], "heartbeat")
        self.assertRegex(node_atom["authority"]["receipt_sha256"], SHA256_RE)
        self.assertEqual(alice_atom["entity_id"], "tempo:tempo-prod-1:alice")
        self.assertEqual(alice_atom["tempo_kind"], "heartbeat")
        self.assertRegex(alice_atom["authority"]["receipt_sha256"], SHA256_RE)
        self.assertEqual(bob_atom["entity_id"], "tempo:tempo-prod-1:bob")
        self.assertEqual(bob_atom["tempo_kind"], "anomaly")
        self.assertIsNone(bob_atom["authority"]["receipt_sha256"])

    def test_emitter_refuses_illumination_on_degraded_or_refused_ledger(self) -> None:
        health = {
            "ok": False,
            "node_id": "tempo-prod-1",
            "last_seq": 7,
            "time_confidence": "degraded",
        }
        state = {
            "node_id": "tempo-prod-1",
            "version": "2.0.0",
            "time": {"ts": 1764750000000, "confidence": "degraded"},
            "ledger": {
                "last_seq": 7,
                "records": 7,
                "torn_recovered": False,
                "refused": "tamper",
            },
            "bus": {"loss_counts": {}, "total_dropped": 2},
            "principals": [],
        }
        with _TempoMockServer(health, state) as srv:
            out = subprocess.run(
                ["node", str(EMITTER), "--dry-run", "--url", srv.url],
                capture_output=True,
                text=True,
                check=True,
            )
        parsed = json.loads(out.stdout)
        atom = parsed["atoms"][0]
        self.assertEqual(atom["entity_id"], "liveness:tempo-node")
        self.assertEqual(atom["tempo_kind"], "anomaly")
        self.assertIsNone(atom["authority"]["receipt_sha256"])

    def test_emitter_without_live_url_reports_provisional_never_fake_green(
        self,
    ) -> None:
        out = subprocess.run(
            ["node", str(EMITTER), "--dry-run"],
            capture_output=True,
            text=True,
            check=True,
            env={"PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"},
        )
        parsed = json.loads(out.stdout)
        self.assertEqual(parsed["count"], 1)
        atom = parsed["atoms"][0]
        self.assertEqual(atom["entity_id"], "liveness:tempo-node")
        self.assertEqual(atom["tempo_kind"], "observation")
        self.assertIsNone(atom["authority"]["receipt_sha256"])
        self.assertEqual(atom["state"]["verdict"], "IMPORTED_AWAITING_LIVE_HOST")

    def test_emitter_unreachable_url_emits_anomaly_with_null_receipt(self) -> None:
        out = subprocess.run(
            ["node", str(EMITTER), "--dry-run", "--url", "http://127.0.0.1:9"],
            capture_output=True,
            text=True,
            check=True,
        )
        parsed = json.loads(out.stdout)
        self.assertEqual(parsed["count"], 1)
        atom = parsed["atoms"][0]
        self.assertEqual(atom["entity_id"], "liveness:tempo-node")
        self.assertEqual(atom["tempo_kind"], "anomaly")
        self.assertIsNone(atom["authority"]["receipt_sha256"])

    def test_sweep_wires_tempo_emitter_under_cloud_origin_guard(self) -> None:
        src = SWEEP.read_text(encoding="utf-8")
        self.assertIn("emit-live-heartbeats.mjs", src)
        self.assertIn("isCloudLiveStateOrigin(base)", src)
        self.assertNotIn("base.startsWith(", src)


if __name__ == "__main__":
    unittest.main()
