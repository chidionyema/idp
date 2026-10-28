#!/usr/bin/env python3
"""Generate a deterministic, source-grounded graph from an estate checkout.

No runtime calls, credentials, deployments, or repository mutations.
Usage: python -m atlas.build --repo /path/to/idp --out ./atlas.json
"""

from __future__ import annotations
import argparse
import ast
import hashlib
import json
import re
from pathlib import Path

COMPONENTS = {
    "router-front": ["platform/llm/front.py", "platform/llm/watchdog.py"],
    "router-policy": [
        "platform/llm/route_table.py",
        "platform/llm/lane_registry.py",
        "platform/llm/router_catalog.py",
        "platform/llm/routing-matrix.yaml",
    ],
    "efficiency": [
        "platform/llm/efficiency_gateway.py",
        "platform/llm/request_ceiling.py",
        "platform/llm/active_memory.py",
    ],
    "artifact-tier": [
        "platform/llm/artifact_tier.py",
        "platform/llm/artifact-tier.yaml",
    ],
    "router-deployment": [
        "platform/llm/litellm.yaml",
        "platform/llm/config.base.yaml",
        "platform/llm/httproute.yaml",
        "platform/llm/ollama.yaml",
    ],
    "router-operations": [
        "bin/litellm-local",
        "bin/estate-runtime-sync",
        "bin/router-drift-check",
        "platform/estate/libexec/router-doctor.py",
    ],
}
ALLOWED_SUFFIXES = {".py", ".yaml", ".yml", ".sh", ""}
IMPORT_RE = re.compile(r"(?:^|\n)\s*(?:from\s+([\w.]+)\s+import|import\s+([\w., ]+))")


def digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def parse_python(source: str) -> tuple[list[dict], list[str]]:
    symbols, imports = [], []
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return symbols, imports
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            symbols.append(
                {
                    "name": node.name,
                    "kind": "class" if isinstance(node, ast.ClassDef) else "function",
                    "line": node.lineno,
                    "end_line": node.end_lineno,
                }
            )
        elif isinstance(node, ast.Import):
            imports.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imports.append(node.module)
    return sorted(symbols, key=lambda x: (x["line"], x["name"])), sorted(set(imports))


def build(repo: Path) -> dict:
    repo = repo.resolve(strict=True)
    nodes, edges, warnings = [], [], []
    paths = sorted({p for group in COMPONENTS.values() for p in group})
    for group, members in COMPONENTS.items():
        nodes.append(
            {
                "id": f"component:{group}",
                "kind": "component",
                "label": group,
                "evidence": [
                    {"type": "manifest", "value": "atlas/build.py:COMPONENTS"}
                ],
            }
        )
        for path in members:
            edges.append(
                {
                    "from": f"component:{group}",
                    "to": f"file:{path}",
                    "kind": "contains",
                    "evidence": [
                        {"type": "manifest", "value": "atlas/build.py:COMPONENTS"}
                    ],
                }
            )
    for rel in paths:
        path = repo / rel
        if (
            not path.is_file()
            or path.is_symlink()
            or path.resolve().is_relative_to(repo) is False
        ):
            warnings.append({"path": rel, "reason": "missing or unsafe source"})
            continue
        if path.suffix not in ALLOWED_SUFFIXES:
            warnings.append({"path": rel, "reason": "unsupported suffix"})
            continue
        raw = path.read_bytes()
        if len(raw) > 2_000_000:
            warnings.append({"path": rel, "reason": "oversized source"})
            continue
        source = raw.decode("utf-8", errors="replace")
        symbols, imports = parse_python(source) if path.suffix == ".py" else ([], [])
        nodes.append(
            {
                "id": f"file:{rel}",
                "kind": "file",
                "label": rel,
                "sha256": digest(raw),
                "lines": source.count("\n") + (not source.endswith("\n")),
                "symbols": symbols,
                "evidence": [
                    {"type": "source", "path": rel, "line": 1, "sha256": digest(raw)}
                ],
            }
        )
        for symbol in symbols:
            sid = f"symbol:{rel}:{symbol['line']}:{symbol['name']}"
            nodes.append(
                {
                    "id": sid,
                    "kind": symbol["kind"],
                    "label": symbol["name"],
                    "evidence": [
                        {
                            "type": "source",
                            "path": rel,
                            "line": symbol["line"],
                            "end_line": symbol["end_line"],
                            "sha256": digest(raw),
                        }
                    ],
                }
            )
            edges.append(
                {
                    "from": f"file:{rel}",
                    "to": sid,
                    "kind": "defines",
                    "evidence": [
                        {"type": "source", "path": rel, "line": symbol["line"]}
                    ],
                }
            )
        for imp in imports:
            candidate = "platform/llm/" + imp.rsplit(".", 1)[-1] + ".py"
            if candidate in paths and candidate != rel:
                edges.append(
                    {
                        "from": f"file:{rel}",
                        "to": f"file:{candidate}",
                        "kind": "imports-candidate",
                        "evidence": [
                            {"type": "source", "path": rel, "sha256": digest(raw)}
                        ],
                        "confidence": "static-heuristic",
                    }
                )
    ids = {n["id"] for n in nodes}
    edges = [e for e in edges if e["from"] in ids and e["to"] in ids]
    return {
        "schema_version": 1,
        "scope": "static-source-only",
        "repository": str(repo),
        "nodes": sorted(nodes, key=lambda n: n["id"]),
        "edges": sorted(edges, key=lambda e: (e["from"], e["to"], e["kind"])),
        "warnings": warnings,
        "limitations": [
            "No live health or deployed revision verification",
            "Component ownership is an explicit seed manifest, not inferred truth",
            "Import candidates are heuristic, not runtime call edges",
            "No inferred execution order or unverified failover arrows",
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=Path("atlas.json"))
    args = parser.parse_args()
    output = build(args.repo)
    args.out.write_text(
        json.dumps(output, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(
        f"Wrote {args.out}: {len(output['nodes'])} nodes, {len(output['edges'])} edges, {len(output['warnings'])} warnings"
    )


if __name__ == "__main__":
    main()
