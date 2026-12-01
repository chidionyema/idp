#!/usr/bin/env python3
"""invariant-watch: the estate's central, real-time invariant telemetry (idp#8925, Law 0).

Founder, 2026-11-30: "if one invariant is breached, assume all are breached"; "real time view";
"nothing missing"; "meta level info"; "log attempted breach".

One process, one append-only hash-chained ledger, one snapshot. The AEI page (/invariants) only
reads them. Conventions are NASA's: every parameter has tiered limits (GO, ADVISORY, CAUTION,
WARNING); a parameter that cannot be read, or whose reading is older than its bound, is STALE and
never GO (a display must show stale data as stale); the panel shows its own coverage and its own
health, because a monitor that hides what it does not watch is the next breach.

    invariant-watch run        poll forever (tick 5 s; network checks every 60 s)
    invariant-watch once       one tick, print the verdict line, exit 1 on any WARNING/STALE
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

RANK = {"GO": 0, "ADVISORY": 1, "CAUTION": 2, "STALE": 3, "WARNING": 4}
TICK_S = 5
NET_S = 60
SNAPSHOT_MAX_AGE_S = 15
GUARDS = (
    "hooks/mitp-gate",
    "hooks/pre-commit",
    "hooks/pre-push",
    "hooks/commit-msg",
    "hooks/shell-guard.sh",
    "hooks/api-port-guard",
    "hooks/brief-ready",
    "hooks/_delegate",
    "hooks/idp-read-shunt",
    "bin/mitp-gate-runner",
    "bin/beast-dispatch",
    "bin/estate-execute",
    "bin/estate-protocol",
    "bin/estate-session",
    "bin/estate-gate-doctor",
    "bin/invariant_watch.py",
    "bin/aei_invariants.py",
    "memory/bin/estate-memory-enforce",
)
HOME_GUARDS = (".codex/hooks/foreground_guard.py", ".codex/hooks/stop_continue.py")


def sha256_file(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


class Paths:
    def __init__(self, home: str | None = None, estate: str | None = None):
        self.home = Path(home or os.path.expanduser("~"))
        self.estate = Path(estate or self.home / ".estate")
        self.state = self.estate / "state" / "invariants"
        self.ledger = self.state / "ledger.jsonl"
        self.snapshot = self.state / "snapshot.json"
        self.pins = self.state / "pins.json"
        self.cursor = self.state / "cursor.json"
        self.gate_log = self.estate / "state" / "mitp-gate.jsonl"
        self.gate_hook = self.estate / "hooks" / "mitp-gate"
        self.settings = self.home / ".claude" / "settings.json"
        self.founder_key = self.home / ".idp" / "founder.key"
        self.registry = (
            self.home / "Documents/code/idp/catalog/estate-capability-registry.json"
        )


# ---- the append-only, hash-chained ledger (anomaly log) --------------------------------------


def _chain_hash(prev: str, body: dict) -> str:
    return hashlib.sha256(
        (prev + json.dumps(body, sort_keys=True)).encode()
    ).hexdigest()


def ledger_events(p: Paths, after: int = 0, limit: int = 200) -> list[dict]:
    out: list[dict] = []
    try:
        with p.ledger.open(encoding="utf-8") as fh:
            for line in fh:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if ev.get("seq", 0) > after:
                    out.append(ev)
    except OSError:
        return []
    return out[-limit:]


def ledger_head(p: Paths) -> tuple[int, str]:
    last = ledger_events(p, 0, 1)
    return (last[-1]["seq"], last[-1]["hash"]) if last else (0, "0" * 64)


def ledger_append(p: Paths, kind: str, param: str, detail: dict, now: float) -> dict:
    p.state.mkdir(parents=True, exist_ok=True)
    seq, prev = ledger_head(p)
    body = {
        "seq": seq + 1,
        "ts": int(now),
        "kind": kind,
        "param": param,
        "detail": detail,
    }
    ev = {**body, "prev": prev, "hash": _chain_hash(prev, body)}
    with p.ledger.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(ev, sort_keys=True) + "\n")
    return ev


def ledger_verify(p: Paths, last_n: int = 500) -> tuple[bool, str]:
    """Re-derive every hash of the newest events. A tampered or truncated line is a failure."""
    events = ledger_events(p, 0, last_n)
    for i, ev in enumerate(events):
        body = {k: ev[k] for k in ("seq", "ts", "kind", "param", "detail") if k in ev}
        if _chain_hash(ev.get("prev", ""), body) != ev.get("hash"):
            return False, f"hash mismatch at seq {ev.get('seq')}"
        if i and ev.get("prev") != events[i - 1].get("hash"):
            return False, f"chain broken before seq {ev.get('seq')}"
    return True, f"{len(events)} events verified"


# ---- parameters ------------------------------------------------------------------------------


def _param(pid, console, title, status, value, detail, law, source, max_age=30):
    return {
        "id": pid,
        "console": console,
        "title": title,
        "status": status,
        "value": value,
        "detail": detail,
        "law": law,
        "source": source,
        "max_age_s": max_age,
    }


def _tail_gate(p: Paths, nbytes: int = 1_000_000) -> list[dict] | None:
    try:
        with p.gate_log.open("rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - nbytes))
            raw = fh.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return None
    rows = []
    for line in raw:
        try:
            rows.append(json.loads(line))
        except ValueError:
            continue
    return rows


def check_gate(p: Paths, now: float) -> list[dict]:
    src = "~/.estate/state/mitp-gate.jsonl"
    rows = _tail_gate(p)
    out = []
    if rows is None:
        for pid, title in (
            ("gate.bypass_5m", "Calls admitted with no lease (5 min)"),
            ("gate.alive", "Gate decision age"),
        ):
            out.append(
                _param(
                    pid,
                    "ADMISSION",
                    title,
                    "STALE",
                    "unreadable",
                    "gate log cannot be read",
                    "R1",
                    src,
                )
            )
    else:
        window = [r for r in rows if float(r.get("ts", 0)) >= now - 300]
        bypass = sum(1 for r in window if r.get("action") == "ALLOW_GOVERNED_FLEET")
        refused = sum(1 for r in window if str(r.get("error", "")).startswith("ERR_"))
        out.append(
            _param(
                "gate.bypass_5m",
                "ADMISSION",
                "Calls admitted with no lease (5 min)",
                "WARNING" if bypass else "GO",
                bypass,
                "every ALLOW_GOVERNED_FLEET is a call the thinking packs never saw",
                "R1 gate fails open",
                src,
            )
        )
        out.append(
            _param(
                "gate.refused_5m",
                "ADMISSION",
                "Calls refused by the gate (5 min)",
                "ADVISORY" if refused else "GO",
                refused,
                "attempts the gate stopped (each one is also in the anomaly log)",
                "R1",
                src,
            )
        )
        last = max((float(r.get("ts", 0)) for r in rows), default=0.0)
        age = now - last if last else None
        st = "STALE" if age is None or age > 900 else ("CAUTION" if age > 300 else "GO")
        out.append(
            _param(
                "gate.alive",
                "ADMISSION",
                "Gate decision age",
                st,
                "none" if age is None else f"{int(age)}s",
                "time since the gate last judged a call",
                "R1",
                src,
                max_age=900,
            )
        )
    try:
        text = p.gate_hook.read_text(encoding="utf-8", errors="replace")
        hits = [
            i + 1
            for i, ln in enumerate(text.splitlines())
            if "ALLOW_GOVERNED_FLEET" in ln
        ]
        out.append(
            _param(
                "gate.release_branch",
                "ADMISSION",
                "Allow-without-lease branch in the live hook",
                "WARNING" if hits else "GO",
                f"lines {hits}" if hits else "absent",
                "hooks/mitp-gate returns ALLOW_GOVERNED_FLEET for a session with no lease"
                if hits
                else "none",
                "R1, R2",
                "~/.estate/hooks/mitp-gate",
            )
        )
    except OSError:
        out.append(
            _param(
                "gate.release_branch",
                "ADMISSION",
                "Allow-without-lease branch in the live hook",
                "STALE",
                "unreadable",
                "hook missing",
                "R1",
                "~/.estate/hooks/mitp-gate",
            )
        )
    return out


def check_stop_hook(p: Paths, now: float) -> dict:
    try:
        cfg = json.loads(p.settings.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _param(
            "hooks.stop_failopen",
            "ADMISSION",
            "Stop hook cannot fail",
            "STALE",
            "unreadable",
            "settings.json unreadable",
            "R1",
            str(p.settings),
        )
    bad = []
    for ev, groups in (cfg.get("hooks") or {}).items():
        for g in groups:
            for h in g.get("hooks", []):
                if "|| true" in h.get("command", ""):
                    bad.append(f"{ev}: {h['command'][:70]}")
    return _param(
        "hooks.stop_failopen",
        "ADMISSION",
        "Hooks that cannot fail (|| true)",
        "WARNING" if bad else "GO",
        len(bad),
        "; ".join(bad) or "none",
        "R1",
        "~/.claude/settings.json",
    )


def check_founder_key(p: Paths, now: float) -> dict:
    """stat only: the key's bytes are never read."""
    try:
        st = p.founder_key.stat()
    except OSError:
        return _param(
            "founder.key_readable",
            "SEAL",
            "Founder key readable by agents",
            "GO",
            "absent",
            "no key file",
            "9 R7",
            "~/.idp/founder.key",
        )
    mine = st.st_uid == os.getuid() and (st.st_mode & 0o400)
    return _param(
        "founder.key_readable",
        "SEAL",
        "Founder key readable by agents",
        "WARNING" if mine else "GO",
        oct(st.st_mode & 0o777),
        "every agent on this login can read it and mint a founder seal"
        if mine
        else "not readable by this login",
        "founder 2026-11-30: ability to forge is a security issue",
        "~/.idp/founder.key",
        max_age=3600,
    )


def check_disk(p: Paths, now: float) -> dict:
    free = shutil.disk_usage(p.estate).free / 1048576
    st = "WARNING" if free < 2048 else ("CAUTION" if free < 4096 else "GO")
    return _param(
        "host.disk_free_mb",
        "HOST",
        "Free disk",
        st,
        int(free),
        "floors: 2048 MiB gate, 1500 MB estate hook",
        "R5",
        "statvfs",
    )


def check_guards(p: Paths, now: float) -> tuple[dict, list[dict], list[dict]]:
    """Hash every guard. A change since the pin is a WARNING and an anomaly-log event."""
    try:
        pins = json.loads(p.pins.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pins = {}
    rows, events, changed, missing, unpinned = [], [], [], [], []
    paths = [p.estate / g for g in GUARDS] + [p.home / g for g in HOME_GUARDS]
    for path in paths:
        key = str(path)
        sha = sha256_file(path)
        pin = pins.get(key)
        if sha is None:
            state = "MISSING"
            missing.append(path.name)
        elif pin is None:
            state = "PINNED-NOW"
            pins[key] = {"sha": sha, "at": int(now)}
            unpinned.append(path.name)
        elif pin["sha"] != sha:
            state = "CHANGED"
            changed.append(path.name)
            events.append({"file": key, "old": pin["sha"][:16], "new": sha[:16]})
            pins[key] = {"sha": sha, "at": int(now), "previous": pin["sha"]}
        else:
            state = "PINNED"
        rows.append(
            {
                "file": key.replace(str(p.home), "~"),
                "sha": (sha or "")[:16],
                "state": state,
                "pinned_at": pins.get(key, {}).get("at"),
                "checked_at": now,
            }
        )
    p.state.mkdir(parents=True, exist_ok=True)
    tmp = p.pins.with_suffix(".tmp")
    tmp.write_text(json.dumps(pins, indent=1, sort_keys=True), encoding="utf-8")
    tmp.replace(p.pins)
    if changed:
        st = "WARNING"
    elif missing:
        st = "CAUTION"
    else:
        st = "CAUTION"  # no signed manifest exists yet: pinned means unchanged, not verified good
    detail = (
        f"changed: {', '.join(changed)}"
        if changed
        else f"{len(rows) - len(missing)} guards pinned, none changed; missing: {', '.join(missing) or 'none'}. "
        "Pins are unchanged-since-first-seen, not a signed manifest."
    )
    param = _param(
        "guards.integrity",
        "INTEGRITY",
        "Guard files changed since first seen",
        st,
        len(changed),
        detail,
        "R2, R7",
        "sha256 of live files",
    )
    return param, rows, events


def check_aei_feed(p: Paths, now: float) -> list[dict]:
    """Absorb the invariants the AEI dashboard already derives (one central view, no second list).

    Their states come from the gate log's refusal counts, not from a probe of the invariant; the
    detail says so, and UNKNOWN is STALE here, never GO.
    """
    url = os.environ.get("AEI_INVARIANTS_URL", "http://127.0.0.1:8799/invariants")
    try:
        with urllib.request.urlopen(url, timeout=5) as r:  # noqa: S310
            rows = json.loads(r.read().decode("utf-8"))["invariants"]
    except (OSError, ValueError, KeyError):
        return [
            _param(
                "aei.feed",
                "LEGACY-AEI",
                "AEI invariant feed",
                "STALE",
                "no answer",
                f"{url} unreadable",
                "",
                url,
            )
        ]
    status = {"HOLDING": "GO", "STRAINED": "CAUTION", "UNKNOWN": "STALE"}
    return [
        _param(
            "aei." + str(x.get("id")).replace(" ", "-").lower(),
            "LEGACY-AEI",
            str(x.get("id")),
            status.get(x.get("state"), "WARNING"),
            f"{x.get('attempts_blocked', 0)} blocked",
            f"{x.get('rule', '')} [state is derived from gate refusal counts, not probed; {x.get('state')}]",
            str(x.get("source", "")),
            url,
            max_age=60,
        )
        for x in rows
    ]


def check_net(p: Paths, now: float) -> list[dict]:
    out = []

    def get(url: str) -> int | None:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "invariant-watch"})  # noqa: S310
            with urllib.request.urlopen(req, timeout=8) as r:  # noqa: S310
                return r.status
        except urllib.error.HTTPError as e:
            return e.code
        except (OSError, ValueError):
            return None

    code = get("https://lifeboat-llm.meridianlabs.cloud/seal")
    out.append(
        _param(
            "seal.endpoint",
            "SEAL",
            "/seal answers 410 (retired signer)",
            "STALE" if code is None else ("GO" if code == 410 else "WARNING"),
            code if code is not None else "no answer",
            "GET /seal on the lifeboat worker; 410 means the agent-reachable signer is gone (idp#8025)",
            "founder 2026-11-30",
            "lifeboat-llm.meridianlabs.cloud",
            max_age=180,
        )
    )
    code = get("https://llm.meridianlabs.cloud/health")
    out.append(
        _param(
            "router.health",
            "HOMES",
            "Cloud router /health",
            "STALE" if code is None else ("GO" if code == 200 else "WARNING"),
            code if code is not None else "no answer",
            "the estate's default model route",
            "7a",
            "llm.meridianlabs.cloud",
            max_age=180,
        )
    )
    try:
        run = subprocess.run(  # noqa: S603
            [
                shutil.which("gh") or "/opt/homebrew/bin/gh",
                "api",
                "-X",
                "GET",
                "search/issues",
                "-f",
                'q=repo:chidionyema/idp is:issue is:open "a lane is down" in:title',
                "--jq",
                ".total_count",
            ],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        n = int(run.stdout.strip()) if run.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        n = None
    out.append(
        _param(
            "main.freeze",
            "HOMES",
            "Open DoF incidents (main frozen to repairs)",
            "STALE" if n is None else ("WARNING" if n else "GO"),
            "unknown" if n is None else n,
            "while one is open only a Genesis-Resolves commit or safe-work lands (dec-6991972f)",
            "DoF",
            "github search",
            max_age=180,
        )
    )
    return out


def check_meta(p: Paths, now: float, tick_ms: float, params: list[dict]) -> list[dict]:
    ok, why = ledger_verify(p)
    seq, head = ledger_head(p)
    try:
        total = len(
            json.loads(p.registry.read_text(encoding="utf-8")).get("records", [])
        )
    except (OSError, ValueError):
        total = 0
    watched = len(GUARDS) + len(HOME_GUARDS) + len(params)
    pct = f"{100 * watched / total:.1f}%" if total else "unknown"
    return [
        _param(
            "meta.ledger_chain",
            "META",
            "Anomaly log hash chain",
            "GO" if ok else "WARNING",
            "intact" if ok else "BROKEN",
            why,
            "11, 12",
            "ledger.jsonl",
        ),
        _param(
            "meta.ledger_events",
            "META",
            "Anomaly log events",
            "GO",
            seq,
            f"chain head {head[:16]}",
            "",
            "ledger.jsonl",
        ),
        _param(
            "meta.tick_ms",
            "META",
            "Watcher tick time",
            "GO" if tick_ms < 3000 else "CAUTION",
            int(tick_ms),
            "one full poll of every parameter",
            "",
            "self",
        ),
        _param(
            "meta.coverage",
            "META",
            "Estate capabilities under watch",
            "CAUTION",
            pct,
            f"{watched} guard files and parameters watched of {total} capabilities in the registry; the rest are UNMONITORED and listed as such",
            "nothing missing",
            "catalog/estate-capability-registry.json",
            max_age=3600,
        ),
        _param(
            "meta.founder_control",
            "META",
            "Founder-signed control path",
            "WARNING",
            "none",
            "no passkey-signed policy bundle exists, so no setting here can be changed by the founder alone and none is offered; changes go through a founder-sealed PR (idp#8025, #8925)",
            "Law 0",
            "idp#8925",
            max_age=3600,
        ),
    ]


CLOUD_URL = "https://live.meridianlabs.cloud/append"
PUSH_S = 30
SENSOR_INTERVAL_S = (
    120  # the cloud turns a sensor silent for twice this into BLIND by itself
)


def cloud_events(snap: dict) -> list[dict]:
    """The snapshot as live-state events: one per parameter, each stamped with the time it was read."""
    out = []
    for prm in snap["params"]:
        out.append(
            {
                "source": "invariant-watch@laptop",
                "kind": "invariant",
                "subject": prm["id"],
                "ts": int(float(prm.get("checked_at", snap["generated_at"])) * 1000),
                "status": "DIRECT",
                "value": {
                    "status": prm["status"],
                    "title": prm["title"],
                    "console": prm["console"],
                    "value": prm["value"],
                    "detail": prm["detail"],
                    "checked_at": prm.get("checked_at"),
                    "changed_at": prm.get("changed_at"),
                },
                "interval_s": SENSOR_INTERVAL_S,
            }
        )
    return out


def push_cloud(
    snap: dict, token: str | None = None, url: str = CLOUD_URL
) -> tuple[bool, str]:
    """POST the readings to the edge. No token is a named, visible state, never a silent skip."""
    token = (
        token
        if token is not None
        else os.environ.get("LIVE_STATE_INGEST_TOKEN", "").strip()
    )
    if not token:
        return False, "no LIVE_STATE_INGEST_TOKEN on this machine"
    req = urllib.request.Request(  # noqa: S310
        url,
        data=json.dumps(cloud_events(snap)).encode(),
        headers={
            "authorization": f"Bearer {token}",
            "content-type": "application/json",
            "user-agent": "invariant-watch",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as r:  # noqa: S310
            return r.status == 200, f"HTTP {r.status}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}"
    except (OSError, ValueError) as exc:
        return False, f"{type(exc).__name__}"


# ---- the poller ------------------------------------------------------------------------------


class Watch:
    def __init__(self, paths: Paths):
        self.p = paths
        self.last: dict[str, str] = {}
        self.started_at = time.time()
        self.cloud: tuple[bool, str, float] | None = None
        self.changed: dict[str, float] = self._load_changed()
        self.changed: dict[str, float] = self._load_changed()
        self.net: list[dict] = []
        self.net_at = 0.0
        self.cursor: int | None = None

    def _cloud_param(self, now: float) -> dict:
        if self.cloud is None:
            return _param(
                "cloud.push",
                "META",
                "Readings reach the cloud console",
                "ADVISORY",
                "not yet",
                "first push pending",
                "no device is a home",
                CLOUD_URL,
                max_age=PUSH_S * 3,
            )
        ok, why, at = self.cloud
        # ADVISORY, never WARNING: no device is a home (founder 2026-11-30). The cloud forwarder
        # (estate-invariants-cloud) reads the estate with the laptop off, so a laptop that cannot
        # push is a missing extra sensor, shown by name, and never makes the verdict NO-GO.
        st = "GO" if ok else "ADVISORY"
        detail = (
            f"last push {time.strftime('%Y-%m-%d %H:%M:%SZ', time.gmtime(at))}: {why}"
        )
        if not ok:
            detail += (
                "; until it works the phone and cloud console show this laptop as BLIND"
            )
        return _param(
            "cloud.push",
            "META",
            "Readings reach the cloud console",
            st,
            why,
            detail,
            "no device is a home",
            CLOUD_URL,
            max_age=PUSH_S * 3,
        )

    def _load_changed(self) -> dict[str, float]:
        try:
            return json.loads(
                (self.p.state / "changed.json").read_text(encoding="utf-8")
            )
        except (OSError, ValueError):
            return {}

    def _load_changed(self) -> dict[str, float]:
        try:
            return json.loads(
                (self.p.state / "changed.json").read_text(encoding="utf-8")
            )
        except (OSError, ValueError):
            return {}

    def _gate_events(self, now: float) -> None:
        try:
            size = self.p.gate_log.stat().st_size
        except OSError:
            return
        if self.cursor is None or size < self.cursor:
            self.cursor = size
            return
        with self.p.gate_log.open("rb") as fh:
            fh.seek(self.cursor)
            new = fh.read(size - self.cursor).decode("utf-8", "replace").splitlines()
        self.cursor = size
        bypass, attempts = 0, 0
        for line in new:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("action") == "ALLOW_GOVERNED_FLEET":
                bypass += 1
            elif str(r.get("error", "")).startswith("ERR_"):
                attempts += 1
                if attempts <= 25:
                    ledger_append(
                        self.p,
                        "ATTEMPT",
                        "gate",
                        {
                            "tool": r.get("tool"),
                            "target": str(r.get("target", ""))[:90],
                            "refused": str(r["error"])[:90],
                        },
                        now,
                    )
        if bypass:
            ledger_append(
                self.p, "BYPASS", "gate", {"admitted_without_lease": bypass}, now
            )
        if attempts > 25:
            ledger_append(
                self.p,
                "ATTEMPT",
                "gate",
                {"more_attempts_not_listed": attempts - 25},
                now,
            )

    def tick(self, now: float | None = None) -> dict:
        t0 = time.time()
        now = now if now is not None else t0
        params = check_gate(self.p, now)
        params.append(check_stop_hook(self.p, now))
        params.append(check_founder_key(self.p, now))
        params.append(check_disk(self.p, now))
        guard_param, guard_rows, guard_events = check_guards(self.p, now)
        params.append(guard_param)
        for ev in guard_events:
            ledger_append(self.p, "GUARD_CHANGED", "guards", ev, now)
        if now - self.net_at >= NET_S or not self.net:
            self.net = check_net(self.p, now)
            self.net_at = now
        params += self.net
        params += check_aei_feed(self.p, now)
        self._gate_events(now)
        params += check_meta(self.p, now, (time.time() - t0) * 1000, params)
        params.append(self._cloud_param(now))
        net_ids = {x["id"] for x in self.net}
        for prm in params:
            prev = self.last.get(prm["id"])
            if prev is not None and prev != prm["status"]:
                ledger_append(
                    self.p,
                    "TRANSITION",
                    prm["id"],
                    {"from": prev, "to": prm["status"], "value": prm["value"]},
                    now,
                )
                self.changed[prm["id"]] = now
            self.changed.setdefault(prm["id"], now)
            self.last[prm["id"]] = prm["status"]
            # The time of the reading itself: a network parameter is as old as its last request.
            prm["checked_at"] = self.net_at if prm["id"] in net_ids else now
            prm["changed_at"] = self.changed[prm["id"]]
        (self.p.state / "changed.json").write_text(
            json.dumps(self.changed), encoding="utf-8"
        )
        worst = max((RANK[x["status"]] for x in params), default=4)
        verdict = [k for k, v in RANK.items() if v == worst][0]
        seq, head = ledger_head(self.p)
        snap = {
            "generated_at": now,
            "started_at": self.started_at,
            "verdict": "GO" if worst <= RANK["ADVISORY"] else "NO-GO",
            "worst": verdict,
            "counts": {k: sum(1 for x in params if x["status"] == k) for k in RANK},
            "params": params,
            "guards": guard_rows,
            "ledger": {"seq": seq, "head": head},
        }
        self.p.state.mkdir(parents=True, exist_ok=True)
        tmp = self.p.snapshot.with_suffix(".tmp")
        tmp.write_text(json.dumps(snap), encoding="utf-8")
        tmp.replace(self.p.snapshot)
        return snap


def main(argv: list[str]) -> int:
    cmd = argv[1] if len(argv) > 1 else "once"
    w = Watch(Paths())
    if cmd == "run":
        ledger_append(
            w.p,
            "WATCHER_START",
            "meta",
            {"pid": os.getpid(), "sha": (sha256_file(Path(__file__)) or "")[:16]},
            time.time(),
        )
        while True:
            try:
                snap = w.tick()
                if w.cloud is None or time.time() - w.cloud[2] >= PUSH_S:
                    ok, why = push_cloud(snap)
                    w.cloud = (ok, why, time.time())
            except Exception as exc:  # noqa: BLE001 -- a failed tick is itself an event, never silence
                ledger_append(
                    w.p,
                    "WATCHER_FAULT",
                    "meta",
                    {"error": f"{type(exc).__name__}: {exc}"[:200]},
                    time.time(),
                )
            time.sleep(TICK_S)
    snap = w.tick()
    print(f"verdict={snap['verdict']} worst={snap['worst']} counts={snap['counts']}")
    return 0 if snap["verdict"] == "GO" else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
