"""Evidence-preserving integration of source graph and runtime observations."""

from __future__ import annotations
import argparse
import json
from pathlib import Path
from datetime import datetime, timezone


def assess(atlas: dict, observations: dict) -> dict:
    if atlas.get("schema_version") != 1 or observations.get("schema_version") != 1:
        raise ValueError("Unsupported input schema")
    probes = observations.get("probes", [])
    by_name = {p["name"]: p for p in probes}
    cloud = by_name.get("cloud-liveliness")
    local = by_name.get("laptop-front")
    slots = [by_name.get("laptop-slot-4001"), by_name.get("laptop-slot-4002")]

    def state(p):
        return p.get("status") if p else "not_observed"

    findings = []

    def add(code, severity, claim, evidence, caveat):
        findings.append(
            {
                "id": code,
                "severity": severity,
                "claim": claim,
                "evidence": evidence,
                "limitation": caveat,
            }
        )

    if cloud:
        add(
            "cloud-health",
            "ok" if state(cloud) == "healthy" else "warning",
            "Cloud liveliness probe " + state(cloud),
            ["probe:cloud-liveliness"],
            "Liveliness is not authenticated model completion or deployment health",
        )
    if local:
        add(
            "laptop-front-health",
            "ok" if state(local) == "healthy" else "warning",
            "Laptop front liveliness probe " + state(local),
            ["probe:laptop-front"],
            "Probe is observed only from collector host",
        )
    if (
        local
        and all(slots)
        and state(local) != "healthy"
        and any(state(s) == "healthy" for s in slots)
    ):
        add(
            "front-path-anomaly",
            "warning",
            "Local backend healthy while front probe fails",
            ["probe:laptop-front", "probe:laptop-slot-4001", "probe:laptop-slot-4002"],
            "Could be proxy routing, host binding, authentication or transient probe timing",
        )
    gh = observations.get("github", {})
    runs = gh.get("runs", [])
    failures = [r for r in runs if r.get("conclusion") == "failure"]
    if failures:
        add(
            "ci-failures",
            "warning",
            f"{len(failures)} recent GitHub workflow failures",
            [f"github-run:{r['id']}" for r in failures],
            "A workflow failure does not establish a router outage or causal PR",
        )
    return {
        "schema_version": 1,
        "kind": "estate-atlas-report",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source": {
            "repository": atlas.get("repository"),
            "node_count": len(atlas.get("nodes", [])),
            "edge_count": len(atlas.get("edges", [])),
            "warnings": atlas.get("warnings", []),
        },
        "observations": observations,
        "findings": findings,
        "verdict": "unconfirmed",
        "verdict_reason": "Liveliness and CI snapshots cannot establish end-to-end service availability or root cause",
        "next_checks": [
            "Authenticated minimal completion against cloud and local router",
            "Compare deployed revision and config hash to source revision",
            "Correlate failing trace IDs and first-failure time with deployment timeline",
        ],
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--atlas", type=Path, required=True)
    p.add_argument("--observations", type=Path, required=True)
    p.add_argument("--out", type=Path, default=Path("report.json"))
    a = p.parse_args()
    result = assess(
        json.loads(a.atlas.read_text()), json.loads(a.observations.read_text())
    )
    a.out.write_text(json.dumps(result, indent=2) + "\n")
    print(
        f"Wrote {a.out}: {len(result['findings'])} findings; verdict={result['verdict']}"
    )


if __name__ == "__main__":
    main()
