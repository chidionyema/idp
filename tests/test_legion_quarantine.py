"""idp#8976: a route that answers its probe but fails real missions is held out of admission.

Run 46650842383 (2026-12-01): openrouter nvidia/nemotron-3.5-lightning:free was FIT, admitted,
ran 15 s and changed nothing (launcher_refusals=1, files_changed=0). The fitness probe is a single
forced tool call; it cannot see that. catalog/legion-quarantine.json records the measured class
with its evidence and an expiry, and bin/legion-admit's fitness_filter refuses the route by name
so the next eligible route is chosen.
"""

from __future__ import annotations

import calendar
import importlib.machinery
import importlib.util
import json
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "catalog" / "legion-quarantine.json"


def _admit():
    loader = importlib.machinery.SourceFileLoader(
        "legion_admit_q", str(ROOT / "bin" / "legion-admit")
    )
    spec = importlib.util.spec_from_loader("legion_admit_q", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _fit(ledger: Path, provider: str, model: str, mod) -> None:
    ledger.mkdir(exist_ok=True)
    (ledger / f"{provider}.json").write_text(
        json.dumps(
            {
                "schema": "estate.lane-fitness.v1",
                "provider": provider,
                "model": model,
                "context_window": min(65536, mod.LAUNCH_CONTEXT_CAP),
                "max_tokens": mod.LAUNCH_MAX_TOKENS,
                "verdict": "FIT",
                "expires_at": "2099-01-01T00:00:00Z",
            }
        )
    )


def test_a_quarantined_route_is_refused_by_name_and_the_next_fit_route_is_kept(
    tmp_path,
):
    mod = _admit()
    now = calendar.timegm(time.strptime("2026-12-02T00:00:00Z", "%Y-%m-%dT%H:%M:%SZ"))
    nemo = {
        "provider": "openrouter",
        "model": "nvidia/nemotron-3.5-lightning:free",
        "context": 65536,
    }
    other = {"provider": "zai", "model": "glm-5.3-flash", "context": 65536}
    ledger = tmp_path / "fitness"
    _fit(ledger, nemo["provider"], nemo["model"], mod)
    (ledger / "zai.json").write_text(
        (ledger / "openrouter.json")
        .read_text()
        .replace("openrouter", "zai")
        .replace("nvidia/nemotron-3.5-lightning:free", "glm-5.3-flash")
    )
    kept, refused = mod.fitness_filter([nemo, other], ledger, now)
    assert [r["model"] for r in kept] == ["glm-5.3-flash"]
    assert refused == [
        {
            "provider": "openrouter",
            "model": nemo["model"],
            "verdict": "quarantined:AGENT_EMPTY_PATCH",
        }
    ]


def test_an_expired_entry_lets_the_route_re_enter_through_its_probe(tmp_path):
    mod = _admit()
    after = calendar.timegm(time.strptime("2026-12-16T00:00:00Z", "%Y-%m-%dT%H:%M:%SZ"))
    assert (
        mod.quarantined("openrouter", "nvidia/nemotron-3.5-lightning:free", after)
        is None
    )


def test_every_entry_carries_its_class_evidence_and_an_expiry_within_30_days():
    data = json.loads(CATALOG.read_text())
    assert data["schema"] == "estate.legion-quarantine.v1"
    for e in data["entries"]:
        assert e["class"] and e["evidence"], e
        measured = calendar.timegm(
            time.strptime(e["measured_at"], "%Y-%m-%dT%H:%M:%SZ")
        )
        until = calendar.timegm(time.strptime(e["expires_at"], "%Y-%m-%dT%H:%M:%SZ"))
        assert 0 < until - measured <= 30 * 86400, (
            "quarantine is a hold with a re-entry date, never a ban"
        )


def test_an_unreadable_catalog_fails_closed(tmp_path):
    mod = _admit()
    bad = tmp_path / "q.json"
    bad.write_text("{not json")
    assert mod.quarantined("openrouter", "x", 0.0, bad) == "CATALOG_INVALID"
    assert mod.quarantined("openrouter", "x", 0.0, tmp_path / "missing") == "CATALOG_INVALID"
    bad.write_text(json.dumps({"schema": "estate.legion-quarantine.v1", "entries": [None]}))
    assert mod.quarantined("openrouter", "x", 0.0, bad) == "CATALOG_INVALID"
