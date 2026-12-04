#!/usr/bin/env python3
"""Render the one estate workflow (AGENTS.md) into what each harness loads, and check for drift.

WHY. 2026-10-29 audit: three tracked AGENTS.md copies had three checksums, and a sampled pi session
saw a generated capability index, not the workflow. One workflow only exists if every harness
carries the same text. This renders the canonical file verbatim into each harness's instruction
path, stamped with its sha256, and `check` fails on any copy that is missing or stale.

2026-12-03 Anti-Stasis P13: duplicate local OpenCode plugins declaring the same `id` (e.g.
`estate-zero-worktree.js` alongside `zero-worktree/index.ts`, both declaring
`id: "estate.zero-worktree"`) broke OpenCode's `/plugins` loader (AGENTS.md Section 6).
`plugins-check` fails closed on duplicate IDs, legacy V1 plugins missing `export default`,
missing plugin IDs, or occupied deprecated `plugin/` directory; `plugins-reconcile`
quarantines duplicates non-destructively with SHA-256 receipts (dry-run by default).

    render.py render --source AGENTS.md --home ~          # write every harness copy
    render.py check  --source AGENTS.md --home ~          # exit 1 on MISSING or DRIFT
    render.py plugins-check --home ~                      # exit 1 on duplicate/broken plugins
    render.py plugins-reconcile --home ~ [--apply]        # quarantine duplicate plugin IDs
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
from dataclasses import asdict, dataclass
from pathlib import Path

# harness -> instruction file, relative to the home directory. claude/codex/opencode use their
# documented global-instruction paths; pi and kimi paths are declared here and must be confirmed
# against each harness before the installer relies on them (see README.md).
HARNESSES = {
    "claude-code": ".claude/CLAUDE.md",
    "pi": ".pi/AGENTS.md",
    "codex": ".codex/AGENTS.md",
    "kimi": ".kimi/AGENTS.md",
    "opencode": ".config/opencode/AGENTS.md",
}
MARKER = "<!-- estate-workflow sha256={digest} harness={name} source=AGENTS.md -->"

PLUGIN_EXTENSIONS = {".js", ".mjs", ".ts"}
_ID_RE = re.compile(r"""\bid\s*:\s*["']([^"']+)["']""")
_DEFAULT_EXPORT_RE = re.compile(r"""\bexport\s+default\b""")
_EXTERNAL_OPENCODE_IMPORT_RE = re.compile(r"""from\s+["']@opencode/plugin["']""")


@dataclass(frozen=True)
class PluginEntry:
    plugin_id: str | None
    entrypoint: str
    root_path: str
    kind: str  # "file" | "dir"
    in_legacy_dir: bool
    has_default_export: bool
    uses_opencode_plugin_pkg: bool
    sha256: str
    mtime: float


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def rendered(name: str, text: str) -> str:
    return MARKER.format(digest=digest(text), name=name) + "\n" + text


def status(name: str, text: str, home: Path) -> tuple[str, Path]:
    path = home / HARNESSES[name]
    if not path.is_file():
        return "MISSING", path
    return ("OK" if path.read_text() == rendered(name, text) else "DRIFT"), path


def discover_opencode_plugins(home: Path) -> list[PluginEntry]:
    """Discover active OpenCode plugins under ~/.config/opencode/{plugins,plugin}."""
    config_root = home / ".config" / "opencode"
    entries: list[PluginEntry] = []
    for sub in ("plugins", "plugin"):
        base = config_root / sub
        if not base.is_dir():
            continue
        for child in sorted(base.iterdir(), key=lambda p: p.name):
            if child.name.startswith("."):
                continue
            entrypoint: Path | None = None
            kind = "file"
            if child.is_file() and child.suffix in PLUGIN_EXTENSIONS:
                entrypoint = child
                kind = "file"
            elif child.is_dir():
                for idx_name in ("index.js", "index.mjs", "index.ts"):
                    cand = child / idx_name
                    if cand.is_file():
                        entrypoint = cand
                        kind = "dir"
                        break
            if entrypoint is None:
                continue
            src = entrypoint.read_text(encoding="utf-8", errors="replace")
            match = _ID_RE.search(src)
            plugin_id = match.group(1).strip() if match else None
            has_default = bool(_DEFAULT_EXPORT_RE.search(src))
            uses_pkg = bool(_EXTERNAL_OPENCODE_IMPORT_RE.search(src))
            entries.append(
                PluginEntry(
                    plugin_id=plugin_id,
                    entrypoint=str(entrypoint),
                    root_path=str(child),
                    kind=kind,
                    in_legacy_dir=(sub == "plugin"),
                    has_default_export=has_default,
                    uses_opencode_plugin_pkg=uses_pkg,
                    sha256=file_sha256(entrypoint),
                    mtime=entrypoint.stat().st_mtime,
                )
            )
    return entries


def _plugin_priority(entry: PluginEntry) -> tuple[int, int, int, int, float, str]:
    """Higher tuple wins as the single canonical plugin when two share an ID."""
    in_canonical_dir = 0 if entry.in_legacy_dir else 1
    has_default = 1 if entry.has_default_export else 0
    zero_ext_pkg = 0 if entry.uses_opencode_plugin_pkg else 1
    is_js_file = (
        1
        if (entry.kind == "file" and entry.entrypoint.endswith((".js", ".mjs")))
        else 0
    )
    return (
        in_canonical_dir,
        has_default,
        zero_ext_pkg,
        is_js_file,
        entry.mtime,
        entry.entrypoint,
    )


def audit_opencode_plugins(home: Path) -> dict[str, object]:
    """Fail-closed audit of local OpenCode plugins (one writer per ID, valid V2 shape)."""
    entries = discover_opencode_plugins(home)
    by_id: dict[str, list[PluginEntry]] = {}
    findings: list[dict[str, object]] = []

    for entry in entries:
        if entry.in_legacy_dir:
            findings.append(
                {
                    "code": "LEGACY_PLUGIN_DIR_OCCUPIED",
                    "plugin_id": entry.plugin_id,
                    "path": entry.root_path,
                    "entrypoint": entry.entrypoint,
                    "sha256": entry.sha256,
                }
            )
        if not entry.has_default_export:
            findings.append(
                {
                    "code": "MISSING_DEFAULT_EXPORT",
                    "plugin_id": entry.plugin_id,
                    "path": entry.root_path,
                    "entrypoint": entry.entrypoint,
                    "sha256": entry.sha256,
                }
            )
        if not entry.plugin_id:
            findings.append(
                {
                    "code": "MISSING_PLUGIN_ID",
                    "plugin_id": None,
                    "path": entry.root_path,
                    "entrypoint": entry.entrypoint,
                    "sha256": entry.sha256,
                }
            )
        else:
            by_id.setdefault(entry.plugin_id, []).append(entry)

    duplicates: dict[str, dict[str, object]] = {}
    for pid, group in sorted(by_id.items()):
        if len(group) > 1:
            ranked = sorted(group, key=_plugin_priority, reverse=True)
            keep = ranked[0]
            quarantine = ranked[1:]
            duplicates[pid] = {
                "keep": asdict(keep),
                "quarantine": [asdict(item) for item in quarantine],
            }
            findings.append(
                {
                    "code": "DUPLICATE_PLUGIN_ID",
                    "plugin_id": pid,
                    "keep": keep.root_path,
                    "duplicates": [item.root_path for item in quarantine],
                }
            )

    return {
        "ok": len(findings) == 0,
        "plugin_count": len(entries),
        "unique_ids": sorted(by_id.keys()),
        "duplicates": duplicates,
        "findings": findings,
        "plugins": [asdict(e) for e in entries],
    }


def reconcile_opencode_plugins(home: Path, *, apply: bool = False) -> dict[str, object]:
    """Quarantine duplicate/legacy colliding plugins without overwriting or deleting."""
    audit = audit_opencode_plugins(home)
    quarantine_root = home / ".config" / "opencode" / "plugin.quarantine"
    actions: list[dict[str, object]] = []

    for pid, dup in sorted(audit["duplicates"].items()):
        for item in dup["quarantine"]:
            src = Path(item["root_path"])
            dest = quarantine_root / f"{src.name}.{item['sha256'][:12]}"
            status_label = "DRY_RUN"
            if apply:
                quarantine_root.mkdir(parents=True, exist_ok=True)
                if dest.exists():
                    status_label = "SKIPPED_EXISTS"
                elif src.exists():
                    shutil.move(str(src), str(dest))
                    status_label = "QUARANTINED"
                else:
                    status_label = "MISSING_SOURCE"
            actions.append(
                {
                    "plugin_id": pid,
                    "action": status_label,
                    "from": str(src),
                    "to": str(dest),
                    "sha256": item["sha256"],
                }
            )

    post = audit_opencode_plugins(home) if apply else audit
    return {
        "applied": apply,
        "ok": post["ok"],
        "actions": actions,
        "post_audit": post,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "action",
        choices=["render", "check", "plugins-check", "plugins-reconcile"],
    )
    ap.add_argument(
        "--source", type=Path, help="Path to canonical AGENTS.md (for render/check)"
    )
    ap.add_argument("--home", required=True, type=Path)
    ap.add_argument(
        "--apply",
        action="store_true",
        help="Apply quarantine moves during plugins-reconcile (default: dry-run)",
    )
    ap.add_argument(
        "--json", action="store_true", dest="as_json", help="Emit JSON output"
    )
    args = ap.parse_args(argv)

    if args.action in ("render", "check"):
        if args.source is None:
            ap.error("--source is required for render/check")
        text = args.source.read_text()
        bad = 0
        for name in HARNESSES:
            if args.action == "render":
                path = args.home / HARNESSES[name]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(rendered(name, text))
                print(f"WROTE    {name:12} {path}")
                continue
            state, path = status(name, text, args.home)
            bad += state != "OK"
            print(f"{state:8} {name:12} {path}")
        return 1 if bad else 0

    if args.action == "plugins-check":
        report = audit_opencode_plugins(args.home)
        if args.as_json:
            print(json.dumps(report, indent=2, sort_keys=True))
        else:
            verdict = "OK" if report["ok"] else "FAIL"
            print(
                f"{verdict:8} opencode-plugins count={report['plugin_count']} "
                f"findings={len(report['findings'])}"
            )
            for finding in report["findings"]:
                print(f"  {finding['code']} {finding.get('plugin_id')} {finding}")
        return 0 if report["ok"] else 1

    result = reconcile_opencode_plugins(args.home, apply=args.apply)
    if args.as_json:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        mode = "APPLY" if args.apply else "DRY-RUN"
        print(
            f"{mode:8} opencode-plugins actions={len(result['actions'])} ok={result['ok']}"
        )
        for act in result["actions"]:
            print(f"  {act['action']} {act['plugin_id']} {act['from']} -> {act['to']}")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
