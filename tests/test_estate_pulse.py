#!/usr/bin/env python3
"""Falsifiers for estate-pulse and estate-surface.

Doctrine under test: UNKNOWN over green. Every missing, malformed, stale, or
failed input MUST degrade to UNKNOWN with the reason named -- never a
fabricated green, never a cached success. v3 adds the meta-level falsifiers:
malformed CLAIM lines are skipped AND counted, a RELEASE closes a claim, the
presence ladder honors the estate's 15-minute lapse law, and a v1 feed still
renders with the agents projection honestly absent. Pure functions are tested
directly; the CLI verdict path and the HTTP handler are tested end-to-end.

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
        "lane/alpha": {
            "status": "pending",
            "head": "abc123def4567890",
            "attempts": 1,
            "reason": "claim-gate: missing Claim trailer",
            "seq": 101,
        },
        "lane/beta": {
            "status": "pending",
            "head": "abc123def4567891",
            "attempts": 2,
            "reason": "claim-gate: missing Claim trailer",
            "seq": 102,
        },
        "lane/gamma": {
            "status": "red",
            "head": "999888777666555444333222",
            "attempts": 5,
            "reason": "guarded-paths: mutation blocked",
            "seq": 103,
        },
        "lane/delta": {
            "status": "testing",
            "head": "h0",
            "attempts": 0,
            "reason": "",
            "seq": 104,
        },
        "lane/corrupt": "not-a-dict",
    },
    "candidates": ["x"] * 100,
    "conflicts": ["y"] * 7,
    "verifying": {
        "lane/v1": {"state": "recovery_required"},
        "lane/v2": {"state": "recovery_required"},
    },
    "landed": ["l"] * 1339,
    "retired": 12,
    "timed": None,
    "queued": ["q"],
    "history": [
        {"id": "b1", "outcome": "landed"},
        {"id": "b2", "outcome": "failed"},
        {"id": "b3", "outcome": "landed"},
    ],
}


def _comment(body: str, issue: int = 8898, seconds_ago: float = 0.0) -> dict:
    return {
        "body": body,
        "created_at": _ts(seconds_ago),
        "updated_at": _ts(seconds_ago),
        "issue_url": f"https://api.github.com/repos/chidionyema/idp/issues/{issue}",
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
        self.assertEqual(p["schema"], "estate-pulse.v2")
        self.assertTrue(p["ok"])
        self.assertEqual(p["source"]["seq"], 6298)
        # 'lane/corrupt' is not a dict and must be skipped, not crash the feed.
        self.assertEqual(p["lanes"]["active"], 4)
        self.assertEqual(
            p["lanes"]["by_status"], {"pending": 2, "red": 1, "testing": 1}
        )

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
        self.assertEqual(c["verifying"], 2)  # real schema: dict, counted by len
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


class EngineProjection(unittest.TestCase):
    """Greenlane depth: pending lanes, verifying state buckets, batch outcomes."""

    def test_engine_seq_and_pending(self):
        e = pulse.build_engine(FIXTURE_STATE)
        self.assertEqual(e["seq"], 6298)
        self.assertEqual(e["pending_total"], 2)
        lanes = [x["lane"] for x in e["pending"]]
        self.assertEqual(set(lanes), {"lane/alpha", "lane/beta"})
        # sorted by lane seq, newest first
        self.assertEqual(e["pending"][0]["lane"], "lane/beta")
        self.assertEqual(e["pending"][0]["head"], "abc123def456")  # 12 chars
        self.assertIn("claim-gate", e["pending"][0]["reason"])

    def test_verifying_states_bucketed(self):
        e = pulse.build_engine(FIXTURE_STATE)
        self.assertEqual(e["verifying_states"], {"recovery_required": 2})

    def test_batch_outcomes_bucketed(self):
        e = pulse.build_engine(FIXTURE_STATE)
        self.assertEqual(e["batch_outcomes"], {"landed": 2, "failed": 1})

    def test_empty_state_engine_is_honest(self):
        e = pulse.build_engine({"lanes": {}})
        self.assertEqual(e["pending"], [])
        self.assertEqual(e["pending_total"], 0)
        self.assertEqual(e["verifying_states"], {})
        self.assertEqual(e["batch_outcomes"], {})

    def test_build_pulse_carries_engine(self):
        p = pulse.build_pulse(FIXTURE_STATE)
        self.assertEqual(p["engine"]["seq"], 6298)
        self.assertEqual(p["engine"]["pending_total"], 2)


class AgentsParsing(unittest.TestCase):
    """Meta-level: CLAIM/RELEASE comment lines -> presence. The estate's own
    claim-lapse law is 15 minutes; LIVE means heartbeat within 900s."""

    def test_real_claim_line_parses(self):
        comments = [
            _comment(
                "SHIP-CONTRACT\nCLAIM agent=kimi model=kimi-k3 "
                "paths=platform/estate/bin/estate-pulse,tests/test_estate_pulse.py "
                f"heartbeat={_ts(60)}\nsome other text"
            )
        ]
        events, malformed = pulse.parse_claim_events(comments)
        self.assertEqual(malformed, 0)
        self.assertIn("kimi", events)
        ev = events["kimi"]
        self.assertEqual(ev["model"], "kimi-k3")
        self.assertEqual(ev["event"], "CLAIM")
        self.assertEqual(ev["issue"], 8898)
        self.assertEqual(
            ev["paths"],
            ["platform/estate/bin/estate-pulse", "tests/test_estate_pulse.py"],
        )

    def test_malformed_claim_skipped_and_counted(self):
        comments = [
            _comment(
                f"CLAIM agent=kimi model=kimi-k3 paths=a,b heartbeat={_ts(30)}\n"
                "CLAIM agent=borked model= paths=\n"  # missing heartbeat
                "CLAIM agent=alsotokenless\n"  # missing fields
                "CLAIMX not-a-claim line at all"
            )
        ]
        events, malformed = pulse.parse_claim_events(comments)
        self.assertEqual(
            malformed, 2
        )  # CLAIMX does not even pretend; the two bad CLAIMs count
        self.assertEqual(set(events), {"kimi"})

    def test_release_closes_claim(self):
        comments = [
            _comment(
                f"CLAIM agent=kimi model=kimi-k3 paths=a heartbeat={_ts(120)}",
                seconds_ago=120,
            ),
            _comment("RELEASE agent=kimi", seconds_ago=30),
        ]
        events, _ = pulse.parse_claim_events(comments)
        self.assertEqual(events["kimi"]["event"], "RELEASE")

    def test_latest_comment_wins(self):
        comments = [
            _comment(
                f"CLAIM agent=kimi model=old paths=a heartbeat={_ts(600)}",
                seconds_ago=600,
            ),
            _comment(
                f"CLAIM agent=kimi model=new paths=b heartbeat={_ts(10)}",
                seconds_ago=10,
            ),
        ]
        events, _ = pulse.parse_claim_events(comments)
        self.assertEqual(events["kimi"]["model"], "new")
        self.assertEqual(events["kimi"]["paths"], ["b"])

    def test_two_agents_independent(self):
        comments = [
            _comment(f"CLAIM agent=a model=m1 paths=x heartbeat={_ts(10)}"),
            _comment(f"CLAIM agent=b model=m2 paths=y heartbeat={_ts(10)}"),
        ]
        events, malformed = pulse.parse_claim_events(comments)
        self.assertEqual(malformed, 0)
        self.assertEqual(set(events), {"a", "b"})


class AgentsPresenceLadder(unittest.TestCase):
    """Ladder: LIVE <= 900s (15m lapse law), STALE <= 3600s, else GONE."""

    def _presence(self, seconds_ago: float) -> str:
        comments = [
            _comment(f"CLAIM agent=k model=m paths=a heartbeat={_ts(seconds_ago)}")
        ]
        proj = pulse.build_agents_projection(comments, "")
        return proj["agents"][0]["presence"]

    def test_just_now_is_live(self):
        self.assertEqual(self._presence(0), "LIVE")

    def test_at_900_still_live(self):
        self.assertEqual(self._presence(899), "LIVE")

    def test_past_900_is_stale(self):
        self.assertEqual(self._presence(901), "STALE")

    def test_at_3600_still_stale(self):
        self.assertEqual(self._presence(3599), "STALE")

    def test_past_3600_is_gone(self):
        self.assertEqual(self._presence(3601), "GONE")

    def test_release_is_gone(self):
        comments = [_comment("RELEASE agent=k", seconds_ago=5)]
        proj = pulse.build_agents_projection(comments, "")
        self.assertEqual(proj["agents"][0]["presence"], "GONE")

    def test_unparseable_heartbeat_is_unknown(self):
        comments = [_comment("CLAIM agent=k model=m paths=a heartbeat=not-a-time")]
        proj = pulse.build_agents_projection(comments, "")
        self.assertEqual(proj["agents"][0]["presence"], "UNKNOWN")


class AgentsProjectionHonesty(unittest.TestCase):
    def test_fetch_failure_says_unavailable_with_reason(self):
        proj = pulse.build_agents_projection(None, "HTTP 403 from GitHub API")
        self.assertFalse(proj["available"])
        self.assertIn("HTTP 403", proj["reason"])
        self.assertEqual(proj["agents"], [])

    def test_empty_comments_is_available_with_zero_agents(self):
        proj = pulse.build_agents_projection([], "")
        self.assertTrue(proj["available"])
        self.assertEqual(proj["agents"], [])
        self.assertEqual(proj["malformed"], 0)

    def test_truncation_warning_carried(self):
        proj = pulse.build_agents_projection(
            [], "comment pages truncated at bounded fetch"
        )
        self.assertTrue(proj["available"])
        self.assertIn("truncated", proj["warning"])


class FailureAndAtomicWrite(unittest.TestCase):
    def test_failure_pulse_invents_nothing(self):
        p = pulse.failure_pulse("HTTP 403 from GitHub API")
        self.assertFalse(p["ok"])
        self.assertEqual(p["error"], "HTTP 403 from GitHub API")
        self.assertIsNone(p["lanes"]["active"])
        self.assertEqual(p["counters"], {})
        self.assertFalse(p["agents"]["available"])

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


def _agents_proj(presence_seconds: float = 10.0, issue: int = 8898) -> dict:
    comments = [
        _comment(
            f"CLAIM agent=kimi model=kimi-k3 paths=a heartbeat={_ts(presence_seconds)}",
            issue=issue,
        )
    ]
    return pulse.build_agents_projection(comments, "")


class TopologyProjection(unittest.TestCase):
    """The estate as a flow: stage counts plus gate classification of the
    blocked lanes. Gate classes are inference from reason strings."""

    def test_flow_counts_stages(self):
        f = pulse.build_topology(FIXTURE_STATE)["flow"]
        self.assertEqual(f["candidates"], 100)
        self.assertEqual(f["pending"], 2)
        self.assertEqual(f["testing"], 1)
        self.assertEqual(f["red"], 1)
        self.assertEqual(f["conflicts"], 7)
        self.assertEqual(f["verifying"], 2)
        self.assertEqual(f["landed"], 1339)

    def test_gates_classified_from_reasons(self):
        g = pulse.build_topology(FIXTURE_STATE)["gates"]
        self.assertEqual(g.get("claim-gate"), 2)
        self.assertEqual(g.get("guarded-paths"), 1)

    def test_corrupt_lane_skipped_not_counted(self):
        t = pulse.build_topology(FIXTURE_STATE)
        self.assertEqual(sum(t["gates"].values()), 3)

    def test_empty_state_honest(self):
        t = pulse.build_topology({"lanes": {}})
        self.assertEqual(t["flow"]["pending"], 0)
        self.assertEqual(t["gates"], {})

    def test_classify_gate_rules(self):
        self.assertEqual(
            pulse.classify_gate("no live claim: no `Claim:` line"), "claim-gate"
        )
        self.assertEqual(
            pulse.classify_gate("trusted DoF [x]: missing Genesis-Resolves"),
            "dof-genesis",
        )
        self.assertEqual(
            pulse.classify_gate("ci-success failure https://x"), "ci-success"
        )
        self.assertEqual(
            pulse.classify_gate("guarded-paths failure https://x"), "guarded-paths"
        )
        self.assertEqual(pulse.classify_gate("something else entirely"), "other")

    def test_topology_accepts_int_counts(self):
        state = {
            "candidates": 6585,
            "conflicts": 435,
            "landed": 1339,
            "verifying": {"lane/a": {"batch": "b1"}},
            "lanes": {
                "lane/a": {"status": "pending", "reason": "no live claim: x"},
                "lane/b": {"status": "red", "reason": "guarded-paths: y"},
                "lane/c": {"status": "testing"},
            },
        }
        topo = pulse.build_topology(state)
        self.assertEqual(topo["flow"]["candidates"], 6585)
        self.assertEqual(topo["flow"]["conflicts"], 435)
        self.assertEqual(topo["flow"]["landed"], 1339)
        self.assertEqual(topo["flow"]["verifying"], 1)
        self.assertEqual(topo["flow"]["pending"], 1)
        self.assertEqual(topo["flow"]["red"], 1)
        self.assertEqual(topo["flow"]["testing"], 1)
        self.assertEqual(topo["gates"]["claim-gate"], 1)
        self.assertEqual(topo["gates"]["guarded-paths"], 1)


class JourneyProjection(unittest.TestCase):
    """The agent's-eye gauntlet: six stages evaluated from the agent's own
    heartbeat and attributable lanes. Land is never claimed."""

    STATE = dict(
        FIXTURE_STATE,
        lanes=dict(
            FIXTURE_STATE["lanes"],
            **{
                "lane/kimi-pulse": {
                    "status": "pending",
                    "head": "h1",
                    "attempts": 0,
                    "reason": "no live claim: chidionyema/idp#8898 heartbeat lapsed",
                    "seq": 1,
                },
                "lane/other-work": {
                    "status": "pending",
                    "head": "h2",
                    "attempts": 0,
                    "reason": "no live claim: chidionyema/idp#8898 other",
                    "seq": 2,
                },
            },
        ),
    )

    def test_journey_shape_and_stage_states(self):
        j = pulse.build_journey(self.STATE, _agents_proj())
        self.assertTrue(j["available"])
        self.assertEqual(
            j["stages"], ["declare", "claim", "push", "pickup", "gates", "land"]
        )
        w = j["journeys"][0]
        self.assertEqual(w["agent"], "kimi")
        self.assertEqual(w["stages"]["declare"]["state"], "pass")
        self.assertEqual(w["stages"]["claim"]["state"], "pass")
        self.assertEqual(w["stages"]["push"]["state"], "pass")
        self.assertEqual(w["stages"]["pickup"]["state"], "wait")
        self.assertEqual(w["stages"]["gates"]["state"], "fail")
        self.assertIn("claim-gate", w["stages"]["gates"]["note"])
        self.assertEqual(w["stages"]["land"]["state"], "unknown")  # never fabricated

    def test_attribution_by_prefix_and_issue_tag(self):
        w = pulse.build_journey(self.STATE, _agents_proj())["journeys"][0]
        lanes = [m["lane"] for m in w["lanes"]]
        self.assertIn("lane/kimi-pulse", lanes)  # lane/<agent>- prefix
        self.assertIn("lane/other-work", lanes)  # #8898 in the reason
        self.assertNotIn("lane/alpha", lanes)  # neither -> not attributable

    def test_stale_heartbeat_fails_claim_stage(self):
        w = pulse.build_journey(self.STATE, _agents_proj(1200))["journeys"][0]
        self.assertEqual(w["stages"]["claim"]["state"], "fail")

    def test_unavailable_agents_empty_journeys(self):
        j = pulse.build_journey(
            self.STATE, {"available": False, "reason": "x", "agents": []}
        )
        self.assertFalse(j["available"])
        self.assertEqual(j["journeys"], [])

    def test_no_lanes_is_wait_never_pass(self):
        w = pulse.build_journey({"lanes": {}}, _agents_proj())["journeys"][0]
        self.assertEqual(w["stages"]["push"]["state"], "wait")
        self.assertEqual(w["stages"]["land"]["state"], "unknown")

    def test_build_pulse_carries_topology_and_journey(self):
        p = pulse.build_pulse(self.STATE, _agents_proj())
        self.assertEqual(p["topology"]["flow"]["pending"], 4)
        self.assertEqual(p["journey"]["journeys"][0]["agent"], "kimi")


class SurfaceShell(unittest.TestCase):
    """v3 contract: the server is thin -- shell + raw feed. The page computes
    the verdict in the browser with the SAME ladder the poller ships, renders
    the meta sections from the feed, and degrades honestly on a v1 feed."""

    def _shell(self, max_age=180.0):
        return surface.SHELL.replace("__MAX_AGE__", repr(max_age))

    def test_shell_is_self_contained_app(self):
        s = self._shell()
        self.assertIn('<main id="app">', s)
        self.assertIn("Estate Observatory", s)
        self.assertIn("/pulse.json", s)
        self.assertIn("<script>", s)  # client polls and renders; server does not

    def test_max_age_stamped_no_placeholder_left(self):
        s = self._shell(240.0)
        self.assertIn("maxAge: 240.0", s)
        self.assertNotIn("__MAX_AGE__", s)

    def test_client_enforces_unknown_over_green(self):
        s = self._shell()
        self.assertIn("does not fabricate green", s)
        # the browser-side verdict ladder mirrors pulse.verdict_for exactly
        self.assertIn("ageS <= CFG.maxAge", s)
        self.assertIn("3 * CFG.maxAge", s)
        self.assertIn('["UNKNOWN", "feed missing or unknown schema"]', s)

    def test_client_accepts_v1_and_v2(self):
        s = self._shell()
        self.assertIn('"estate-pulse.v1"', s)
        self.assertIn('"estate-pulse.v2"', s)
        # v1 feeds degrade honestly in the meta sections, not to UNKNOWN
        self.assertIn("feed carries no agents projection", s)

    def test_client_renders_agents_and_engine(self):
        s = self._shell()
        self.assertIn("renderAgents", s)
        self.assertIn("renderEngine", s)
        self.assertIn("agents projection unavailable", s)
        self.assertIn("Pending lanes", s)
        self.assertIn("malformed claim line(s) skipped", s)

    def test_client_renders_topology_and_journey(self):
        s = self._shell()
        self.assertIn("renderTopology", s)
        self.assertIn("renderJourney", s)
        self.assertIn("feed carries no topology projection", s)
        self.assertIn("feed carries no journey projection", s)
        self.assertIn("gate classes inferred from reasons", s)
        self.assertIn("Agent journey", s)
        # the gauntlet renders as a stepper with pass/fail/wait/unknown states
        self.assertIn("stepper", s)
        self.assertIn("step.pass", s)
        self.assertIn("step.fail", s)
        self.assertIn("step.unknown", s)

    def test_client_escapes_html(self):
        s = self._shell()
        self.assertIn("&amp;", s)  # esc() maps the five HTML-dangerous chars
        self.assertIn("&#39;", s)

    def test_noscript_degrades_to_unknown(self):
        s = self._shell()
        self.assertIn("<noscript>", s)
        self.assertIn("unverified is UNKNOWN", s)

    def test_no_external_assets(self):
        s = self._shell()
        self.assertNotIn("https://", s.split("<script>")[0].split("</style>")[0])
        self.assertNotIn("src=", s)  # no external scripts
        self.assertNotIn("href=", s)  # no external styles/fonts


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
            payload = _fresh_payload()
            pulse.write_atomic(feed, payload)
            base = self._serve(feed)
            with urllib.request.urlopen(base + "/") as r:  # noqa: S310 -- loopback test server
                self.assertEqual(r.status, 200)
                body = r.read().decode()
                self.assertIn('<main id="app">', body)
                self.assertNotIn("__MAX_AGE__", body)  # config stamped at serve time
                self.assertEqual(r.headers.get("Cache-Control"), "no-store")
            with urllib.request.urlopen(base + "/pulse.json") as r:  # noqa: S310 -- loopback test server
                self.assertEqual(r.status, 200)
                # the endpoint is a passthrough: bytes out are bytes on disk
                self.assertEqual(json.load(r), payload)
                self.assertEqual(r.headers.get("Cache-Control"), "no-store")
            with self.assertRaises(urllib.error.HTTPError) as cm:
                urllib.request.urlopen(base + "/nope")  # noqa: S310 -- loopback test server
            self.assertEqual(cm.exception.code, 404)

    def test_pulse_json_503_when_feed_absent(self):
        base = self._serve("/nonexistent/pulse.json")
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(base + "/pulse.json")  # noqa: S310 -- loopback test server
        self.assertEqual(cm.exception.code, 503)
        body = json.loads(cm.exception.read())
        self.assertFalse(body["ok"])


if __name__ == "__main__":
    unittest.main()
