"""One founder tap enrolls the fleet, and every runtime's bridge then serves the gateway's tools.

AC-E1 One request asks for every fleet runtime (vendor-named runtimes excluded), the founder gets ONE
      link through the Telegram door, and a run that ends PENDING resumes rather than asking again.
AC-E2 On approval every grant lands in the vault entry ESTATE_TOOL_GRANTS and no grant is printed.
AC-E3 A denied or expired request is refused, and the next run asks afresh.
AC-E4 The bridge lists the gateway's tools beside memory with this runtime's grant and forwards a
      call to them; with no grant it lists none and a call says how to enroll.
"""

from __future__ import annotations

import base64
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENROLL = ROOT / "bin" / "estate-tool-enroll"


def grant_for(sub: str) -> str:
    body = (
        base64.urlsafe_b64encode(
            json.dumps({"sub": sub, "exp": 4102444800, "tier": 1}).encode()
        )
        .decode()
        .rstrip("=")
    )
    return f"mtg1_{body}.sig-{sub}"


class Gateway:
    """A stand-in for live.<zone>/v1/mcp: enroll, poll, and MCP calls with a bearer."""

    def __init__(self):
        self.requests = []
        self.decision = "PENDING"
        self.calls = []
        self.revoked = set()
        self.omit = set()
        self.swap = {}
        gw = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):  # noqa: N802
                body = json.loads(
                    self.rfile.read(int(self.headers["content-length"])) or b"{}"
                )
                if self.path == "/v1/mcp/enroll":
                    gw.requests.append(body)
                    return self._send(
                        201,
                        {
                            "request_id": "r1",
                            "device_code": "d" * 43,
                            "approve_url": "https://live.example/v1/mcp/enroll/r1",
                            "user_code": "BCDF-GHJK",
                            "expires_in": 900,
                        },
                    )
                if self.path == "/v1/mcp/enroll/poll":
                    if gw.decision == "APPROVED":
                        gw.decision = "CONSUMED"
                        agents = gw.requests[-1]["agents"]
                        return self._send(
                            200,
                            {
                                "status": "APPROVED",
                                "grants": {
                                    a["principal"]: {
                                        "grant": grant_for(gw.swap.get(a["principal"], a["principal"]))
                                    }
                                    for a in agents
                                    if a["principal"] not in gw.omit
                                },
                            },
                        )
                    if gw.decision == "PENDING":
                        return self._send(202, {"status": "PENDING"})
                    return self._send(410, {"status": gw.decision})
                if self.path == "/v1/mcp/grants/introspect":
                    auth = self.headers.get("authorization", "")
                    grant = auth.removeprefix("Bearer ")
                    if not grant.startswith("mtg1_"):
                        return self._send(401, {"active": False})
                    raw = grant[5:].split(".")[0]
                    claims = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
                    sub = claims["sub"]
                    if sub in gw.revoked:
                        return self._send(401, {"active": False})
                    return self._send(200, {"active": True, "principal": f"grant:{sub}"})
                if self.path == "/v1/mcp":
                    auth = self.headers.get("authorization", "")
                    gw.calls.append((auth, body))
                    if not auth.startswith("Bearer mtg1_"):
                        return self._send(
                            401,
                            {
                                "jsonrpc": "2.0",
                                "id": body.get("id"),
                                "error": {"code": -32001, "message": "unauthorized"},
                            },
                        )
                    if body["method"] == "tools/list":
                        return self._send(
                            200,
                            {
                                "jsonrpc": "2.0",
                                "id": body["id"],
                                "result": {
                                    "tools": [
                                        {
                                            "name": "github.repo.read",
                                            "description": "d",
                                            "inputSchema": {"type": "object"},
                                        }
                                    ]
                                },
                            },
                        )
                    return self._send(
                        200,
                        {
                            "jsonrpc": "2.0",
                            "id": body["id"],
                            "result": {
                                "content": [{"type": "text", "text": "VERIFIED"}],
                                "isError": False,
                            },
                        },
                    )
                return self._send(404, {})

        self.server = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()


def run_enroll(tmp_path, gw, *args):
    notify = tmp_path / "notify"
    notify.write_text(f'#!/bin/sh\necho "$2" >> {tmp_path / "sent"}\n')
    notify.chmod(0o755)
    env = {
        **os.environ,
        "ESTATE_TOOLS_ORIGIN": gw.origin,
        "IDP_CLOUD_BACKEND": "file",
        "IDP_CLOUD_FILE_ROOT": str(tmp_path / "cloud"),
        "ESTATE_HOME": str(tmp_path / "estate"),
        "ESTATE_TOOL_ENROLL_NOTIFY": str(notify),
        "ESTATE_TOOL_ENROLL_BUDGET_S": "0.3",
        "ESTATE_TOOL_ENROLL_EVERY_S": "0.1",
    }
    return subprocess.run(
        [sys.executable, str(ENROLL), *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )


def test_ac_e1_e2_one_request_one_link_resume_then_vault(tmp_path):
    gw = Gateway()
    try:
        first = run_enroll(tmp_path, gw)
        assert first.returncode == 3, first.stdout + first.stderr
        assert len(gw.requests) == 1
        principals = [a["principal"] for a in gw.requests[0]["agents"]]
        assert "fleet-pi" in principals and "fleet-local" in principals
        manifest = json.loads((ROOT / "platform/estate/memory/runtimes.json").read_text())
        expected = {r["gateway_principal"] for r in manifest["runtimes"].values()} | {"fleet-local"}
        assert set(principals) == expected and len(principals) == len(expected)
        assert not any(
            token in p.split("-")
            for p in principals for token in ("claude", "codex", "cursor", "gemini")
        ), "vendor-named runtimes must use distinct estate identities"
        assert (tmp_path / "sent").read_text().count(
            "https://live.example/v1/mcp/enroll/r1"
        ) == 1
        again = run_enroll(tmp_path, gw)
        assert again.returncode == 3
        assert len(gw.requests) == 1, "a pending request is resumed, never asked twice"
        assert (tmp_path / "sent").read_text().count("\n") == 1, (
            "the founder gets one link, not one per run"
        )
        gw.decision = "APPROVED"
        done = run_enroll(tmp_path, gw)
        assert done.returncode == 0, done.stdout + done.stderr
        stored = json.loads(
            (tmp_path / "cloud" / "secrets" / "ESTATE_TOOL_GRANTS").read_text()
        )
        assert set(stored) == set(principals)
        assert "mtg1_" not in done.stdout + done.stderr, "no grant is ever printed"
        check = run_enroll(tmp_path, gw, "--check")
        assert check.returncode == 0 and "MISSING" not in check.stdout
        gw.revoked.add("fleet-pi")
        check = run_enroll(tmp_path, gw, "--check")
        assert check.returncode == 1 and "MISSING fleet-pi" in check.stdout
        assert "mtg1_" not in check.stdout + check.stderr
    finally:
        gw.close()


def test_ac_e3_denied_is_refused_and_the_next_run_asks_again(tmp_path):
    gw = Gateway()
    try:
        assert run_enroll(tmp_path, gw).returncode == 3
        gw.decision = "DENIED"
        assert run_enroll(tmp_path, gw).returncode == 1
        gw.decision = "PENDING"
        assert run_enroll(tmp_path, gw).returncode == 3
        assert len(gw.requests) == 2
    finally:
        gw.close()


def load_bridge():
    loader = importlib.machinery.SourceFileLoader(
        "estate_memory_mcp_t", str(ROOT / "bin" / "estate-memory-mcp")
    )
    spec = importlib.util.spec_from_loader("estate_memory_mcp_t", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_ac_e4_the_bridge_serves_gateway_tools_with_the_runtime_grant(
    tmp_path, monkeypatch
):
    gw = Gateway()
    try:
        mod = load_bridge()
        monkeypatch.setattr(mod, "TOOLS_URL", f"{gw.origin}/v1/mcp")
        monkeypatch.setenv("ESTATE_RUNTIME", "pi")
        monkeypatch.setenv("ESTATE_TOOL_GRANT", grant_for("fleet-pi"))
        b = mod.Bridge()
        monkeypatch.setattr(
            b,
            "forward",
            lambda mid, msg: {"jsonrpc": "2.0", "id": mid, "result": {"tools": []}},
        )
        names = [
            t["name"]
            for t in b.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})[
                "result"
            ]["tools"]
        ]
        assert "github.repo.read" in names
        r = b.handle(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "github.repo.read",
                    "arguments": {"repo": "chidionyema/idp"},
                },
            }
        )
        assert r["result"]["content"][0]["text"] == "VERIFIED"
        assert gw.calls[-1][0] == f"Bearer {grant_for('fleet-pi')}"
        assert gw.calls[-1][1]["params"]["name"] == "github.repo.read"

        monkeypatch.delenv("ESTATE_TOOL_GRANT")
        monkeypatch.setattr(mod, "tool_grant", lambda: "")
        bare = mod.Bridge()
        monkeypatch.setattr(
            bare,
            "forward",
            lambda mid, msg: {"jsonrpc": "2.0", "id": mid, "result": {"tools": []}},
        )
        names = [
            t["name"]
            for t in bare.handle({"jsonrpc": "2.0", "id": 3, "method": "tools/list"})[
                "result"
            ]["tools"]
        ]
        assert "github.repo.read" not in names
        refused = bare.handle(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "github.repo.read", "arguments": {}},
            }
        )
        assert "estate-tool-enroll" in json.dumps(refused)
    finally:
        gw.close()


def test_runtime_grant_never_falls_back_to_another_identity(monkeypatch):
    from types import SimpleNamespace

    bridge = load_bridge()
    monkeypatch.delenv("ESTATE_TOOL_GRANT", raising=False)
    held = {"fleet-local": grant_for("fleet-local"), "fleet-console-05": grant_for("fleet-console-05")}
    monkeypatch.setattr(bridge.subprocess, "run", lambda *a, **k: SimpleNamespace(returncode=0, stdout=json.dumps(held)))
    for runtime, expected in [("gemini", held["fleet-console-05"]), ("codex", ""), ("unknown", ""), ("local", held["fleet-local"])]:
        monkeypatch.setenv("ESTATE_RUNTIME", runtime)
        assert bridge.tool_grant() == expected


def test_partial_or_wrong_principal_approval_never_reports_success(tmp_path):
    gw = Gateway()
    try:
        assert run_enroll(tmp_path, gw).returncode == 3
        gw.omit.add("fleet-pi")
        gw.decision = "APPROVED"
        partial = run_enroll(tmp_path, gw)
        assert partial.returncode == 1 and "does not cover" in partial.stdout
        vault = tmp_path / "cloud" / "secrets" / "ESTATE_TOOL_GRANTS"
        assert not vault.exists()
        gw.omit.clear()
        gw.decision = "PENDING"
        assert run_enroll(tmp_path, gw).returncode == 3
        gw.swap["fleet-pi"] = "fleet-local"
        gw.decision = "APPROVED"
        wrong = run_enroll(tmp_path, gw)
        assert wrong.returncode == 1 and "invalid or inactive" in wrong.stdout
        assert not vault.exists()
    finally:
        gw.close()


def test_already_running_bridge_recovers_after_enrollment(monkeypatch):
    gw = Gateway()
    try:
        mod = load_bridge()
        monkeypatch.setattr(mod, "TOOLS_URL", f"{gw.origin}/v1/mcp")
        held = {"grant": ""}
        monkeypatch.setattr(mod, "tool_grant", lambda: held["grant"])
        b = mod.Bridge()
        assert b.gateway_tools() == []
        held["grant"] = grant_for("fleet-pi")
        response = b.handle({
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": {"name": "github.repo.read", "arguments": {"repo": "chidionyema/idp"}},
        })
        assert response["result"]["content"][0]["text"] == "VERIFIED"
        assert gw.calls[-1][0] == f"Bearer {held['grant']}"
    finally:
        gw.close()


def test_explicit_grant_cannot_override_named_runtime_identity(monkeypatch):
    bridge = load_bridge()
    monkeypatch.setenv("ESTATE_RUNTIME", "pi")
    monkeypatch.setenv("ESTATE_TOOL_GRANT", grant_for("fleet-local"))
    assert bridge.tool_grant() == ""
    monkeypatch.setenv("ESTATE_TOOL_GRANT", grant_for("fleet-pi"))
    assert bridge.tool_grant() == grant_for("fleet-pi")
    monkeypatch.setenv("ESTATE_RUNTIME", "unknown")
    assert bridge.tool_grant() == ""
    monkeypatch.setenv("ESTATE_RUNTIME", "pi")
    monkeypatch.setenv("ESTATE_TOOL_GRANT", "mtg1_invalid.invalid")
    assert bridge.tool_grant() == ""
