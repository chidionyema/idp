"""idp#7771: the founder's standing rules, as code -- an unbuilt lane stops freezing the estate,
and a deferred security exception never lapses on everyone at once."""

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UNBUILT = ROOT / "bin" / "estate-lane-unbuilt"


def _ladder(tmp_path, state="active", unbuilt=None):
    leg = {
        "name": "submit edge",
        "url": "https://submit.{zone}/health",
        "state": state,
        "expect": [200],
    }
    if unbuilt:
        leg["unbuilt"] = unbuilt
    p = tmp_path / "lanes.json"
    p.write_text(json.dumps({"services": [{"service": "estate-doors", "legs": [leg]}]}))
    return p


def _run(tmp_path, ladder, code, since, now, answers=1):
    obs = tmp_path / "obs.json"
    obs.write_text(
        json.dumps(
            [
                {
                    "url": "https://submit.{zone}/health",
                    "code": code,
                    "since": since,
                    "incident": 8856,
                    "service_answers": answers,
                }
            ]
        )
    )
    r = subprocess.run(
        [str(UNBUILT), "--observed", str(obs), "--now", now, "--file", str(ladder)],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert r.returncode == 0, r.stdout + r.stderr
    return json.loads(ladder.read_text())["services"][0]["legs"][0]


def test_no_origin_for_more_than_two_hours_moves_the_leg_to_planned_with_its_evidence(
    tmp_path,
):
    leg = _run(
        tmp_path, _ladder(tmp_path), 525, "2026-11-30T02:33:00Z", "2026-11-30T12:50:00Z"
    )
    assert leg["state"] == "planned"
    assert leg["unbuilt"]["code"] == 525 and leg["unbuilt"]["incident"] == 8856


def test_a_dark_service_is_an_outage_and_is_never_moved(tmp_path):
    """Path of least resistance: an agent waiting out a real outage must not get it retired."""
    leg = _run(
        tmp_path,
        _ladder(tmp_path),
        522,
        "2026-11-29T00:00:00Z",
        "2026-11-30T12:50:00Z",
        answers=0,
    )
    assert leg["state"] == "active"


def test_unbuilt_is_a_holding_state_that_expires_after_seven_days(tmp_path):
    ladder = _ladder(
        tmp_path,
        "planned",
        {
            "code": 525,
            "rule": "bin/estate-lane-unbuilt",
            "incident": 8856,
            "moved_at": "2026-11-20T00:00:00Z",
        },
    )
    leg = _run(tmp_path, ladder, 525, "2026-11-19T00:00:00Z", "2026-11-30T12:50:00Z")
    assert leg["state"] == "active" and "unbuilt" not in leg


def test_inside_two_hours_the_freeze_still_holds(tmp_path):
    leg = _run(
        tmp_path, _ladder(tmp_path), 525, "2026-11-30T12:00:00Z", "2026-11-30T12:50:00Z"
    )
    assert leg["state"] == "active"


def test_a_real_outage_never_moves_a_leg(tmp_path):
    leg = _run(
        tmp_path, _ladder(tmp_path), 503, "2026-11-29T00:00:00Z", "2026-11-30T12:50:00Z"
    )
    assert leg["state"] == "active"


def test_a_revived_door_is_guarded_again_at_once(tmp_path):
    ladder = _ladder(
        tmp_path,
        "planned",
        {
            "code": 525,
            "rule": "bin/estate-lane-unbuilt",
            "incident": 8856,
            "moved_at": "2026-11-30T12:50:00Z",
        },
    )
    leg = _run(tmp_path, ladder, 200, "2026-11-30T13:00:00Z", "2026-11-30T13:01:00Z")
    assert leg["state"] == "active" and "unbuilt" not in leg


def test_a_hand_planned_leg_is_never_reactivated_by_the_rule(tmp_path):
    leg = _run(
        tmp_path,
        _ladder(tmp_path, "planned"),
        200,
        "2026-11-30T13:00:00Z",
        "2026-11-30T13:01:00Z",
    )
    assert leg["state"] == "planned"


def test_measure_probes_the_leg_and_dates_it_by_its_open_incident(tmp_path):
    import http.server
    import os
    import threading

    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 -- http.server's own name
            self.send_response(200 if self.path == "/live" else 525)
            self.end_headers()

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/health"
    ladder = tmp_path / "lanes.json"
    ladder.write_text(
        json.dumps(
            {
                "services": [
                    {
                        "service": "estate-doors",
                        "legs": [
                            {
                                "name": "submit edge",
                                "provider": "cloudflare",
                                "role": "primary",
                                "state": "active",
                                "url": url,
                                "expect": [200],
                            },
                            {
                                "name": "live state",
                                "provider": "cloudflare",
                                "role": "primary",
                                "state": "active",
                                "url": url.replace("/health", "/live"),
                                "expect": [200],
                            },
                        ],
                    }
                ]
            }
        )
    )
    fake = tmp_path / "bin"
    fake.mkdir()
    (fake / "gh").write_text(
        '#!/bin/sh\necho \'[{"number": 8856, "createdAt": "2026-11-30T02:33:00Z"}]\'\n'
    )
    (fake / "gh").chmod(0o755)
    env = {**os.environ, "PATH": f"{fake}:{os.environ['PATH']}"}
    (
        env.pop("HTTPS_PROXY", None),
        env.pop("HTTP_PROXY", None),
        env.pop("https_proxy", None),
        env.pop("http_proxy", None),
    )
    try:
        r = subprocess.run(
            [
                str(UNBUILT),
                "--measure",
                "--now",
                "2026-11-30T12:50:00Z",
                "--file",
                str(ladder),
            ],
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
    finally:
        srv.shutdown()
    assert r.returncode == 0, r.stdout + r.stderr
    leg = json.loads(ladder.read_text())["services"][0]["legs"][0]
    assert leg["state"] == "planned" and leg["unbuilt"]["incident"] == 8856, leg
