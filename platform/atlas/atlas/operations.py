"""Read-only operational evidence collection; failures are reported, not hidden."""

from __future__ import annotations
import argparse
import datetime as dt
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_ENDPOINTS = {
    "cloud-liveliness": "https://llm.mumchimp.com/health/liveliness",
    "laptop-front": "http://127.0.0.1:4000/health/liveliness",
    "laptop-slot-4001": "http://127.0.0.1:4001/health/liveliness",
    "laptop-slot-4002": "http://127.0.0.1:4002/health/liveliness",
}


def timestamp():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def probe(name: str, url: str, timeout: float = 4.0) -> dict:
    result = {"name": name, "url": url, "observed_at": timestamp(), "status": "unknown"}
    try:
        with urllib.request.urlopen(  # noqa: S310 - the URL is an http(s) endpoint of the estate's own configuration
            urllib.request.Request(url, headers={"User-Agent": "estate-atlas/1"}),  # noqa: S310 - the URL is an http(s) endpoint of the estate's own configuration
            timeout=timeout,
        ) as response:
            result.update(
                http_status=response.status,
                status="healthy" if response.status == 200 else "degraded",
            )
    except urllib.error.HTTPError as exc:
        result.update(http_status=exc.code, status="degraded", error=f"HTTP {exc.code}")
    except Exception as exc:
        result.update(
            status="unreachable", error=f"{type(exc).__name__}: {str(exc)[:250]}"
        )
    return result


def github_runs(repo: str, token: str | None = None, timeout: float = 8.0) -> dict:
    url = f"https://api.github.com/repos/{repo}/actions/runs?per_page=30"
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "estate-atlas/1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with urllib.request.urlopen(  # noqa: S310 - the URL is an http(s) endpoint of the estate's own configuration
            urllib.request.Request(url, headers=headers),  # noqa: S310 - the URL is an http(s) endpoint of the estate's own configuration
            timeout=timeout,  # noqa: S310 - the URL is an http(s) endpoint of the estate's own configuration
        ) as response:
            data = json.load(response)
        runs = [
            {
                "id": x["id"],
                "name": x["name"],
                "status": x["status"],
                "conclusion": x.get("conclusion"),
                "created_at": x["created_at"],
                "url": x["html_url"],
                "head_sha": x.get("head_sha"),
            }
            for x in data.get("workflow_runs", [])
        ]
        return {
            "status": "observed",
            "observed_at": timestamp(),
            "runs": runs,
            "source": url,
        }
    except Exception as exc:
        return {
            "status": "unavailable",
            "observed_at": timestamp(),
            "error": f"{type(exc).__name__}: {str(exc)[:250]}",
            "source": url,
            "runs": [],
        }


def collect(
    repo: str = "chidionyema/idp",
    *,
    endpoints: dict | None = None,
    include_github: bool = True,
    timeout: float = 4.0,
) -> dict:
    probes = [
        probe(k, v, timeout)
        for k, v in (DEFAULT_ENDPOINTS if endpoints is None else endpoints).items()
    ]
    return {
        "schema_version": 1,
        "kind": "estate-atlas-observations",
        "collected_at": timestamp(),
        "probes": probes,
        "github": github_runs(repo, os.environ.get("GITHUB_TOKEN"))
        if include_github
        else {"status": "not_requested", "runs": []},
        "limitations": [
            "Probes observe this machine/network only",
            "HTTP 200 liveliness is not authenticated model completion",
            "GitHub workflow failure does not establish router failure",
            "Observations are snapshots, not streaming telemetry",
        ],
    }


def main():
    p = argparse.ArgumentParser(
        description="Collect read-only router health and CI evidence"
    )
    p.add_argument("--out", type=Path, default=Path("observations.json"))
    p.add_argument("--github-repo", default="chidionyema/idp")
    p.add_argument("--no-github", action="store_true")
    p.add_argument("--timeout", type=float, default=4)
    p.add_argument(
        "--endpoint",
        action="append",
        default=[],
        metavar="NAME=URL",
        help="Override default probes with explicit endpoint list",
    )
    a = p.parse_args()
    endpoints = dict(x.split("=", 1) for x in a.endpoint) if a.endpoint else None
    data = collect(
        a.github_repo,
        endpoints=endpoints,
        include_github=not a.no_github,
        timeout=a.timeout,
    )
    a.out.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(
        f"Wrote {a.out}: {len(data['probes'])} probes, {len(data['github']['runs'])} workflow runs"
    )


if __name__ == "__main__":
    main()
