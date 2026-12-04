#!/usr/bin/env python3
"""infra/recovery/doors.py -- closed-loop self-diagnosis and self-healing for estate doors.

    doors.py                         probe every declared door from critical-lanes.json
    doors.py --json                  emit machine-readable diagnosis + sha256
    doors.py --heal                  dispatch circuit-broken recovery workflows + verify
    doors.py --repair --target <ip>  repoint dead/missing DNS records at a live substrate

Single source of truth: reads active doors and zone from platform/ladder/critical-lanes.json
(or ESTATE_ZONE). Never hardcodes a retired zone or stale door list.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

CF_API = "https://api.cloudflare.com/client/v4"
DEFAULT_REPO = "chidionyema/idp"
DEFAULT_BREAKER_WINDOW_S = 1800
DEFAULT_BREAKER_MAX_ATTEMPTS = 2

WORKFLOW_BY_DOOR: dict[str, str] = {
    "lifeboat-llm": "otto-lifeboat.yml",
    "lifeboat": "otto-lifeboat.yml",
    "llm": "router-edge-release.yml",
    "live": "estate-live-state-release.yml",
    "submit": "estate-live-state-release.yml",
    "mcp": "estate-live-state-release.yml",
    "beast": "estate-live-state-release.yml",
}


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def load_declared_doors(
    lanes_path: Path | None = None,
    zone_override: str = "",
) -> tuple[str, list[dict[str, str]]]:
    """Read zone and declared Cloudflare edge doors from platform/ladder/critical-lanes.json."""
    path = lanes_path or (_repo_root() / "platform" / "ladder" / "critical-lanes.json")
    if not path.is_file():
        raise FileNotFoundError(f"critical-lanes config not found: {path}")
    cfg = json.loads(path.read_text(encoding="utf-8"))
    zone = (
        zone_override.strip()
        or os.environ.get(str(cfg.get("zone_env") or "ESTATE_ZONE"), "").strip()
        or str(cfg.get("zone_default") or "").strip()
    )
    if not zone:
        raise ValueError(
            "unable to determine estate zone from env or critical-lanes.json"
        )

    seen: set[str] = set()
    doors: list[dict[str, str]] = []
    for svc in cfg.get("services") or []:
        svc_name = str(svc.get("service") or "")
        for leg in svc.get("legs") or []:
            if leg.get("provider") != "cloudflare":
                continue
            raw_url = str(leg.get("url") or "").replace("{zone}", zone)
            parsed = urlsplit(raw_url)
            host = (parsed.hostname or "").lower()
            if not host or host in seen:
                continue
            seen.add(host)
            door_prefix = host.split(".", 1)[0]
            doors.append(
                {
                    "door": door_prefix,
                    "host": host,
                    "url": raw_url,
                    "service": svc_name,
                    "state": str(leg.get("state") or "active"),
                    "workflow": WORKFLOW_BY_DOOR.get(door_prefix, ""),
                }
            )
        for pending_raw in svc.get("pending_edge_provisioning") or []:
            raw_url = str(pending_raw).replace("{zone}", zone)
            parsed = urlsplit(raw_url)
            host = (parsed.hostname or "").lower()
            if not host or host in seen:
                continue
            seen.add(host)
            door_prefix = host.split(".", 1)[0]
            doors.append(
                {
                    "door": door_prefix,
                    "host": host,
                    "url": raw_url,
                    "service": svc_name,
                    "state": "pending_edge_provisioning",
                    "workflow": WORKFLOW_BY_DOOR.get(door_prefix, ""),
                }
            )
    return zone, doors


def classify_fault(ips: list[str], ok: bool, detail: str) -> str:
    """Deterministic fault-tree classification for a door probe."""
    if ok:
        return "OK"
    if not ips or detail == "NO RECORD":
        return "CF_DNS_MISSING"
    upper = detail.upper()
    if "525" in upper:
        return "CF_525_UNBOUND_OR_DEAD_ORIGIN"
    if "HTTP 5" in upper:
        return "CF_HTTP_5XX"
    if "SSL" in upper or "CERT" in upper:
        return "CF_TLS_ERROR"
    if "TIMEOUT" in upper or "TIMED OUT" in upper:
        return "CF_TIMEOUT"
    return "CF_UNKNOWN_TRANSPORT_ERROR"


def resolve(host: str) -> list[str]:
    try:
        return sorted(
            {a[4][0] for a in socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)}
        )
    except OSError:
        return []


def answers(url: str, timeout: float = 8.0) -> tuple[bool, str]:
    req = urllib.request.Request(url, method="GET")  # noqa: S310
    ctx = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:  # noqa: S310
            return r.status < 500, f"HTTP {r.status}"
    except urllib.error.HTTPError as e:
        return e.code < 500, f"HTTP {e.code}"
    except Exception as e:  # noqa: BLE001 - every other failure is a verdict
        return False, type(e).__name__


def probe(
    doors: list[dict[str, str]],
    *,
    resolver: Callable[[str], list[str]] = resolve,
    prober: Callable[[str], tuple[bool, str]] = answers,
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for d in doors:
        host = d["host"]
        url = d["url"]
        ips = resolver(host)
        ok, why = prober(url) if ips else (False, "NO RECORD")
        fault_class = classify_fault(ips, ok, why)
        out.append(
            {
                "door": d["door"],
                "host": host,
                "url": url,
                "service": d["service"],
                "state": d["state"],
                "workflow": d.get("workflow", ""),
                "ips": ips,
                "ok": ok,
                "why": why,
                "fault_class": fault_class,
            }
        )
    return out


class SelfHealBreaker:
    """Sliding-window circuit breaker preventing infinite self-heal loops."""

    def __init__(
        self,
        state_path: Path,
        *,
        window_s: int = DEFAULT_BREAKER_WINDOW_S,
        max_attempts: int = DEFAULT_BREAKER_MAX_ATTEMPTS,
    ) -> None:
        self.state_path = state_path
        self.window_s = window_s
        self.max_attempts = max_attempts

    def _load(self) -> dict[str, list[float]]:
        if not self.state_path.is_file():
            return {}
        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return {
                    str(k): [float(t) for t in v if isinstance(t, (int, float))]
                    for k, v in raw.items()
                    if isinstance(v, list)
                }
        except (OSError, ValueError):
            pass
        return {}

    def _save(self, data: dict[str, list[float]]) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(
            json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )

    def allow_and_record(self, key: str, now: float | None = None) -> tuple[bool, int]:
        ts = time.time() if now is None else now
        data = self._load()
        recent = [t for t in data.get(key, []) if ts - t < self.window_s]
        if len(recent) >= self.max_attempts:
            data[key] = recent
            self._save(data)
            return False, len(recent)
        recent.append(ts)
        data[key] = recent
        self._save(data)
        return True, len(recent)


def _dispatch_workflow_gh(workflow: str, repo: str = DEFAULT_REPO) -> tuple[bool, str]:
    proc = subprocess.run(  # noqa: S603
        ["gh", "workflow", "run", workflow, "-R", repo],  # noqa: S607
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if proc.returncode == 0:
        return True, (proc.stdout.strip() or "dispatched")
    return False, (
        proc.stderr.strip() or proc.stdout.strip() or f"rc={proc.returncode}"
    )


def heal_down_doors(
    rows: list[dict[str, Any]],
    breaker: SelfHealBreaker,
    *,
    dispatcher: Callable[[str], tuple[bool, str]] = _dispatch_workflow_gh,
    verify_prober: Callable[[str], tuple[bool, str]] = answers,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """Bounded, circuit-broken closed-loop self-healing with mandatory post-heal verification."""
    actions: list[dict[str, Any]] = []
    dispatched_workflows: dict[str, tuple[bool, str]] = {}
    for row in rows:
        if row["ok"]:
            continue
        wf = str(row.get("workflow") or "")
        if not wf:
            actions.append(
                {
                    "host": row["host"],
                    "fault_class": row["fault_class"],
                    "status": "NO_WORKFLOW_MAPPED",
                }
            )
            continue
        if wf not in dispatched_workflows:
            allowed, attempts = breaker.allow_and_record(wf, now=now)
            if not allowed:
                actions.append(
                    {
                        "host": row["host"],
                        "workflow": wf,
                        "fault_class": row["fault_class"],
                        "attempts_in_window": attempts,
                        "status": "CIRCUIT_OPEN",
                    }
                )
                continue
            dispatched_workflows[wf] = dispatcher(wf)
        ok_dispatch, detail = dispatched_workflows[wf]
        if not ok_dispatch:
            actions.append(
                {
                    "host": row["host"],
                    "workflow": wf,
                    "fault_class": row["fault_class"],
                    "status": "DISPATCH_FAILED",
                    "detail": detail,
                }
            )
            continue
        post_ok, post_why = verify_prober(row["url"])
        actions.append(
            {
                "host": row["host"],
                "workflow": wf,
                "fault_class": row["fault_class"],
                "status": "HEALED" if post_ok else "DISPATCHED_VERIFY_PENDING",
                "dispatch_detail": detail,
                "post_probe_ok": post_ok,
                "post_probe_why": post_why,
            }
        )
    return actions


def cf(env_token: str, method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(  # noqa: S310 - CF_API is a fixed https host
        f"{CF_API}{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {env_token}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as r:  # noqa: S310 - fixed https host
        return json.loads(r.read().decode())


def repair(zone: str, rows: list[dict[str, Any]], target: str) -> int:
    token = os.environ.get("CLOUDFLARE_ROOT_TOKEN", "")
    if not token:
        print("BLIND: no CLOUDFLARE_ROOT_TOKEN; cannot repair DNS", file=sys.stderr)
        return 2
    zones = cf(token, "GET", f"/zones?name={zone}")
    if not zones.get("result"):
        print(
            f"REFUSED: {zone} is not a zone this token can see (wrong account or missing Zone:Read)",
            file=sys.stderr,
        )
        return 3
    zid = zones["result"][0]["id"]
    changed = 0
    for row in rows:
        if row["ok"]:
            continue
        name = row["host"]
        recs = cf(token, "GET", f"/zones/{zid}/dns_records?name={name}")["result"]
        body = {"type": "A", "name": name, "content": target, "proxied": True, "ttl": 1}
        if recs:
            cf(token, "PUT", f"/zones/{zid}/dns_records/{recs[0]['id']}", body)
            print(f"  repointed {name} -> {target}")
        else:
            cf(token, "POST", f"/zones/{zid}/dns_records", body)
            print(f"  created   {name} -> {target}")
        changed += 1
    return 0 if changed or all(r["ok"] for r in rows) else 1


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--lanes-file", type=Path, default=None)
    ap.add_argument("--zone", default="")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--heal", action="store_true")
    ap.add_argument("--repair", action="store_true")
    ap.add_argument("--target", default="")
    ap.add_argument(
        "--breaker-file",
        type=Path,
        default=Path.home() / ".estate" / "state" / "self-heal-breaker.json",
    )
    a = ap.parse_args(argv)
    zone, doors = load_declared_doors(a.lanes_file, zone_override=a.zone)
    rows = probe(doors)
    down = [r for r in rows if not r["ok"]]

    heal_actions: list[dict[str, Any]] = []
    if a.heal and down:
        breaker = SelfHealBreaker(a.breaker_file)
        heal_actions = heal_down_doors(down, breaker)

    payload = {
        "zone": zone,
        "total": len(rows),
        "up": len(rows) - len(down),
        "down": len(down),
        "doors": rows,
        "heal_actions": heal_actions,
    }
    raw = json.dumps(payload, indent=2, sort_keys=True)
    payload["sha256"] = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    if a.json:
        print(json.dumps(payload, indent=2, sort_keys=True))
    else:
        print(f"doors of {zone}")
        for r in rows:
            print(
                f"  {'OK  ' if r['ok'] else 'DOWN'}  {r['host']:32} "
                f"{r['fault_class']:30} {r['why']}"
            )
        print(
            f"  {payload['up']} of {payload['total']} door(s) answering "
            f"(sha256={payload['sha256']})"
        )
        for act in heal_actions:
            print(
                f"  HEAL  {act['host']:32} {act['status']} "
                f"workflow={act.get('workflow', '-')}"
            )

    if a.repair:
        if not a.target:
            print(
                "REFUSED: --repair needs --target <ip-or-host> to point the doors at",
                file=sys.stderr,
            )
            return 2
        return repair(zone, down, a.target)
    return 0 if not down else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
