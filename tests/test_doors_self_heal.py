"""RED->GREEN falsifiers for infra/recovery/doors.py closed-loop self-diagnosis and self-healing."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOORS_PATH = ROOT / "infra" / "recovery" / "doors.py"


def _load_doors():
    spec = importlib.util.spec_from_file_location("estate_recovery_doors", DOORS_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_doors_reads_critical_lanes_and_never_defaults_to_retired_zone() -> None:
    doors = _load_doors()
    zone, declared = doors.load_declared_doors(
        ROOT / "platform" / "ladder" / "critical-lanes.json"
    )
    assert zone == "meridianlabs.cloud"
    hosts = {d["host"] for d in declared}
    assert "llm.meridianlabs.cloud" in hosts
    assert "live.meridianlabs.cloud" in hosts
    assert "lifeboat-llm.meridianlabs.cloud" in hosts


def test_fault_tree_classifies_525_dns_tls_timeout_and_ok() -> None:
    doors = _load_doors()
    assert (
        doors.classify_fault(["104.21.86.173"], False, "HTTP 525")
        == "CF_525_UNBOUND_OR_DEAD_ORIGIN"
    )
    assert doors.classify_fault([], False, "NO RECORD") == "CF_DNS_MISSING"
    assert doors.classify_fault(["1.2.3.4"], False, "HTTP 502") == "CF_HTTP_5XX"
    assert (
        doors.classify_fault(["1.2.3.4"], False, "SSLCertVerificationError")
        == "CF_TLS_ERROR"
    )
    assert doors.classify_fault(["1.2.3.4"], False, "TimeoutError") == "CF_TIMEOUT"
    assert doors.classify_fault(["1.2.3.4"], True, "HTTP 200") == "OK"


def test_closed_loop_self_heal_dispatches_verifies_and_trips_circuit_breaker(
    tmp_path: Path,
) -> None:
    doors = _load_doors()
    sample_doors = [
        {
            "door": "submit",
            "host": "submit.example.test",
            "url": "https://submit.example.test/health",
            "service": "estate-doors",
            "state": "active",
            "workflow": "estate-live-state-release.yml",
        }
    ]
    rows = doors.probe(
        sample_doors,
        resolver=lambda _h: ["104.21.86.173"],
        prober=lambda _u: (False, "HTTP 525"),
    )
    assert rows[0]["fault_class"] == "CF_525_UNBOUND_OR_DEAD_ORIGIN"

    breaker = doors.SelfHealBreaker(
        tmp_path / "breaker.json", window_s=1800, max_attempts=2
    )
    dispatched: list[str] = []

    def fake_dispatch(wf: str) -> tuple[bool, str]:
        dispatched.append(wf)
        return True, "run-queued"

    # Attempt 1: heal succeeds on post-probe verification
    a1 = doors.heal_down_doors(
        rows,
        breaker,
        dispatcher=fake_dispatch,
        verify_prober=lambda _u: (True, "HTTP 200"),
        now=1000.0,
    )
    assert a1[0]["status"] == "HEALED"
    assert a1[0]["post_probe_ok"] is True

    # Attempt 2: allowed within budget, still pending
    a2 = doors.heal_down_doors(
        rows,
        breaker,
        dispatcher=fake_dispatch,
        verify_prober=lambda _u: (False, "HTTP 525"),
        now=1100.0,
    )
    assert a2[0]["status"] == "DISPATCHED_VERIFY_PENDING"

    # Attempt 3 inside 30m window: circuit breaker MUST trip (0 additional dispatches!)
    a3 = doors.heal_down_doors(
        rows,
        breaker,
        dispatcher=fake_dispatch,
        verify_prober=lambda _u: (False, "HTTP 525"),
        now=1200.0,
    )
    assert a3[0]["status"] == "CIRCUIT_OPEN"
    assert len(dispatched) == 2

    # Persisted breaker JSON is readable and valid
    saved = json.loads((tmp_path / "breaker.json").read_text(encoding="utf-8"))
    assert len(saved["estate-live-state-release.yml"]) == 2
