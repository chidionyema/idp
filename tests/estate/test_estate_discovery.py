"""Falsifier for bin/estate-discovery: it must reject a ledger that lies and accept one that does not."""

import importlib.machinery
import importlib.util
import pathlib

P = pathlib.Path(__file__).resolve().parents[2] / "bin" / "estate-discovery"
loader = importlib.machinery.SourceFileLoader("estate_discovery", str(P))
spec = importlib.util.spec_from_loader("estate_discovery", loader)
ed = importlib.util.module_from_spec(spec)
loader.exec_module(ed)


def test_operational_with_failing_probe_is_contradicted():
    ans, _ = ed.run_probe({"path_exists": "/nonexistent/estate-discovery-falsifier"})
    assert ed.judge("OPERATIONAL", ans) == "CONTRADICTED"


def test_operational_with_no_probe_is_a_claim_without_proof():
    assert ed.judge("OPERATIONAL", None) == "CLAIM-NO-PROBE"


def test_declared_missing_but_answering_is_contradicted():
    ans, _ = ed.run_probe({"path_exists": "/"})
    assert ed.judge("DECLARED-NOT-FOUND", ans) == "CONTRADICTED"


def test_good_cases_pass():
    ans, _ = ed.run_probe({"path_exists": "/"})
    assert ed.judge("OPERATIONAL", ans) == "OK"
    assert ed.judge("RETIRED", None) == "UNPROBED-OK"


def test_unrunnable_probe_is_a_failed_probe_not_a_pass():
    ans, _ = ed.run_probe({"argv": ["/nonexistent/binary"]})
    assert ans is False


def test_uncontrollable_resource_cannot_be_mobilised_even_if_flagged_true():
    assert ed.judge("UNCONTROLLABLE", None, mobilisable=True) == "CONTRADICTED"
    assert ed.judge("RETIRED", None, mobilisable=True) == "CONTRADICTED"
    assert ed.judge("UNCONTROLLABLE", None, mobilisable=False) == "UNPROBED-OK"


def test_mobilisable_topology_admits_only_probed_operational_resources(monkeypatch):
    monkeypatch.setattr(ed, "run_probe", lambda probe: (True, "http=200") if "http" in probe else (None, "no-probe"))
    ledger = {
        "schema_version": 2,
        "resources": [
            {
                "id": "good-edge",
                "kind": "edge",
                "resource_class": "models",
                "mobilisable": True,
                "authority_scope": "scoped",
                "actuator": "edge",
                "status": "OPERATIONAL",
                "probe": {"http": "https://example.invalid/health"},
            },
            {
                "id": "unprobed-browser",
                "kind": "browser",
                "resource_class": "browsers",
                "mobilisable": True,
                "authority_scope": "scoped",
                "actuator": "playwright",
                "status": "BUILT-UNPROBED",
                "probe": {"none": "not probed"},
            },
            {
                "id": "opaque-web",
                "kind": "web-session",
                "resource_class": "web-agents",
                "mobilisable": False,
                "authority_scope": "REFUSED",
                "actuator": "none",
                "status": "UNCONTROLLABLE",
                "probe": {"none": "opaque"},
            },
            {
                "id": "lying-opaque",
                "kind": "web-session",
                "resource_class": "web-agents",
                "mobilisable": True,
                "authority_scope": "REFUSED",
                "actuator": "none",
                "status": "UNCONTROLLABLE",
                "probe": {"none": "opaque"},
            },
        ],
    }
    topo = ed.discover_topology(ledger)
    assert [r["id"] for r in topo["mobilisable"]] == ["good-edge"]
    assert topo["mobilisable_count"] == 1
    assert topo["contradicted_count"] == 1
    by_id = {r["id"]: r for r in topo["resources"]}
    assert by_id["unprobed-browser"]["effective_mobilisable"] is False
    assert by_id["opaque-web"]["effective_mobilisable"] is False
    assert by_id["lying-opaque"]["verdict"] == "CONTRADICTED"
    assert by_id["lying-opaque"]["effective_mobilisable"] is False


def test_relative_repo_path_probe_resolves_against_repo_root():
    ans, detail = ed.run_probe({"path_exists": "catalog/estate-resources.json"})
    assert ans is True, detail


def test_source_proxies_cannot_be_counted_as_mobilisable_capacity(monkeypatch):
    monkeypatch.setattr(ed, "run_probe", lambda probe: (True, "fixture answered"))
    probes = [
        {"path_exists": "/"},
        {"http": "https://raw.githubusercontent.com/example/repo/main/workflow.yml"},
        {"argv": ["gh", "api", "repos/example/repo/git/ref/heads/main"]},
    ]
    ledger = {
        "schema_version": 2,
        "resources": [
            {"id": str(i), "status": "OPERATIONAL", "mobilisable": True, "probe": p}
            for i, p in enumerate(probes)
        ],
    }
    result = ed.discover_topology(ledger)
    assert result["mobilisable_count"] == 0
    assert result["contradicted_count"] == len(probes)
    for row in result["resources"]:
        assert row["probe_grade"] == "SOURCE_ONLY"
        assert row["fitness_certificate"] == "NOT_ESTABLISHED_BY_DISCOVERY"


def test_health_is_discovery_evidence_not_a_fitness_certificate(monkeypatch):
    monkeypatch.setattr(ed, "run_probe", lambda probe: (True, "http=200"))
    topo = ed.discover_topology({"resources": [{
        "id": "edge", "status": "OPERATIONAL", "mobilisable": True,
        "probe": {"http": "https://example.invalid/health"},
    }]})
    assert topo["mobilisable_count"] == 1
    assert topo["resources"][0]["probe_grade"] == "REACHABILITY_ONLY"
    assert topo["resources"][0]["fitness_certificate"] == "NOT_ESTABLISHED_BY_DISCOVERY"


def test_receipt_integrity_freshness_and_coverage():
    import hashlib
    import json

    raw = json.dumps({"resources": [{"id": "a"}, {"id": "b"}]}).encode()
    lines = ["a\tdeclared=OPERATIONAL\thttp=200\tOK", "b\tdeclared=RETIRED\tno-probe\tUNPROBED-OK"]

    def receipt(rows=lines, at=100):
        return {
            "at": at,
            "ledger_sha256": hashlib.sha256(raw).hexdigest(),
            "receipt_sha256": hashlib.sha256(("\n".join(rows) + "\n").encode()).hexdigest(),
            "clean": True,
            "total_resources": 2,
            "lines": rows,
        }

    assert ed.validate_discovery_receipt(receipt(), raw, 110, 20)
    assert not ed.validate_discovery_receipt(receipt(at=111), raw, 110, 20)
    assert not ed.validate_discovery_receipt(receipt(at=80), raw, 110, 20)
    assert not ed.validate_discovery_receipt(receipt(), raw + b" ", 110, 20)
    assert not ed.validate_discovery_receipt(receipt(lines[:1]), raw, 110, 20)
    assert not ed.validate_discovery_receipt(receipt([lines[0], lines[0]]), raw, 110, 20)
    assert not ed.validate_discovery_receipt(receipt([lines[0], "b\tCONTRADICTED"]), raw, 110, 20)
    tampered = receipt()
    tampered["receipt_sha256"] = "0" * 64
    assert not ed.validate_discovery_receipt(tampered, raw, 110, 20)
    assert not ed.validate_discovery_receipt({}, raw, 110, 20)
