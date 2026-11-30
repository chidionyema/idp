#!/usr/bin/env python3
"""Falsifiers for estate-pulse and estate-surface.

Doctrine under test: UNKNOWN over green. Every missing, malformed, stale, or
failed input MUST degrade to UNKNOWN with the reason named -- never a
fabricated green, never a cached success. Pure functions are tested directly;
the CLI verdict path and the HTTP handler are tested end-to-end.

Runs on stdlib unittest alone (zero-dependency, like the tools):
    python3 -m unittest tests.test_estate_pulse -v
"""

from __future__ import annotations

import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BIN = REPO_ROOT / "platform" / "estate" / "bin"


def _load(name: str, path: Path):
    # Extensionless executables: spec_from_file_location cannot infer a loader.
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


pulse = _load("estate_pulse", BIN / "estate-pulse")
surface = _load("estate_surface", BIN / "estate-surface")

STAMP = "%Y-%m-%dT%H:%M:%SZ"


def _ts(seconds_ago: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds_ago)).strftime(STAMP)


FIXTURE_STATE = {
    "seq": 6298,
    "lanes": {
        "lane/alpha": {"status": "pending", "head": "abc123def4567890", "attempts": 1,
                       "reason": "claim-gate: missing Claim trailer"},
        "lane/beta": {"status": "pending", "head": "abc123def4567891", "attempts": 2,
                      "reason": "claim-gate: missing Claim trailer"},
        "lane/gamma": {"status": "red", "head": "999888777666555444333222", "attempts": 5,
                       "reason": "guarded-paths: mutation blocked"},
        "lane/delta": {"status": "testing", "head": "h0", "attempts": 0, "reason": ""},
        "lane/corrupt": "not-a-dict",
    },
    "candidates": ["x"] * 100,
    "conflicts": ["y"] * 7,
    "verifying": ["z"] * 3,
    "landed": ["l"] * 1339,
    "retired": 12,
    "timed": None,
    "queued": ["q"],
}


def _fresh_payload(ok: bool = True, seconds_ago: float = 5.0) -> dict:
    if not ok:
        return pulse.failure_pulse("unit-test induced failure")
    p = pulse.build_pulse(FIXTURE_STATE)
    p["generated_at"] = _ts(seconds_ago)
    return p


class VerdictBoundaries(unittest.TestCase):
    """verdict_for: the LIVE/STALE/UNKNOWN ladder, boundaries inclusive as documented."""

    def test_missing_age_is_unknown(self):
        self.assertEqual(pulse.verdict_for(None, 180), ("UNKNOWN", 2))

    def test_zero_age_is_live(self):
        self.assertEqual(pulse.verdict_for(0, 180), ("LIVE", 0))

    def test_at_max_age_still_live(self):
        self.assertEqual(pulse.verdict_for(180, 180), ("LIVE", 0))

    def test_just_past_max_is_stale(self):
        self.assertEqual(pulse.verdict_for(181, 180), ("STALE", 1))

    def test_at_triple_max_still_stale(self):
        self.assertEqual(pulse.verdict_for(540, 180), ("STALE", 1))

    def test_past_triple_max_is_unknown(self):
        self.assertEqual(pulse.verdict_for(541, 180), ("UNKNOWN", 2))


class BuildPulse(unittest.TestCase):
    def test_counts_and_shape(self):
        p = pulse.build_pulse(FIXTURE_STATE)
        self.assertEqual(p["schema"], "estate-pulse.v1")
        self.assertTrue(p["ok"])
        self.assertEqual(p["source"]["seq"], 6298)
        # 'lane/corrupt' is not a dict and must be skipped, not crash the feed.
        self.assertEqual(p["lanes"]["active"], 4)
        self.assertEqual(p["lanes"]["by_status"], {"pending": 2, "red": 1, "testing": 1})

    def test_red_lane_detail_truncated_and_complete(self):
        p = pulse.build_pulse(FIXTURE_STATE)
        red = p["lanes"]["red"]
        self.assertEqual(len(red), 1)
        self.assertEqual(red[0]["lane"], "lane/gamma")
        self.assertEqual(red[0]["head"], "999888777666")  # 12 chars
        self.assertEqual(red[0]["attempts"], 5)
        self.assertIn("guarded-paths", red[0]["reason"])

    def test_counters_len_int_and_none(self):
        p = pulse.build_pulse(FIXTURE_STATE)
        c = p["counters"]
        self.assertEqual(c["candidates"], 100)
        self.assertEqual(c["landed"], 1339)
        self.assertEqual(c["retired"], 12)
        self.assertIsNone(c["timed"])
        self.assertEqual(c["queued"], 1)

    def test_reasons_bucketed_on_colon(self):
        p = pulse.build_pulse(FIXTURE_STATE)
        self.assertEqual(p["top_pending_reasons"].get("claim-gate"), 2)
        self.assertEqual(p["top_pending_reasons"].get("guarded-paths"), 1)

    def test_empty_state_yields_empty_honest_pulse(self):
        p = pulse.build_pulse({"lanes": {}})
        self.assertEqual(p["lanes"]["active"], 0)
        self.assertEqual(p["lanes"]["red"], [])


class FailureAndAtomicWrite(unittest.TestCase):
    def test_failure_pulse_invents_nothing(self):
        p = pulse.failure_pulse("HTTP 403 from GitHub API")
        self.assertFalse(p["ok"])
        self.assertEqual(p["error"], "HTTP 403 from GitHub API")
        self.assertIsNone(p["lanes"]["active"])
        self.assertEqual(p["counters"], {})

    def test_write_atomic_roundtrip_no_leftovers(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "pulse.json")
            payload = _fresh_payload()
            pulse.write_atomic(out, payload)
            with open(out, encoding="utf-8") as f:
                self.assertEqual(json.load(f), payload)
            self.assertEqual(os.listdir(d), ["pulse.json"])  # no tmp residue


class VerdictCLI(unittest.TestCase):
    """The exit codes are the contract: 0 LIVE, 1 STALE, 2 UNKNOWN."""

    def _run(self, path: str, max_age: float = 180.0):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = pulse.main(["verdict", "--file", path, "--max-age", str(max_age)])
        return buf.getvalue().strip(), rc

    def test_missing_file_unknown(self):
        out, rc = self._run("/nonexistent/pulse.json")
        self.assertEqual((out, rc), ("UNKNOWN", 2))

    def test_malformed_json_unknown(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            Path(p).write_text("{not json", encoding="utf-8")
            out, rc = self._run(p)
        self.assertEqual((out, rc), ("UNKNOWN", 2))

    def test_failed_feed_unknown(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            pulse.write_atomic(p, _fresh_payload(ok=False))
            out, rc = self._run(p)
        self.assertEqual((out, rc), ("UNKNOWN", 2))

    def test_fresh_feed_live(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            pulse.write_atomic(p, _fresh_payload(seconds_ago=5))
            out, rc = self._run(p)
        self.assertEqual((out, rc), ("LIVE", 0))

    def test_stale_feed_stale(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            pulse.write_atomic(p, _fresh_payload(seconds_ago=300))
            out, rc = self._run(p)
        self.assertEqual((out, rc), ("STALE", 1))

    def test_ancient_feed_unknown(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            pulse.write_atomic(p, _fresh_payload(seconds_ago=3600))
            out, rc = self._run(p)
        self.assertEqual((out, rc), ("UNKNOWN", 2))


class SurfaceLogic(unittest.TestCase):
    def test_read_feed_missing(self):
        payload, err = surface.read_feed("/nonexistent/pulse.json")
        self.assertIsNone(payload)
        self.assertIn("not found", err)

    def test_read_feed_wrong_schema(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            Path(p).write_text(json.dumps({"schema": "other.v9", "ok": True}), encoding="utf-8")
            payload, err = surface.read_feed(p)
        self.assertIsNone(payload)
        self.assertIn("schema", err)

    def test_feed_age_malformed_timestamp(self):
        self.assertIsNone(surface.feed_age({"generated_at": "not-a-time"}))
        self.assertIsNone(surface.feed_age({}))

    def test_verdict_of_ladder(self):
        p = _fresh_payload()
        self.assertEqual(surface.verdict_of(None, "gone", None, 180)[0], "UNKNOWN")
        v, r = surface.verdict_of(pulse.failure_pulse("x"), "", 5, 180)
        self.assertEqual((v, r), ("UNKNOWN", "x"))
        self.assertEqual(surface.verdict_of(p, "", None, 180)[0], "UNKNOWN")
        self.assertEqual(surface.verdict_of(p, "", 5, 180)[0], "LIVE")
        self.assertEqual(surface.verdict_of(p, "", 300, 180)[0], "STALE")
        self.assertEqual(surface.verdict_of(p, "", 3600, 180)[0], "UNKNOWN")


class SurfaceRender(unittest.TestCase):
    def _render(self, payload=None, seconds_ago=5.0):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "pulse.json")
            if payload is not None:
                if payload.get("ok"):
                    payload["generated_at"] = _ts(seconds_ago)
                pulse.write_atomic(p, payload)
            return surface.render(p, 180.0)

    def test_missing_feed_renders_unknown_not_green(self):
        html = self._render(payload=None)
        self.assertIn("UNKNOWN", html)
        self.assertIn("does not fabricate green", html)
        self.assertNotIn('class="verdict LIVE"', html)

    def test_fresh_feed_renders_live_numbers(self):
        html = self._render(payload=_fresh_payload())
        self.assertIn('class="verdict LIVE"', html)
        self.assertIn("lane/gamma", html)
        self.assertIn("1339", html)  # landed counter reaches the surface
        self.assertIn("seq 6298", html)

    def test_stale_feed_shows_stale_warning(self):
        html = self._render(payload=_fresh_payload(), seconds_ago=300)
        self.assertIn('class="verdict STALE"', html)
        self.assertIn("do not act on them", html)

    def test_ancient_feed_renders_unknown(self):
        html = self._render(payload=_fresh_payload(), seconds_ago=3600)
        self.assertIn("UNKNOWN", html)
        self.assertIn("does not fabricate green", html)

    def test_lane_names_html_escaped(self):
        evil = dict(FIXTURE_STATE)
        evil["lanes"] = {"lane/<script>alert(1)</script>": {
            "status": "red", "head": "h", "attempts": 1, "reason": "x"}}
        payload = pulse.build_pulse(evil)
        html = self._render(payload=payload)
        self.assertNotIn("<script>alert(1)</script>", html)
        self.assertIn("&lt;script&gt;", html)


class SurfaceHTTP(unittest.TestCase):
    """End-to-end: real server on an ephemeral port, real HTTP."""

    def _serve(self, feed_path):
        surface.Handler.feed_path = feed_path
        surface.Handler.max_age = 180.0
        srv = ThreadingHTTPServer(("127.0.0.1", 0), surface.Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return f"http://127.0.0.1:{srv.server_address[1]}"

    def test_routes(self):
        with tempfile.TemporaryDirectory() as d:
            feed = os.path.join(d, "pulse.json")
            pulse.write_atomic(feed, _fresh_payload())
            base = self._serve(feed)
            with urllib.request.urlopen(base + "/") as r:
                self.assertEqual(r.status, 200)
                self.assertIn("LIVE", r.read().decode())
            with urllib.request.urlopen(base + "/pulse.json") as r:
                self.assertEqual(r.status, 200)
                self.assertEqual(json.load(r)["schema"], "estate-pulse.v1")
            with self.assertRaises(urllib.error.HTTPError) as cm:
                urllib.request.urlopen(base + "/nope")
            self.assertEqual(cm.exception.code, 404)

    def test_pulse_json_503_when_feed_absent(self):
        base = self._serve("/nonexistent/pulse.json")
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(base + "/pulse.json")
        self.assertEqual(cm.exception.code, 503)
        body = json.loads(cm.exception.read())
        self.assertFalse(body["ok"])


if __name__ == "__main__":
    unittest.main()
