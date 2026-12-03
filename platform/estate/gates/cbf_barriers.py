#!/usr/bin/env python3
"""Estate 0-Shot Control Barrier Functions (CBFs) -- deterministic admission & runtime guard.

Enforces four forward-invariant safety barriers h_i(x) >= 0 so unsafe trajectories are
blocked before actuation rather than debugged reactively in serial chat:

  CBF-1 (billing_isolation):
    Separates MONTHLY_SUB (subscription) from API_CREDIT (metered) lanes in
    platform/llm/pennyd/providers/*.toml and local subscription harnesses
    (~/.claude/settings.json, ~/.codex/config.toml). Refuses cross-class fallback
    injection and undeclared coding-plan subscriptions.

  CBF-2 (cockpit_bulkhead):
    Static topological bulkhead check over control/recovery surfaces and launchd
    supervisors. Refuses hard coupling to local router ports (:4200, :4000) without a
    degraded BLIND / out-of-band fallback, and refuses duplicate LaunchAgents competing
    with canonical system LaunchDaemons.

  CBF-3 (disk_quota_barrier):
    Computes APFS headroom h_3(x) = ceiling_pct - used_pct (default ceiling 80%) and
    enforces hard subsystem byte ceilings on bounded log/scratchpad surfaces, plus a
    deterministic in-place ring-buffer shedder.

  CBF-4 (non_proxy_settlement):
    Pre-settlement non-proxy barrier for SHIP-CONTRACT acceptance probes. Refuses
    proxy URLs targeting a registered Cloudflare Worker whose directory was not touched
    by the diff, and refuses generic /health probes for non-deployable paths.

Exit contract (AGENTS.md section 9 R1/R2 -- fail-closed, never fails open):
  0 = SAFE (all evaluated barriers have h_i(x) >= 0)
  1 = BREACH (one or more barriers violated; every violation named)
  2 = BLIND (required input missing or unreadable -- treated as refusal)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

try:
    import tomllib  # Python 3.11+
except ModuleNotFoundError:  # pragma: no cover - Python 3.9 fallback
    tomllib = None  # type: ignore[assignment]

BILLING_SUB = "MONTHLY_SUB"
BILLING_METERED = "API_CREDIT"
BILLING_FREE = "FREE_LOCAL"

SUBSCRIPTION_URL_MARKERS = ("/api/coding/", "/coding/paas")
LOCAL_ROUTER_PORTS = (
    "127.0.0.1:4200",
    "localhost:4200",
    "127.0.0.1:4000",
    "localhost:4000",
)
BULKHEAD_FALLBACK_MARKERS = (
    "BLIND",
    "fallback",
    "out-of-band",
    "out_of_band",
    "offline",
    "degraded",
    "direct",
)
ACCEPT_RE = re.compile(
    r"^GET (?P<url>https?://\S+) expect (?P<code>[1-5]\d\d)"
    r'(?: contains "(?P<needle>[^"]+)")? within (?P<mins>\d{1,4})m$'
)
PERSONAL_PATH_RE = re.compile(r"/Users/[A-Za-z0-9._-]+/")
LOCAL_PORT_URL_RE = re.compile(r"https?://(?:127\.0\.0\.1|localhost):\d+")
HARDCODED_MODEL_RE = re.compile(
    r'["\'](?:deepseek-flash|deepseek-v4-pro|MiniMax-M3(?:\.1-Flash)?|MiniMax-M2\.7|glm-5\.3(?:-flash)?)["\']'
)
CBF5_CODE_SUFFIXES = (".py", ".ts", ".js", ".mjs", ".rs", ".sh")
CBF5_EXEMPT_PREFIXES = ("tests/", "policy/", "catalog/", "docs/")

DEFAULT_FOUNDER_CONFIG: dict[str, Any] = {
    "schema": "founder_config_v1",
    "schema_version": 1,
    "disk_barrier": {
        "ceiling_pct": 80.0,
        "min_free_mb": 4096,
        "enospc_hard_floor_mb": 2048,
        "log_caps_bytes": {
            "dsh_logs": 16 * 1024 * 1024,
            "estate_logs": 64 * 1024 * 1024,
        },
    },
    "lease_bounds": {
        "default_max_turns": 6,
        "hard_max_turns": 12,
        "default_ttl_sec": 1200,
        "max_delivery_minutes": 30,
        "max_files_per_change": 5,
    },
}


def load_founder_config(repo_root: Path) -> dict[str, Any]:
    """Load canonical policy/founder-config.v1.json, falling back to safe defaults."""
    cfg_path = repo_root / "policy" / "founder-config.v1.json"
    if not cfg_path.is_file():
        return dict(DEFAULT_FOUNDER_CONFIG)
    try:
        loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            return loaded
    except (OSError, ValueError):
        pass
    return dict(DEFAULT_FOUNDER_CONFIG)


def check_cbf5_no_hardcoded_policy(
    added_lines_by_file: dict[str, list[str]],
) -> BarrierReport:
    """CBF-5: Build-time anti-hardcoding barrier enforcing Founder configurability."""
    violations: list[Violation] = []
    files_scanned = 0
    for rel_path, lines in sorted(added_lines_by_file.items()):
        norm = rel_path.strip("/")
        if any(norm.startswith(pref) for pref in CBF5_EXEMPT_PREFIXES):
            continue
        if not norm.endswith(CBF5_CODE_SUFFIXES):
            continue
        files_scanned += 1
        for idx, raw_line in enumerate(lines, 1):
            stripped = raw_line.strip()
            if not stripped or stripped.startswith(("#", "//", "/*", "*", '"""')):
                continue
            if PERSONAL_PATH_RE.search(stripped):
                violations.append(
                    Violation(
                        "CBF-5",
                        "CBF_HARDCODED_PERSONAL_PATH",
                        f"{norm}:{idx}",
                        "personal /Users/<name>/ path hardcoded in repo code; read Path.home() or env/policy instead",
                    )
                )
            if LOCAL_PORT_URL_RE.search(stripped) and not any(
                tok in stripped
                for tok in (
                    "os.environ",
                    "process.env",
                    "getenv",
                    "default",
                    "fallback",
                )
            ):
                violations.append(
                    Violation(
                        "CBF-5",
                        "CBF_HARDCODED_LOCAL_PORT",
                        f"{norm}:{idx}",
                        "literal loopback port URL hardcoded without env/policy indirection",
                    )
                )
            if HARDCODED_MODEL_RE.search(stripped) and not any(
                tok in stripped for tok in ("os.environ", "process.env", "getenv")
            ):
                violations.append(
                    Violation(
                        "CBF-5",
                        "CBF_HARDCODED_MODEL_LITERAL",
                        f"{norm}:{idx}",
                        "vendor model ID hardcoded in code; read from provider TOML or policy/founder-config.v1.json",
                    )
                )

    return BarrierReport(
        barrier="CBF-5",
        name="founder_configurability",
        margin=float(-len(violations)),
        unit="violations_inverted",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={"files_scanned": files_scanned},
    )


RETIRED_ZONES = ("mumchimp.com",)
WRANGLER_ROUTE_RE = re.compile(r'pattern\s*=\s*"([^"]+)"')


def _collect_worker_owned_hosts(
    repo_root: Path,
    targets_path: Path,
    zone: str,
) -> tuple[set[str], list[str]]:
    """Collect every hostname bound by a deployed Cloudflare Worker route or targets.json."""
    owned: set[str] = set()
    worker_dirs: list[str] = []
    if targets_path.is_file():
        targets = json.loads(targets_path.read_text(encoding="utf-8"))
        for w in targets.get("cloudflare_workers") or []:
            if not isinstance(w, dict):
                continue
            wdir = str(w.get("dir") or "").strip("/")
            if wdir:
                worker_dirs.append(wdir)
                wrangler = repo_root / wdir / "wrangler.toml"
                if wrangler.is_file():
                    text = wrangler.read_text(encoding="utf-8", errors="replace")
                    for pat in WRANGLER_ROUTE_RE.findall(text):
                        host = pat.split("/", 1)[0].strip().lower()
                        if host:
                            owned.add(host)
                    if wdir == "platform/lifeboat" and zone:
                        owned.add(f"lifeboat-llm.{zone}".lower())
                        owned.add(f"lifeboat.{zone}".lower())
            for raw_url in [w.get("url")] + list(w.get("extra_urls") or []):
                if raw_url:
                    h = (urlsplit(str(raw_url)).hostname or "").lower()
                    if h:
                        owned.add(h)
    return owned, worker_dirs


def check_cbf6_zero_spof_and_route_truth(
    repo_root: Path,
    *,
    lanes_path: Path | None = None,
    targets_path: Path | None = None,
    dof_registry_path: Path | None = None,
    strict_dof_scope: bool = False,
) -> BarrierReport:
    """CBF-6: Zero-SPOF provider diversity, active Cloudflare route-truth, and DOF scope alignment."""
    lanes_file = lanes_path or (
        repo_root / "platform" / "ladder" / "critical-lanes.json"
    )
    targets_file = targets_path or (repo_root / "platform" / "deploy" / "targets.json")
    dof_file = dof_registry_path or (repo_root / "catalog" / "dof-registry.json")

    if not lanes_file.is_file() or not targets_file.is_file():
        return BarrierReport(
            barrier="CBF-6",
            name="zero_spof_and_route_truth",
            margin=-1.0,
            unit="violations_inverted",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-6",
                    "CBF_ZERO_SPOF_CONFIG_MISSING",
                    str(lanes_file),
                    "critical-lanes.json or targets.json missing",
                ),
            ),
            metrics={},
        )

    violations: list[Violation] = []
    cfg = json.loads(lanes_file.read_text(encoding="utf-8"))
    zone = str(cfg.get("zone_default") or "").strip().lower()
    if not zone or zone in RETIRED_ZONES:
        violations.append(
            Violation(
                "CBF-6",
                "CBF_ZERO_SPOF_RETIRED_ZONE",
                str(lanes_file),
                f"zone_default {zone!r} is missing or retired",
            )
        )

    owned_hosts, worker_dirs = _collect_worker_owned_hosts(
        repo_root, targets_file, zone
    )
    services_checked = 0
    active_cf_hosts: list[str] = []

    for svc in cfg.get("services") or []:
        svc_name = str(svc.get("service") or "<unnamed>")
        services_checked += 1
        legs = svc.get("legs") or []
        cloud_providers = {
            str(leg.get("provider") or "").strip().lower()
            for leg in legs
            if str(leg.get("role") or "").strip().lower() != "dr"
            and str(leg.get("provider") or "").strip().lower() not in ("", "laptop")
        }
        if len(cloud_providers) < 2:
            violations.append(
                Violation(
                    "CBF-6",
                    "CBF_ZERO_SPOF_SINGLE_PROVIDER",
                    svc_name,
                    f"service {svc_name!r} has <2 independent cloud providers ({sorted(cloud_providers)})",
                )
            )
        for leg in legs:
            if str(leg.get("provider") or "").lower() != "cloudflare":
                continue
            if str(leg.get("state") or "active").lower() != "active":
                continue
            resolved_url = str(leg.get("url") or "").replace("{zone}", zone)
            host = (urlsplit(resolved_url).hostname or "").lower()
            if not host:
                continue
            active_cf_hosts.append(host)
            if host not in owned_hosts:
                violations.append(
                    Violation(
                        "CBF-6",
                        "CBF_ROUTE_TRUTH_UNBOUND_HOST",
                        f"{svc_name}:{host}",
                        f"active Cloudflare door {host!r} has no deployed wrangler.toml route or targets.json binding",
                    )
                )

    dof_repair_scope_gaps: list[str] = []
    if dof_file.is_file():
        dof = json.loads(dof_file.read_text(encoding="utf-8"))
        door_scope = list(
            ((dof.get("components") or {}).get("estate-doors") or {}).get("repairScope")
            or []
        )
        for wdir in worker_dirs:
            covered = any(
                pat == wdir
                or pat == f"{wdir}/**"
                or pat.startswith(f"{wdir}/")
                or pat == "platform/**"
                for pat in door_scope
            )
            if not covered:
                dof_repair_scope_gaps.append(wdir)
                if strict_dof_scope:
                    violations.append(
                        Violation(
                            "CBF-6",
                            "CBF_DOF_REPAIR_SCOPE_DRIFT",
                            f"estate-doors:{wdir}",
                            f"worker directory {wdir!r} is missing from catalog/dof-registry.json estate-doors.repairScope",
                        )
                    )

    return BarrierReport(
        barrier="CBF-6",
        name="zero_spof_and_route_truth",
        margin=float(-len(violations)),
        unit="violations_inverted",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={
            "zone": zone,
            "services_checked": services_checked,
            "active_cloudflare_hosts": sorted(set(active_cf_hosts)),
            "owned_worker_hosts": sorted(owned_hosts),
            "dof_repair_scope_gaps": dof_repair_scope_gaps,
        },
    )


def evaluate_dynamic_cbf(
    *,
    disk_free_mb: float,
    disk_delta_mb_per_min: float,
    swap_used_mb: float,
    swap_delta_mb_per_min: float,
    load_1m: float,
    active_heavy_sessions: int,
    disk_floor_mb: float = 1500.0,
    swap_ceiling_mb: float = 1500.0,
    load_ceiling: float = 8.0,
    max_heavy_sessions: int = 2,
    gamma: float = 0.5,
) -> dict[str, Any]:
    """Continuous-time CBF forward invariance: h_dot(x, u) + gamma * h(x) >= 0.

    Matches canonical Rust `meridian_control::evaluate_cbf` byte-for-byte.
    """
    nums = (
        disk_free_mb,
        disk_delta_mb_per_min,
        swap_used_mb,
        swap_delta_mb_per_min,
        load_1m,
        disk_floor_mb,
        swap_ceiling_mb,
        load_ceiling,
        gamma,
    )
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in nums) or (
        gamma <= 0.0
    ):
        return {
            "safe_for_local_heavy_work": False,
            "h_disk": float("-inf"),
            "cbf_disk_margin": float("-inf"),
            "h_swap": float("-inf"),
            "cbf_swap_margin": float("-inf"),
            "required_reflex": "BLIND_NON_FINITE_OR_INVALID_CBF_INPUT",
            "blind": True,
        }

    h_disk = float(disk_free_mb) - float(disk_floor_mb)
    cbf_disk_margin = float(disk_delta_mb_per_min) + float(gamma) * h_disk
    h_swap = float(swap_ceiling_mb) - float(swap_used_mb)
    cbf_swap_margin = -float(swap_delta_mb_per_min) + float(gamma) * h_swap

    safe = (
        h_disk > 0.0
        and cbf_disk_margin >= 0.0
        and h_swap > 0.0
        and cbf_swap_margin >= 0.0
        and float(load_1m) <= float(load_ceiling)
        and int(active_heavy_sessions) <= int(max_heavy_sessions)
    )
    if safe:
        reflex = "NOMINAL_LOCAL_ALLOWED"
    elif h_disk <= 0.0 or h_swap <= 0.0:
        reflex = "BREACH_SHED_LOAD_RECLAIM_AND_OFFLOAD_CLOUD_CI"
    else:
        reflex = "PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI"

    return {
        "safe_for_local_heavy_work": safe,
        "h_disk": h_disk,
        "cbf_disk_margin": cbf_disk_margin,
        "h_swap": h_swap,
        "cbf_swap_margin": cbf_swap_margin,
        "required_reflex": reflex,
        "blind": False,
    }


def verify_lyapunov_progress(
    prev_potential: float, curr_potential: float, min_drop: float
) -> tuple[bool, float, str]:
    """Lyapunov retry convergence: delta = V_{k+1} - V_k <= -min_drop."""
    if (
        not all(
            isinstance(v, (int, float)) and math.isfinite(v)
            for v in (prev_potential, curr_potential, min_drop)
        )
        or min_drop <= 0.0
    ):
        return (
            False,
            float("nan"),
            "ERR_LYAPUNOV_BLIND_INPUT: potential and positive min_drop must be finite",
        )
    delta = float(curr_potential) - float(prev_potential)
    if delta > -float(min_drop):
        return (
            False,
            delta,
            f"ERR_LYAPUNOV_NON_CONVERGENT: defect potential delta={delta:.3f} failed required drop <= -{min_drop:.3f}; halt retry and switch strategy",
        )
    return True, delta, "OK"


def check_queue_stability(
    arrival_rate_per_hr: float, certifier_service_rate_per_hr: float
) -> tuple[bool, float, str]:
    """Queueing stability: mu > 0 and rho = lambda / mu < 1.0."""
    if (
        not isinstance(arrival_rate_per_hr, (int, float))
        or not isinstance(certifier_service_rate_per_hr, (int, float))
        or not math.isfinite(arrival_rate_per_hr)
        or not math.isfinite(certifier_service_rate_per_hr)
        or arrival_rate_per_hr < 0.0
    ):
        return (
            False,
            float("nan"),
            "ERR_QUEUE_BLIND_INPUT: arrival and service rates must be finite and non-negative",
        )
    if certifier_service_rate_per_hr <= 0.0:
        return (
            False,
            float("inf"),
            "ERR_QUEUE_CERTIFIER_STALLED: service rate mu <= 0; trip systemic admission backpressure",
        )
    rho = float(arrival_rate_per_hr) / float(certifier_service_rate_per_hr)
    if rho >= 1.0:
        return (
            False,
            rho,
            f"ERR_QUEUE_UNSTABLE_BACKPRESSURE: utilization rho={rho:.2f} >= 1.0; park new feature lanes until certifier drains",
        )
    return True, rho, "OK"


def check_cbf7_dynamic_stability(
    *,
    host_state: dict[str, Any],
    lyapunov: tuple[float, float, float] | None = None,
    queue_rates: tuple[float, float] | None = None,
    gamma: float = 0.5,
) -> BarrierReport:
    """CBF-7: Dynamic forward invariance (h_dot + gamma*h >= 0), Lyapunov & queue stability."""
    verdict = evaluate_dynamic_cbf(
        disk_free_mb=host_state.get("disk_free_mb", float("nan")),
        disk_delta_mb_per_min=host_state.get("disk_delta_mb_per_min", float("nan")),
        swap_used_mb=host_state.get("swap_used_mb", float("nan")),
        swap_delta_mb_per_min=host_state.get("swap_delta_mb_per_min", float("nan")),
        load_1m=host_state.get("load_1m", float("nan")),
        active_heavy_sessions=host_state.get("active_heavy_sessions", 0),
        disk_floor_mb=host_state.get("disk_floor_mb", 1500.0),
        swap_ceiling_mb=host_state.get("swap_ceiling_mb", 1500.0),
        load_ceiling=host_state.get("load_ceiling", 8.0),
        max_heavy_sessions=host_state.get("max_heavy_sessions", 2),
        gamma=gamma,
    )
    if verdict["blind"]:
        return BarrierReport(
            barrier="CBF-7",
            name="dynamic_stability",
            margin=-1.0,
            unit="cbf_margin",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-7",
                    "CBF_DYNAMIC_BLIND_INPUT",
                    "host_state",
                    verdict["required_reflex"],
                ),
            ),
            metrics=verdict,
        )

    violations: list[Violation] = []
    if not verdict["safe_for_local_heavy_work"]:
        violations.append(
            Violation(
                "CBF-7",
                "CBF_DYNAMIC_FORWARD_INVARIANCE_BREACH",
                "host_dynamics",
                f"reflex={verdict['required_reflex']} h_disk={verdict['h_disk']:.1f} "
                f"cbf_disk_margin={verdict['cbf_disk_margin']:.1f} "
                f"h_swap={verdict['h_swap']:.1f} cbf_swap_margin={verdict['cbf_swap_margin']:.1f}",
            )
        )

    lyap_delta: float | None = None
    if lyapunov is not None:
        ok_lyap, lyap_delta, msg = verify_lyapunov_progress(*lyapunov)
        if not ok_lyap:
            violations.append(
                Violation("CBF-7", "CBF_LYAPUNOV_NON_CONVERGENT", "retry_loop", msg)
            )

    queue_rho: float | None = None
    if queue_rates is not None:
        ok_q, queue_rho, msg = check_queue_stability(*queue_rates)
        if not ok_q:
            rule = (
                "CBF_QUEUE_CERTIFIER_STALLED"
                if "STALLED" in msg
                else "CBF_QUEUE_UNSTABLE_BACKPRESSURE"
            )
            violations.append(Violation("CBF-7", rule, "delivery_queue", msg))

    margin = min(float(verdict["cbf_disk_margin"]), float(verdict["cbf_swap_margin"]))
    if violations and margin >= 0.0:
        margin = float(-len(violations))

    return BarrierReport(
        barrier="CBF-7",
        name="dynamic_stability",
        margin=margin,
        unit="mb_per_min_or_violations",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={
            **verdict,
            "lyapunov_delta": lyap_delta,
            "queue_rho": queue_rho,
        },
    )


@dataclass(frozen=True)
class Violation:
    barrier: str
    rule: str
    target: str
    detail: str

    def to_dict(self) -> dict[str, str]:
        return {
            "barrier": self.barrier,
            "rule": self.rule,
            "target": self.target,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class BarrierReport:
    barrier: str
    name: str
    margin: float
    unit: str
    status: str  # SAFE | BREACH | BLIND
    violations: tuple[Violation, ...]
    metrics: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return {
            "barrier": self.barrier,
            "name": self.name,
            "margin": round(self.margin, 4),
            "unit": self.unit,
            "status": self.status,
            "violations": [v.to_dict() for v in self.violations],
            "metrics": self.metrics,
        }


def _parse_toml_text(text: str) -> dict[str, Any]:
    """Parse provider TOML using stdlib tomllib (3.11+) or a minimal deterministic parser."""
    if tomllib is not None:
        return tomllib.loads(text)
    data: dict[str, Any] = {}
    section: dict[str, Any] = data
    lines = text.splitlines()
    idx = 0
    while idx < len(lines):
        raw = lines[idx].split("#", 1)[0].strip()
        idx += 1
        if not raw:
            continue
        if raw.startswith("[[") and raw.endswith("]]"):
            key = raw[2:-2].strip()
            lst = data.setdefault(key, [])
            entry: dict[str, Any] = {}
            lst.append(entry)
            section = entry
            continue
        if raw.startswith("[") and raw.endswith("]"):
            key = raw[1:-1].strip()
            sub: dict[str, Any] = {}
            data[key] = sub
            section = sub
            continue
        if "=" not in raw:
            continue
        k, v = raw.split("=", 1)
        k = k.strip()
        v = v.strip()
        while v.startswith("[") and not v.endswith("]") and idx < len(lines):
            nxt = lines[idx].split("#", 1)[0].strip()
            idx += 1
            v = f"{v} {nxt}".strip()
        if v.startswith('"') and v.endswith('"'):
            section[k] = v[1:-1]
        elif v.startswith("[") and v.endswith("]"):
            inner = v[1:-1].strip()
            if not inner:
                section[k] = []
            else:
                section[k] = [
                    item.strip().strip('"').strip("'")
                    for item in inner.split(",")
                    if item.strip()
                ]
        else:
            try:
                section[k] = float(v) if "." in v else int(v)
            except ValueError:
                section[k] = v
    return data


def _classify_provider(doc: dict[str, Any]) -> tuple[str, bool]:
    """Return (billing_class, billing_declared_explicitly) for one provider TOML."""
    billing = doc.get("billing")
    if isinstance(billing, dict) and billing.get("kind"):
        kind = str(billing["kind"]).strip().lower()
        if kind == "subscription":
            return BILLING_SUB, True
        if kind in ("metered", "api_credit", "payg"):
            return BILLING_METERED, True
        if kind in ("free", "local"):
            return BILLING_FREE, True
    models = doc.get("models") or []
    classes = {
        str(m.get("class", "")).strip().lower() for m in models if isinstance(m, dict)
    }
    if classes and classes <= {"free", "local"}:
        return BILLING_FREE, False
    base_url = str(doc.get("base_url", ""))
    if any(marker in base_url for marker in SUBSCRIPTION_URL_MARKERS):
        return BILLING_SUB, False
    return BILLING_METERED, False


def check_cbf1_billing_isolation(
    providers_dir: Path,
    home: Path | None = None,
    require_explicit_paid: bool = False,
) -> BarrierReport:
    """CBF-1: Type-level billing-class isolation across provider TOMLs and local harnesses."""
    if not providers_dir.is_dir():
        return BarrierReport(
            barrier="CBF-1",
            name="billing_isolation",
            margin=-1.0,
            unit="violations_inverted",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-1",
                    "CBF_BILLING_PROVIDERS_DIR_MISSING",
                    str(providers_dir),
                    "provider registry directory does not exist",
                ),
            ),
            metrics={"providers_checked": 0},
        )

    toml_files = sorted(providers_dir.glob("*.toml"))
    if not toml_files:
        return BarrierReport(
            barrier="CBF-1",
            name="billing_isolation",
            margin=-1.0,
            unit="violations_inverted",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-1",
                    "CBF_BILLING_NO_PROVIDERS",
                    str(providers_dir),
                    "no provider TOML files found",
                ),
            ),
            metrics={"providers_checked": 0},
        )

    violations: list[Violation] = []
    docs: dict[str, tuple[Path, dict[str, Any], str, bool]] = {}

    for path in toml_files:
        try:
            doc = _parse_toml_text(path.read_text(encoding="utf-8"))
        except Exception as exc:
            violations.append(
                Violation(
                    "CBF-1",
                    "CBF_BILLING_TOML_PARSE_ERROR",
                    path.name,
                    f"unable to parse provider TOML: {exc}",
                )
            )
            continue
        pid = str(doc.get("id") or path.stem).strip()
        bclass, explicit = _classify_provider(doc)
        docs[pid] = (path, doc, bclass, explicit)

        base_url = str(doc.get("base_url", ""))
        models = doc.get("models") or []
        if (
            models
            and any(m in base_url for m in SUBSCRIPTION_URL_MARKERS)
            and not explicit
        ):
            violations.append(
                Violation(
                    "CBF-1",
                    "CBF_BILLING_UNDECLARED_SUBSCRIPTION",
                    path.name,
                    f"provider {pid!r} uses subscription endpoint {base_url!r} "
                    "without explicit [billing] kind='subscription'",
                )
            )
        if (
            require_explicit_paid
            and models
            and bclass in (BILLING_SUB, BILLING_METERED)
            and not explicit
        ):
            violations.append(
                Violation(
                    "CBF-1",
                    "CBF_BILLING_UNDECLARED_PAID_CLASS",
                    path.name,
                    f"paid provider {pid!r} lacks explicit [billing] kind declaration",
                )
            )

    cross_edges = 0
    for pid, (path, doc, src_class, _) in docs.items():
        for model in doc.get("models") or []:
            if not isinstance(model, dict):
                continue
            mid = str(model.get("id", "<unknown>"))
            for fb in model.get("fallbacks") or []:
                fb_str = str(fb).strip()
                if "/" not in fb_str:
                    continue
                target_pid = fb_str.split("/", 1)[0]
                if target_pid not in docs:
                    continue
                dst_class = docs[target_pid][2]
                if (src_class == BILLING_METERED and dst_class == BILLING_SUB) or (
                    src_class == BILLING_SUB and dst_class == BILLING_METERED
                ):
                    cross_edges += 1
                    violations.append(
                        Violation(
                            "CBF-1",
                            "CBF_BILLING_CROSS_CLASS_COLLISION",
                            f"{path.name}:{mid}",
                            f"{pid} ({src_class}) falls back to {fb_str} ({dst_class}); "
                            "cross-class binding between MONTHLY_SUB and API_CREDIT is forbidden",
                        )
                    )

    harnesses_checked = 0
    if home is not None:
        claude_cfg = home / ".claude" / "settings.json"
        if claude_cfg.is_file():
            harnesses_checked += 1
            try:
                cfg = json.loads(claude_cfg.read_text(encoding="utf-8"))
                env = cfg.get("env") if isinstance(cfg, dict) else {}
                if isinstance(env, dict):
                    base = str(env.get("ANTHROPIC_BASE_URL") or "").strip()
                    if base:
                        violations.append(
                            Violation(
                                "CBF-1",
                                "CBF_BILLING_HARNESS_LEAK",
                                str(claude_cfg),
                                f"monthly-sub Claude harness overrides ANTHROPIC_BASE_URL={base!r}",
                            )
                        )
            except Exception as exc:
                violations.append(
                    Violation(
                        "CBF-1",
                        "CBF_BILLING_HARNESS_PARSE_ERROR",
                        str(claude_cfg),
                        f"cannot parse Claude settings: {exc}",
                    )
                )

        codex_cfg = home / ".codex" / "config.toml"
        if codex_cfg.is_file():
            harnesses_checked += 1
            for lineno, line in enumerate(
                codex_cfg.read_text(encoding="utf-8", errors="replace").splitlines(), 1
            ):
                stripped = line.split("#", 1)[0].strip()
                if re.match(
                    r'^model_provider\s*=\s*"?(estate_litellm|pennyd|litellm)', stripped
                ):
                    violations.append(
                        Violation(
                            "CBF-1",
                            "CBF_BILLING_HARNESS_LEAK",
                            f"{codex_cfg}:{lineno}",
                            f"monthly-sub Codex harness binds router provider ({stripped})",
                        )
                    )

    margin = float(-len(violations))
    return BarrierReport(
        barrier="CBF-1",
        name="billing_isolation",
        margin=margin,
        unit="violations_inverted",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={
            "providers_checked": len(docs),
            "cross_class_edges": cross_edges,
            "harnesses_checked": harnesses_checked,
            "billing_classes": {pid: info[2] for pid, info in sorted(docs.items())},
        },
    )


def check_cbf2_cockpit_bulkhead(
    control_surfaces: list[Path],
    launch_agents_dir: Path | None = None,
    launch_daemons_dir: Path | None = None,
) -> BarrierReport:
    """CBF-2: Static topological bulkhead check for control/recovery surfaces."""
    if not control_surfaces:
        return BarrierReport(
            barrier="CBF-2",
            name="cockpit_bulkhead",
            margin=-1.0,
            unit="violations_inverted",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-2",
                    "CBF_BULKHEAD_NO_SURFACES",
                    "<none>",
                    "no control/recovery surfaces provided for bulkhead inspection",
                ),
            ),
            metrics={"surfaces_checked": 0},
        )

    violations: list[Violation] = []
    checked = 0
    for path in control_surfaces:
        if not path.is_file():
            violations.append(
                Violation(
                    "CBF-2",
                    "CBF_BULKHEAD_SURFACE_MISSING",
                    str(path),
                    "declared control surface does not exist",
                )
            )
            continue
        checked += 1
        text = path.read_text(encoding="utf-8", errors="replace")
        hits = [port for port in LOCAL_ROUTER_PORTS if port in text]
        if hits:
            has_fallback = any(
                marker.lower() in text.lower() for marker in BULKHEAD_FALLBACK_MARKERS
            )
            has_strict_abort = (
                bool(re.search(r"(?m)^\s*set\s+-[a-z]*e", text)) and not has_fallback
            )
            if not has_fallback or has_strict_abort:
                violations.append(
                    Violation(
                        "CBF-2",
                        "CBF_BULKHEAD_SHARED_FATE_ROUTER",
                        str(path),
                        f"control/recovery surface references local router {hits} "
                        "without explicit degraded/BLIND/out-of-band fallback",
                    )
                )

    duplicate_supervisors = 0
    if launch_agents_dir is not None and launch_daemons_dir is not None:
        if launch_daemons_dir.is_dir() and launch_agents_dir.is_dir():
            daemon_stems = {
                p.name.replace("ai.estate.", "").replace(".plist", "")
                for p in launch_daemons_dir.glob("ai.estate.*.plist")
            }
            for agent_plist in sorted(launch_agents_dir.glob("*.plist")):
                name = agent_plist.name
                for stem in daemon_stems:
                    if stem and (
                        name == f"com.estate.{stem}.plist"
                        or name == f"ai.estate.{stem}.plist"
                    ):
                        duplicate_supervisors += 1
                        violations.append(
                            Violation(
                                "CBF-2",
                                "CBF_BULKHEAD_DUPLICATE_SUPERVISOR",
                                str(agent_plist),
                                "active user LaunchAgent competes with canonical "
                                f"system LaunchDaemon ai.estate.{stem}.plist",
                            )
                        )

    return BarrierReport(
        barrier="CBF-2",
        name="cockpit_bulkhead",
        margin=float(-len(violations)),
        unit="violations_inverted",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={
            "surfaces_checked": checked,
            "duplicate_supervisors": duplicate_supervisors,
        },
    )


def _dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file():
        return path.stat().st_size
    total = 0
    for root, _, files in os.walk(path):
        for fname in files:
            fpath = Path(root) / fname
            try:
                if not fpath.is_symlink():
                    total += fpath.stat().st_size
            except OSError:
                continue
    return total


def enforce_ring_buffer(
    log_dir: Path,
    *,
    max_file_bytes: int = 256 * 1024,
    keep_startup: int = 10,
) -> dict[str, int]:
    """Deterministic in-place ring-buffer shedding for bounded log directories."""
    truncated = 0
    pruned = 0
    bytes_reclaimed = 0
    if not log_dir.is_dir():
        return {"truncated_files": 0, "pruned_files": 0, "bytes_reclaimed": 0}

    startups = sorted(
        log_dir.glob("startup-*.log"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for stale in startups[keep_startup:]:
        try:
            size = stale.stat().st_size
            stale.unlink()
            pruned += 1
            bytes_reclaimed += size
        except OSError:
            continue

    for log_file in sorted(log_dir.glob("*.log")):
        if log_file.name.startswith("startup-"):
            continue
        try:
            size = log_file.stat().st_size
            if size > max_file_bytes:
                tail = log_file.read_bytes()[-max_file_bytes:]
                with log_file.open("r+b") as fh:
                    fh.seek(0)
                    fh.write(tail)
                    fh.truncate()
                truncated += 1
                bytes_reclaimed += size - len(tail)
        except OSError:
            continue

    return {
        "truncated_files": truncated,
        "pruned_files": pruned,
        "bytes_reclaimed": bytes_reclaimed,
    }


def check_cbf3_disk_quota(
    mount_path: Path = Path("/System/Volumes/Data"),
    *,
    ceiling_pct: float = 80.0,
    min_free_mb: int = 4096,
    subsystem_caps: dict[Path, int] | None = None,
    fs_override: tuple[int, int] | None = None,
) -> BarrierReport:
    """CBF-3: APFS headroom barrier h_3(x) = ceiling_pct - used_pct + subsystem caps."""
    violations: list[Violation] = []
    try:
        if fs_override is not None:
            total_mb, avail_mb = fs_override
            if total_mb <= 0:
                raise ValueError("total_mb must be positive")
            used_pct = round(100.0 * (1.0 - (avail_mb / total_mb)), 2)
        else:
            target = mount_path if mount_path.exists() else Path("/")
            st = os.statvfs(target)
            total_mb = (st.f_blocks * st.f_frsize) // (1024 * 1024)
            avail_mb = (st.f_bavail * st.f_frsize) // (1024 * 1024)
            used_pct = round(100.0 * (1.0 - (st.f_bavail / st.f_blocks)), 2)
    except Exception as exc:
        return BarrierReport(
            barrier="CBF-3",
            name="disk_quota_barrier",
            margin=-100.0,
            unit="pct_headroom",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-3", "CBF_DISK_STATVFS_FAILED", str(mount_path), str(exc)
                ),
            ),
            metrics={},
        )

    margin_pct = round(ceiling_pct - used_pct, 2)
    if used_pct > ceiling_pct:
        violations.append(
            Violation(
                "CBF-3",
                "CBF_DISK_UTILISATION_BREACH",
                str(mount_path),
                f"utilisation {used_pct:.2f}% exceeds hard barrier ceiling "
                f"{ceiling_pct:.1f}% (avail={avail_mb} MiB)",
            )
        )
    if avail_mb < min_free_mb:
        violations.append(
            Violation(
                "CBF-3",
                "CBF_DISK_HEADROOM_FLOOR_BREACH",
                str(mount_path),
                f"available {avail_mb} MiB is below hard floor {min_free_mb} MiB",
            )
        )

    sub_metrics: dict[str, dict[str, int]] = {}
    caps = subsystem_caps if subsystem_caps is not None else {}
    for subpath, cap_bytes in caps.items():
        used_bytes = _dir_size_bytes(subpath)
        sub_metrics[str(subpath)] = {"used_bytes": used_bytes, "cap_bytes": cap_bytes}
        if used_bytes > cap_bytes:
            violations.append(
                Violation(
                    "CBF-3",
                    "CBF_DISK_SUBSYSTEM_CEILING_BREACH",
                    str(subpath),
                    f"used {used_bytes} bytes exceeds subsystem cap {cap_bytes} bytes",
                )
            )

    return BarrierReport(
        barrier="CBF-3",
        name="disk_quota_barrier",
        margin=margin_pct,
        unit="pct_headroom",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={
            "total_mb": total_mb,
            "avail_mb": avail_mb,
            "used_pct": used_pct,
            "ceiling_pct": ceiling_pct,
            "min_free_mb": min_free_mb,
            "subsystems": sub_metrics,
        },
    )


def check_cbf4_non_proxy_settlement(
    changed_files: list[str],
    accept_line: str,
    targets_path: Path,
) -> BarrierReport:
    """CBF-4: Pre-settlement non-proxy barrier rejecting unrelated worker/health URLs."""
    if not targets_path.is_file():
        return BarrierReport(
            barrier="CBF-4",
            name="non_proxy_settlement",
            margin=-1.0,
            unit="violations_inverted",
            status="BLIND",
            violations=(
                Violation(
                    "CBF-4",
                    "CBF_PROXY_TARGETS_MISSING",
                    str(targets_path),
                    "platform/deploy/targets.json not found",
                ),
            ),
            metrics={},
        )

    violations: list[Violation] = []
    m = ACCEPT_RE.match(accept_line.strip())
    if m is None:
        violations.append(
            Violation(
                "CBF-4",
                "CBF_PROXY_MALFORMED_ACCEPT",
                "accept",
                'accept line does not match `GET https://... expect NNN [contains "..."] within Nm`: '
                f"{accept_line!r}",
            )
        )
        return BarrierReport(
            barrier="CBF-4",
            name="non_proxy_settlement",
            margin=-1.0,
            unit="violations_inverted",
            status="BREACH",
            violations=tuple(violations),
            metrics={"changed_files": len(changed_files)},
        )

    url = m.group("url")
    needle = m.group("needle") or ""
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    path = parsed.path or "/"

    if parsed.scheme != "https" or host in ("127.0.0.1", "localhost", "::1"):
        violations.append(
            Violation(
                "CBF-4",
                "CBF_PROXY_INSECURE_OR_LOOPBACK",
                url,
                "pre-settlement probe must target a disjoint external HTTPS host, never HTTP or loopback",
            )
        )

    targets = json.loads(targets_path.read_text(encoding="utf-8"))
    workers = targets.get("cloudflare_workers") or []
    worker_by_host: dict[str, str] = {}
    for w in workers:
        if isinstance(w, dict) and w.get("url") and w.get("dir"):
            whost = (urlsplit(str(w["url"])).hostname or "").lower()
            worker_by_host[whost] = str(w["dir"]).strip("/")

    norm_files = [f.strip("/") for f in changed_files if f.strip()]

    if host in worker_by_host:
        owner_dir = worker_by_host[host]
        touched = any(
            f == owner_dir or f.startswith(owner_dir + "/") for f in norm_files
        )
        if not touched:
            violations.append(
                Violation(
                    "CBF-4",
                    "CBF_PROXY_GREEN_URL_REFUSED",
                    url,
                    f"probe host {host!r} is owned by {owner_dir!r}, which is untouched by "
                    f"changed_files={norm_files[:5]}; proxy-green URL refused",
                )
            )
    elif path.rstrip("/") in ("", "/health", "/healthz", "/readyz") and not needle:
        violations.append(
            Violation(
                "CBF-4",
                "CBF_PROXY_GENERIC_HEALTH_REFUSED",
                url,
                "generic health endpoint without target-specific `contains` contract cannot prove non-worker changes",
            )
        )
    elif host == "raw.githubusercontent.com":
        matched_changed = any(f and path.endswith("/" + f) for f in norm_files)
        if not matched_changed:
            violations.append(
                Violation(
                    "CBF-4",
                    "CBF_PROXY_UNRELATED_RAW_TARGET",
                    url,
                    f"raw.githubusercontent.com probe path {path!r} does not reference any changed file",
                )
            )
        if not needle:
            violations.append(
                Violation(
                    "CBF-4",
                    "CBF_PROXY_RAW_MISSING_NEEDLE",
                    url,
                    'raw.githubusercontent.com probe must include `contains "<symbol>"` proving the exact invariant',
                )
            )

    return BarrierReport(
        barrier="CBF-4",
        name="non_proxy_settlement",
        margin=float(-len(violations)),
        unit="violations_inverted",
        status="SAFE" if not violations else "BREACH",
        violations=tuple(violations),
        metrics={
            "url": url,
            "host": host,
            "changed_files": len(norm_files),
            "has_needle": bool(needle),
        },
    )


def run_selftest() -> tuple[bool, list[str]]:
    """Falsifier proving all 4 CBF barriers reject known-bad and admit known-good inputs."""
    notes: list[str] = []
    ok = True
    with tempfile.TemporaryDirectory(prefix="cbf-selftest-") as td:
        root = Path(td)

        # CBF-1 RED: metered deepseek falls back to monthly_sub zai
        p_bad = root / "providers_bad"
        p_bad.mkdir()
        (p_bad / "deepseek.toml").write_text(
            'id = "deepseek"\nbase_url = "https://api.deepseek.com"\n'
            '[billing]\nkind = "metered"\n'
            '[[models]]\nid = "deepseek-flash"\nclass = "paid"\n'
            'fallbacks = ["zai/glm-5.3-flash"]\n',
            encoding="utf-8",
        )
        (p_bad / "zai.toml").write_text(
            'id = "zai"\nbase_url = "https://api.z.ai/api/coding/paas/v4"\n'
            '[[models]]\nid = "glm-5.3-flash"\nclass = "paid"\n'
            'fallbacks = ["deepseek/deepseek-flash"]\n',
            encoding="utf-8",
        )
        r1_bad = check_cbf1_billing_isolation(p_bad)
        if r1_bad.status != "BREACH" or not any(
            v.rule == "CBF_BILLING_CROSS_CLASS_COLLISION" for v in r1_bad.violations
        ):
            ok = False
            notes.append("FAIL CBF-1 RED did not refuse cross-class collision")
        else:
            notes.append("OK   CBF-1 RED refused cross-class collision")

        # CBF-1 GREEN: isolated billing classes
        p_good = root / "providers_good"
        p_good.mkdir()
        (p_good / "deepseek.toml").write_text(
            'id = "deepseek"\nbase_url = "https://api.deepseek.com"\n'
            '[billing]\nkind = "metered"\n'
            '[[models]]\nid = "deepseek-flash"\nclass = "paid"\n'
            'fallbacks = ["groq/openai/gpt-oss-120b"]\n',
            encoding="utf-8",
        )
        (p_good / "zai.toml").write_text(
            'id = "zai"\nbase_url = "https://api.z.ai/api/coding/paas/v4"\n'
            '[billing]\nkind = "subscription"\n'
            '[[models]]\nid = "glm-5.3-flash"\nclass = "paid"\n'
            'fallbacks = ["groq/openai/gpt-oss-120b"]\n',
            encoding="utf-8",
        )
        (p_good / "groq.toml").write_text(
            'id = "groq"\nbase_url = "https://api.groq.com/openai/v1"\n'
            '[billing]\nkind = "free"\n'
            '[[models]]\nid = "openai/gpt-oss-120b"\nclass = "free"\n',
            encoding="utf-8",
        )
        r1_good = check_cbf1_billing_isolation(p_good)
        if r1_good.status != "SAFE":
            ok = False
            notes.append(
                f"FAIL CBF-1 GREEN rejected clean providers: {r1_good.violations}"
            )
        else:
            notes.append("OK   CBF-1 GREEN admitted isolated billing classes")

        # CBF-2 RED: control surface hard-coupled to :4200 with set -e and no fallback
        s_bad = root / "cockpit_bad.sh"
        s_bad.write_text(
            "#!/usr/bin/env bash\nset -e\ncurl http://127.0.0.1:4200/v1/models\n",
            encoding="utf-8",
        )
        r2_bad = check_cbf2_cockpit_bulkhead([s_bad])
        if r2_bad.status != "BREACH":
            ok = False
            notes.append(
                "FAIL CBF-2 RED did not refuse shared-fate local router coupling"
            )
        else:
            notes.append("OK   CBF-2 RED refused shared-fate router coupling")

        # CBF-2 GREEN: control surface with BLIND degraded fallback
        s_good = root / "cockpit_good.sh"
        s_good.write_text(
            "#!/usr/bin/env bash\n"
            "# out-of-band degraded BLIND fallback if 127.0.0.1:4200 is down\n"
            "curl -fsS http://127.0.0.1:4200/health || echo BLIND\n",
            encoding="utf-8",
        )
        r2_good = check_cbf2_cockpit_bulkhead([s_good])
        if r2_good.status != "SAFE":
            ok = False
            notes.append(
                f"FAIL CBF-2 GREEN rejected bulkhead-safe surface: {r2_good.violations}"
            )
        else:
            notes.append("OK   CBF-2 GREEN admitted degraded BLIND bulkhead surface")

        # CBF-3 RED: 96.5% used disk + over-cap log dir
        log_dir = root / "logs"
        log_dir.mkdir()
        (log_dir / "err.log").write_bytes(b"x" * 4096)
        r3_bad = check_cbf3_disk_quota(
            root,
            ceiling_pct=80.0,
            min_free_mb=4096,
            subsystem_caps={log_dir: 1024},
            fs_override=(100000, 3500),
        )
        if r3_bad.status != "BREACH" or r3_bad.margin >= 0:
            ok = False
            notes.append("FAIL CBF-3 RED did not refuse 96.5% disk breach")
        else:
            notes.append("OK   CBF-3 RED refused disk ceiling and subsystem cap breach")

        # CBF-3 GREEN: after ring-buffer shedding + 65% disk
        enforce_ring_buffer(log_dir, max_file_bytes=512, keep_startup=2)
        r3_good = check_cbf3_disk_quota(
            root,
            ceiling_pct=80.0,
            min_free_mb=4096,
            subsystem_caps={log_dir: 1024},
            fs_override=(100000, 35000),
        )
        if r3_good.status != "SAFE" or r3_good.margin <= 0:
            ok = False
            notes.append(
                f"FAIL CBF-3 GREEN rejected healthy disk: {r3_good.violations}"
            )
        else:
            notes.append(
                "OK   CBF-3 GREEN admitted healthy disk after ring-buffer shedding"
            )

        # CBF-4 RED: proxy URL live.meridianlabs.cloud/health for unrelated diff
        targets = root / "targets.json"
        targets.write_text(
            json.dumps(
                {
                    "cloudflare_workers": [
                        {
                            "name": "estate-live-state",
                            "dir": "platform/estate-live-state",
                            "url": "https://live.meridianlabs.cloud",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        r4_bad = check_cbf4_non_proxy_settlement(
            ["platform/estate/gates/cbf_barriers.py"],
            "GET https://live.meridianlabs.cloud/health expect 200 within 30m",
            targets,
        )
        if r4_bad.status != "BREACH" or not any(
            v.rule == "CBF_PROXY_GREEN_URL_REFUSED" for v in r4_bad.violations
        ):
            ok = False
            notes.append("FAIL CBF-4 RED did not refuse proxy-green URL")
        else:
            notes.append("OK   CBF-4 RED refused proxy-green URL for untouched worker")

        # CBF-4 GREEN: direct non-proxy target verification
        r4_good = check_cbf4_non_proxy_settlement(
            ["platform/estate/gates/cbf_barriers.py"],
            "GET https://raw.githubusercontent.com/chidionyema/idp/main/"
            'platform/estate/gates/cbf_barriers.py expect 200 contains "CBF_BILLING_CROSS_CLASS_COLLISION" within 30m',
            targets,
        )
        if r4_good.status != "SAFE":
            ok = False
            notes.append(
                f"FAIL CBF-4 GREEN rejected direct non-proxy target: {r4_good.violations}"
            )
        else:
            notes.append("OK   CBF-4 GREEN admitted direct non-proxy target probe")

        # CBF-5 RED: hardcoded personal path + model literal in new code
        r5_bad = check_cbf5_no_hardcoded_policy(
            {
                "platform/orchestrator/run.py": [
                    'HOME_DIR = "/Users/alice/Documents/code/idp"',
                    'MODEL = "deepseek-flash"',
                ]
            }
        )
        r5_rules = {v.rule for v in r5_bad.violations}
        if (
            r5_bad.status != "BREACH"
            or "CBF_HARDCODED_PERSONAL_PATH" not in r5_rules
            or "CBF_HARDCODED_MODEL_LITERAL" not in r5_rules
        ):
            ok = False
            notes.append("FAIL CBF-5 RED did not refuse hardcoded path/model literals")
        else:
            notes.append("OK   CBF-5 RED refused hardcoded path and model literals")

        # CBF-5 GREEN: config-driven code using policy/env
        r5_good = check_cbf5_no_hardcoded_policy(
            {
                "platform/orchestrator/run.py": [
                    'model = os.environ.get("ESTATE_MODEL", cfg["default_model"])',
                    'root = Path.home() / "Documents" / "code" / "idp"',
                ]
            }
        )
        if r5_good.status != "SAFE":
            ok = False
            notes.append(
                f"FAIL CBF-5 GREEN rejected config-driven code: {r5_good.violations}"
            )
        else:
            notes.append("OK   CBF-5 GREEN admitted config-driven code")

        # CBF-6 RED: single-provider SPOF + unbound phantom Cloudflare door + DOF scope drift
        r6_root = root / "cbf6_repo"
        (r6_root / "platform" / "ladder").mkdir(parents=True)
        (r6_root / "platform" / "deploy").mkdir(parents=True)
        (r6_root / "platform" / "estate-live-state").mkdir(parents=True)
        (r6_root / "catalog").mkdir(parents=True)
        (r6_root / "platform" / "estate-live-state" / "wrangler.toml").write_text(
            'name = "estate-live-state"\n[[routes]]\npattern = "live.example.test/*"\n',
            encoding="utf-8",
        )
        (r6_root / "platform" / "deploy" / "targets.json").write_text(
            json.dumps(
                {
                    "cloudflare_workers": [
                        {
                            "name": "estate-live-state",
                            "dir": "platform/estate-live-state",
                            "url": "https://live.example.test",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        (r6_root / "catalog" / "dof-registry.json").write_text(
            json.dumps(
                {"components": {"estate-doors": {"repairScope": ["bin/idp-oke-*"]}}}
            ),
            encoding="utf-8",
        )
        (r6_root / "platform" / "ladder" / "critical-lanes.json").write_text(
            json.dumps(
                {
                    "zone_default": "example.test",
                    "services": [
                        {
                            "service": "estate-doors",
                            "legs": [
                                {
                                    "name": "phantom",
                                    "provider": "cloudflare",
                                    "role": "primary",
                                    "state": "active",
                                    "url": "https://phantom.{zone}/health",
                                }
                            ],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        r6_bad = check_cbf6_zero_spof_and_route_truth(r6_root, strict_dof_scope=True)
        r6_rules = {v.rule for v in r6_bad.violations}
        if (
            r6_bad.status != "BREACH"
            or "CBF_ZERO_SPOF_SINGLE_PROVIDER" not in r6_rules
            or "CBF_ROUTE_TRUTH_UNBOUND_HOST" not in r6_rules
            or "CBF_DOF_REPAIR_SCOPE_DRIFT" not in r6_rules
        ):
            ok = False
            notes.append(
                f"FAIL CBF-6 RED did not refuse SPOF/unbound/drift: {r6_rules}"
            )
        else:
            notes.append(
                "OK   CBF-6 RED refused SPOF, unbound 525 door, and DOF scope drift"
            )

        # CBF-6 GREEN: >=2 providers, every active CF host bound by wrangler.toml, DOF scope aligned
        (r6_root / "catalog" / "dof-registry.json").write_text(
            json.dumps(
                {
                    "components": {
                        "estate-doors": {
                            "repairScope": ["platform/estate-live-state/**"]
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
        (r6_root / "platform" / "ladder" / "critical-lanes.json").write_text(
            json.dumps(
                {
                    "zone_default": "example.test",
                    "services": [
                        {
                            "service": "estate-doors",
                            "legs": [
                                {
                                    "name": "live",
                                    "provider": "cloudflare",
                                    "role": "primary",
                                    "state": "active",
                                    "url": "https://live.{zone}/health",
                                },
                                {
                                    "name": "github",
                                    "provider": "github",
                                    "role": "cross-provider",
                                    "state": "active",
                                    "url": "https://api.github.com/repos/example/idp",
                                },
                            ],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        r6_good = check_cbf6_zero_spof_and_route_truth(r6_root, strict_dof_scope=True)
        if r6_good.status != "SAFE":
            ok = False
            notes.append(
                f"FAIL CBF-6 GREEN rejected compliant topology: {r6_good.violations}"
            )
        else:
            notes.append(
                "OK   CBF-6 GREEN admitted multi-provider route-verified topology"
            )

        # CBF-7 RED: preemptive forward-invariance breach (h > 0, h_dot + gamma*h < 0),
        # stagnant Lyapunov retry, and unstable queue rho >= 1.0
        r7_bad = check_cbf7_dynamic_stability(
            host_state={
                "disk_free_mb": 2000.0,
                "disk_delta_mb_per_min": -400.0,
                "swap_used_mb": 300.0,
                "swap_delta_mb_per_min": 0.0,
                "load_1m": 3.0,
                "active_heavy_sessions": 1,
            },
            lyapunov=(10.0, 9.5, 1.0),
            queue_rates=(8.0, 8.0),
            gamma=0.5,
        )
        r7_rules = {v.rule for v in r7_bad.violations}
        if (
            r7_bad.status != "BREACH"
            or "CBF_DYNAMIC_FORWARD_INVARIANCE_BREACH" not in r7_rules
            or "CBF_LYAPUNOV_NON_CONVERGENT" not in r7_rules
            or "CBF_QUEUE_UNSTABLE_BACKPRESSURE" not in r7_rules
        ):
            ok = False
            notes.append(
                f"FAIL CBF-7 RED did not refuse dynamic/Lyapunov/queue breach: {r7_rules}"
            )
        else:
            notes.append(
                "OK   CBF-7 RED refused preemptive CBF, Lyapunov non-convergence, and queue rho>=1"
            )

        # CBF-7 GREEN: forward-invariant host, strict Lyapunov drop, stable queue rho < 1
        r7_good = check_cbf7_dynamic_stability(
            host_state={
                "disk_free_mb": 5000.0,
                "disk_delta_mb_per_min": -50.0,
                "swap_used_mb": 200.0,
                "swap_delta_mb_per_min": 10.0,
                "load_1m": 2.5,
                "active_heavy_sessions": 1,
            },
            lyapunov=(10.0, 7.0, 1.0),
            queue_rates=(4.0, 8.0),
            gamma=0.5,
        )
        if r7_good.status != "SAFE":
            ok = False
            notes.append(
                f"FAIL CBF-7 GREEN rejected stable dynamics: {r7_good.violations}"
            )
        else:
            notes.append(
                "OK   CBF-7 GREEN admitted forward-invariant, Lyapunov-convergent, rho<1 dynamics"
            )

    return ok, notes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Estate 0-Shot Control Barrier Function (CBF) gate"
    )
    parser.add_argument(
        "--optimus",
        action="store_true",
        help="Emit optimus.cbf.barriers_enforced metric",
    )
    sub = parser.add_subparsers(dest="cmd")

    p_check = sub.add_parser(
        "check", help="Evaluate all applicable barriers and print JSON or summary"
    )
    p_check.add_argument("--repo-root", type=Path, default=Path.cwd())
    p_check.add_argument("--home", type=Path, default=Path.home())
    p_check.add_argument("--accept", default="")
    p_check.add_argument("--changed-file", action="append", default=[])
    p_check.add_argument("--ceiling-pct", type=float, default=80.0)
    p_check.add_argument("--json", action="store_true")

    sub.add_parser("selftest", help="Run RED+GREEN falsifier across all 4 CBF barriers")

    args = parser.parse_args(argv)

    if args.optimus:
        ok, _ = run_selftest()
        print(f"optimus.cbf.barriers_enforced={1 if ok else 0}")
        return 0 if ok else 1

    if args.cmd == "selftest":
        ok, notes = run_selftest()
        for line in notes:
            print(line)
        return 0 if ok else 1

    if args.cmd == "check":
        repo_root: Path = args.repo_root
        home: Path = args.home
        reports: list[BarrierReport] = []

        reports.append(
            check_cbf1_billing_isolation(
                repo_root / "platform" / "llm" / "pennyd" / "providers",
                home=home,
            )
        )

        surfaces = [
            p
            for p in (
                home / ".estate" / "bin" / "beast-dispatch",
                home / ".estate" / "bin" / "estate-execute",
                repo_root / "bin" / "dsh-open",
            )
            if p.is_file()
        ]
        reports.append(
            check_cbf2_cockpit_bulkhead(
                surfaces,
                launch_agents_dir=home / "Library" / "LaunchAgents",
                launch_daemons_dir=Path("/Library/LaunchDaemons"),
            )
        )

        fcfg = load_founder_config(repo_root)
        disk_cfg = fcfg.get("disk_barrier") or {}
        log_caps = disk_cfg.get("log_caps_bytes") or {}
        sub_caps = {
            home / ".dsh" / "logs": int(log_caps.get("dsh_logs", 16 * 1024 * 1024)),
            home / ".estate" / "logs": int(
                log_caps.get("estate_logs", 64 * 1024 * 1024)
            ),
        }
        ceiling_pct = float(
            args.ceiling_pct
            if args.ceiling_pct is not None
            else disk_cfg.get("ceiling_pct", 80.0)
        )
        reports.append(
            check_cbf3_disk_quota(
                Path("/System/Volumes/Data"),
                ceiling_pct=ceiling_pct,
                min_free_mb=int(disk_cfg.get("min_free_mb", 4096)),
                subsystem_caps=sub_caps,
            )
        )

        if args.accept:
            reports.append(
                check_cbf4_non_proxy_settlement(
                    list(args.changed_file),
                    args.accept,
                    repo_root / "platform" / "deploy" / "targets.json",
                )
            )

        reports.append(check_cbf6_zero_spof_and_route_truth(repo_root))

        payload = {
            "barriers": [r.to_dict() for r in reports],
            "all_safe": all(r.status == "SAFE" for r in reports),
        }
        raw = json.dumps(payload, indent=2, sort_keys=True)
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
        if args.json:
            payload["sha256"] = digest
            print(json.dumps(payload, indent=2, sort_keys=True))
        else:
            for r in reports:
                print(
                    f"{r.barrier} {r.name:<22} status={r.status:<6} "
                    f"h={r.margin:+.2f} ({r.unit}) violations={len(r.violations)}"
                )
                for v in r.violations:
                    print(f"  - [{v.rule}] {v.target}: {v.detail}")
            print(f"cbf_digest={digest}")
        if any(r.status == "BLIND" for r in reports):
            return 2
        return 0 if all(r.status == "SAFE" for r in reports) else 1

    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
