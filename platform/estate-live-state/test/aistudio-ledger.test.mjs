// Every piece of AI Studio work is one row on the founder surface, placed by what exists, not by
// what a pipe happened to copy (idp#9317).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLedger, heartbeatsOf, STAGES } from "../scripts/aistudio-ledger.mjs";
import { AISTUDIO_PAGE } from "../src/aistudio-page.mjs";

const app = (id, name, last) => ({ name, description: `about ${name}`, firstAccessTime: "2026-11-01T00:00:00Z", lastAccessTime: last, source: { sourceType: "SPANNER", spanner: { id: `${id}-0000-0000` } } });

function fixture({ applets, branches = {}, pieces = [], extra = {} }) {
  const custody = mkdtempSync(join(tmpdir(), "custody-"));
  const repo = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(custody, "drive-custody", "Google_AI_Studio"), { recursive: true });
  if (applets) writeFileSync(join(custody, "drive-custody", "Google_AI_Studio", "applet_access_history.json"), JSON.stringify({ applets }));
  writeFileSync(join(custody, "aistudio-branches.json"), JSON.stringify(branches));
  for (const [p, body] of Object.entries(extra)) { mkdirSync(join(custody, p, ".."), { recursive: true }); writeFileSync(join(custody, p), body); }
  mkdirSync(join(repo, "intake", "aistudio"), { recursive: true });
  writeFileSync(join(repo, "intake", "aistudio", "MANIFEST.json"), JSON.stringify({ pieces }));
  return { custody, repo };
}

test("an app in AI Studio's index with no captured source is UNCAPTURED, with the step that captures it", () => {
  const l = buildLedger(fixture({ applets: [app("5d491435", "Founder Surface", "2026-12-04T19:00:00Z")] }));
  assert.equal(l.items.length, 1);
  assert.equal(l.items[0].stage, "UNCAPTURED");
  assert.match(l.items[0].next, /export it/);
});

test("an app edited after its copy was taken is STALE, not MERGED", () => {
  const f = fixture({
    applets: [app("c7941f7d", "Olat", "2026-12-04T22:15:00Z")],
    branches: { c7941f7d: { head: "x", date: "2026-11-19T17:00:00Z", files: 40 } },
    pieces: [{ kind: "aistudio-app", source: "gemini-sync:aistudio/c7941f7d@x", status: "landed", path: "intake/aistudio/app-c7941f7d/app.tar.gz", slug: "app-c7941f7d" }],
  });
  const [row] = buildLedger(f).items;
  assert.equal(row.stage, "STALE");
  assert.equal(row.merged_where, "intake/aistudio/app-c7941f7d/app.tar.gz");
});

test("a current captured app that landed is MERGED; one that did not is CAPTURED; an empty copy is UNCAPTURED", () => {
  const f = fixture({
    applets: [app("aaaaaaaa", "A", "2026-11-19T10:00:00Z"), app("bbbbbbbb", "B", "2026-11-19T10:00:00Z"), app("cccccccc", "C", "2026-11-19T10:00:00Z")],
    branches: { aaaaaaaa: { head: "a", date: "2026-11-19T17:00:00Z", files: 30 }, bbbbbbbb: { head: "b", date: "2026-11-19T17:00:00Z", files: 30 }, cccccccc: { head: "c", date: "2026-11-19T17:00:00Z", files: 1 } },
    pieces: [{ kind: "aistudio-app", source: "gemini-sync:aistudio/aaaaaaaa@a", status: "landed", path: "intake/aistudio/app-a/app.tar.gz" }],
  });
  const by = Object.fromEntries(buildLedger(f).items.map((i) => [i.name, i.stage]));
  assert.deepEqual(by, { A: "MERGED", B: "CAPTURED", C: "UNCAPTURED" });
});

test("Google's own sample apps are not counted as the founder's work", () => {
  const l = buildLedger(fixture({ applets: [app("dddddddd", "My Closet - Final Step", "2026-11-19T10:00:00Z")] }));
  assert.equal(l.items.length, 0);
});

test("bundles come from custody and the manifest; a bundle in custody that never landed is CAPTURED", () => {
  const f = fixture({
    applets: [],
    pieces: [{ kind: "drive-bundle", slug: "x", source: "gemini-sync:main:drive-custody/_root/X.zip", status: "landed", path: "intake/aistudio/x/X.zip" }],
    extra: { "drive-custody/_root/X.zip": "z", "drive-custody/_root/TEMPO.zip": "z", "drive-custody/My_MacBook_Pro/c/old.zip": "z" },
  });
  const by = Object.fromEntries(buildLedger(f).items.map((i) => [i.name, i.stage]));
  assert.deepEqual(by, { "X.zip": "MERGED", "TEMPO.zip": "CAPTURED" });
});

test("a saved prompt in the AI Studio folder is an item of its own", () => {
  const f = fixture({ applets: [], extra: { "drive-custody/Google_AI_Studio/Project_Crescendo.aistudio.json": "{}" } });
  const [row] = buildLedger(f).items;
  assert.equal(row.kind, "prompt");
  assert.equal(row.stage, "CAPTURED");
});

test("without AI Studio's index the ledger says so instead of reading as complete", () => {
  const l = buildLedger(fixture({ applets: null }));
  assert.equal(l.index_present, false);
});

test("every item becomes one heartbeat with a legal entity id; anything short of merged is an anomaly", () => {
  const f = fixture({ applets: [app("5d491435", "Founder Surface — P0 Critical Certification", "2026-12-04T19:00:00Z")], pieces: [{ kind: "drive-bundle", slug: "y", source: "gemini-sync:main:drive-custody/_root/Y.zip", status: "landed", path: "intake/aistudio/y/Y.zip" }] });
  const beats = heartbeatsOf(buildLedger(f), 1);
  assert.equal(beats.length, 2);
  for (const b of beats) assert.match(b.entity_id, /^item:aistudio:[a-zA-Z0-9._:/-]{1,80}$/);
  assert.deepEqual(beats.map((b) => b.tempo_kind).sort(), ["anomaly", "beat"]);
  assert.ok(STAGES.includes(beats[0].verdict));
});

test("the AI Studio page renders every item, red while any is not on main", () => {
  assert.match(AISTUDIO_PAGE, /id="items"/);
  assert.match(AISTUDIO_PAGE, /item:aistudio:/);
  assert.match(AISTUDIO_PAGE, /are not on main/);
});

test("the workflow builds the ledger in the job with no secret and posts it from the beat job", () => {
  const wf = readFileSync(new URL("../../../.github/workflows/drive-custody-operate.yml", import.meta.url), "utf8");
  const judge = wf.slice(wf.indexOf("\n  judge:"), wf.indexOf("\n  beat:"));
  assert.match(judge, /aistudio-ledger\.mjs build/);
  assert.doesNotMatch(judge, /secrets\./);
  assert.match(wf.slice(wf.indexOf("\n  beat:")), /aistudio-ledger\.mjs post/);
});
