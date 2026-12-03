"""Falsifiers for single-writer OpenCode plugin ID reconciliation (Anti-Stasis P13)."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path


def _load_render():
    repo_root = Path(__file__).resolve().parents[1]
    mod_path = repo_root / "platform" / "estate" / "harness" / "render.py"
    spec = importlib.util.spec_from_file_location("estate_harness_render", mod_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_clean_unique_v2_plugins_pass_check(tmp_path):
    render = _load_render()
    pdir = tmp_path / ".config" / "opencode" / "plugins"
    pdir.mkdir(parents=True)
    (pdir / "estate-zero-worktree.js").write_text(
        'export default { id: "estate.zero-worktree", async setup(ctx) {} };\n',
        encoding="utf-8",
    )
    (pdir / "solomon-mitp-gate.js").write_text(
        'export default { id: "solomon.mitp-gate", async setup(ctx) {} };\n',
        encoding="utf-8",
    )

    report = render.audit_opencode_plugins(tmp_path)
    assert report["ok"] is True
    assert report["unique_ids"] == ["estate.zero-worktree", "solomon.mitp-gate"]
    assert render.main(["plugins-check", "--home", str(tmp_path)]) == 0


def test_duplicate_zero_worktree_plugin_id_fails_closed_and_quarantines(tmp_path):
    render = _load_render()
    pdir = tmp_path / ".config" / "opencode" / "plugins"
    pdir.mkdir(parents=True)

    canonical = pdir / "estate-zero-worktree.js"
    canonical.write_text(
        'export default { id: "estate.zero-worktree", async setup(ctx) {} };\n',
        encoding="utf-8",
    )

    dup_dir = pdir / "zero-worktree"
    dup_dir.mkdir()
    dup_entry = dup_dir / "index.ts"
    dup_entry.write_text(
        'import { Plugin } from "@opencode/plugin";\n'
        'export default Plugin.define({ id: "estate.zero-worktree", async setup(ctx) {} });\n',
        encoding="utf-8",
    )

    # Falsifier 1: plugins-check MUST fail closed (exit 1) on duplicate ID.
    assert render.main(["plugins-check", "--home", str(tmp_path)]) == 1
    before = render.audit_opencode_plugins(tmp_path)
    codes = {f["code"] for f in before["findings"]}
    assert "DUPLICATE_PLUGIN_ID" in codes

    # Falsifier 2: dry-run reconciler moves NOTHING (quarantine-first opt-in).
    dry = render.reconcile_opencode_plugins(tmp_path, apply=False)
    assert dry["applied"] is False
    assert dup_dir.exists()
    assert len(dry["actions"]) == 1
    assert dry["actions"][0]["action"] == "DRY_RUN"

    # Reconcile --apply keeps canonical .js, quarantines stale duplicate dir, and passes check.
    applied = render.reconcile_opencode_plugins(tmp_path, apply=True)
    assert applied["ok"] is True
    assert canonical.exists()
    assert not dup_dir.exists()
    quarantined_path = Path(applied["actions"][0]["to"])
    assert quarantined_path.is_dir()
    assert (quarantined_path / "index.ts").is_file()
    assert render.main(["plugins-check", "--home", str(tmp_path)]) == 0

    # Idempotency: second apply performs 0 actions and never overwrites.
    second = render.reconcile_opencode_plugins(tmp_path, apply=True)
    assert second["ok"] is True
    assert second["actions"] == []


def test_legacy_v1_plugin_without_default_export_fails_closed(tmp_path):
    render = _load_render()
    legacy_dir = tmp_path / ".config" / "opencode" / "plugin"
    legacy_dir.mkdir(parents=True)
    (legacy_dir / "estate-memory.js").write_text(
        "export const EstateMemory = async () => ({});\n",
        encoding="utf-8",
    )

    report = render.audit_opencode_plugins(tmp_path)
    assert report["ok"] is False
    codes = {f["code"] for f in report["findings"]}
    assert "LEGACY_PLUGIN_DIR_OCCUPIED" in codes
    assert "MISSING_DEFAULT_EXPORT" in codes
    assert "MISSING_PLUGIN_ID" in codes
    assert render.main(["plugins-check", "--home", str(tmp_path)]) == 1


def test_render_and_check_existing_agents_workflow_unchanged(tmp_path):
    render = _load_render()
    src = tmp_path / "AGENTS.md"
    src.write_text("# Estate law\n", encoding="utf-8")
    assert render.main(["check", "--source", str(src), "--home", str(tmp_path)]) == 1
    assert render.main(["render", "--source", str(src), "--home", str(tmp_path)]) == 0
    assert render.main(["check", "--source", str(src), "--home", str(tmp_path)]) == 0
