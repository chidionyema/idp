"""One-command, fail-safe source + observation + report generation."""

from __future__ import annotations
import argparse
import json
from pathlib import Path
from .build import build
from .operations import collect
from .report import assess


def write(path: Path, obj: dict):
    path.write_text(
        json.dumps(obj, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--repo", type=Path, required=True)
    p.add_argument("--out-dir", type=Path, default=Path("output"))
    p.add_argument("--github-repo", default="chidionyema/idp")
    p.add_argument(
        "--offline", action="store_true", help="No network probes or GitHub calls"
    )
    p.add_argument("--timeout", type=float, default=4)
    a = p.parse_args()
    a.out_dir.mkdir(parents=True, exist_ok=True)
    atlas = build(a.repo)
    write(a.out_dir / "atlas.json", atlas)
    if a.offline:
        observations = {
            "schema_version": 1,
            "kind": "estate-atlas-observations",
            "probes": [],
            "github": {"status": "not_requested", "runs": []},
            "limitations": ["Offline mode; no runtime observations"],
        }
    else:
        observations = collect(a.github_repo, timeout=a.timeout)
    write(a.out_dir / "observations.json", observations)
    report = assess(atlas, observations)
    write(a.out_dir / "report.json", report)
    print(
        f"Atlas: {len(atlas['nodes'])} nodes, {len(atlas['edges'])} edges, {len(atlas['warnings'])} warnings"
    )
    print(
        f"Observations: {len(observations['probes'])} probes; {len(report['findings'])} findings; verdict={report['verdict']}"
    )
    print(f"Files: {a.out_dir.resolve()}")


if __name__ == "__main__":
    main()
