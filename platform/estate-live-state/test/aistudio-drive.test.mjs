import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, plan, safeName } from "../scripts/aistudio-drive-lib.mjs";

const F = "application/vnd.google-apps.folder";
function fakeDrive(tree, { fail5xxOnce = false } = {}) {
  let failed = false;
  return async (url) => {
    if (fail5xxOnce && !failed) { failed = true; return { ok: false, status: 503 }; }
    const u = new URL(url);
    if (u.pathname.endsWith("/files")) {
      const q = u.searchParams.get("q");
      let files = [];
      const byName = /^name='(.+)' and mimeType/.exec(q);
      const byParent = /^'(.+)' in parents/.exec(q);
      if (byName) files = tree.filter((f) => f.name === byName[1] && f.mimeType === F && !f.parent);
      if (byParent) files = tree.filter((f) => f.parent === byParent[1]);
      return { ok: true, json: async () => ({ files }) };
    }
    const id = u.pathname.split("/")[4];
    const f = tree.find((x) => x.id === id);
    const body = u.pathname.endsWith("/export") ? `export:${f.name}` : `media:${f.name}`;
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
  };
}
const TREE = [
  { id: "root1", name: "Google AI Studio", mimeType: F },
  { id: "a1", name: "Estate Console", mimeType: "application/vnd.google-makersuite.applet", parent: "root1", modifiedTime: "2026-12-03T10:00:00Z" },
  { id: "a2", name: "Estate Console", mimeType: "application/vnd.google-makersuite.applet", parent: "root1", modifiedTime: "2026-12-01T10:00:00Z" },
  { id: "d1", name: "notes", mimeType: F, parent: "root1" },
  { id: "n1", name: "plan", mimeType: "application/vnd.google-apps.document", parent: "d1", modifiedTime: "2026-11-30T10:00:00Z" },
  { id: "s1", name: "form", mimeType: "application/vnd.google-apps.form", parent: "d1", modifiedTime: "2026-11-29T10:00:00Z" },
];

test("captured bytes and skipped metadata are conserved but partial cannot certify", async () => {
  const out = await mkdtemp(join(tmpdir(), "ais-"));
  const r = await run({ token: "t", outDir: out, names: ["Google AI Studio"], expectedRootIds:["root1"], fetchFn: fakeDrive(TREE) });
  assert.equal(r.verdict, "PARTIAL_CUSTODY");
  assert.equal(r.files, 3);
  assert.equal(r.skipped, 1);
  assert.equal(r.newest, "2026-12-03T10:00:00Z");
  const top = (await readdir(join(out, "Google AI Studio"))).sort();
  assert.deepEqual(top, ["Estate Console", "Estate Console~a2", "notes"]);
  assert.equal(await readFile(join(out, "Google AI Studio/notes/plan.docx"), "utf8"), "export:plan");
  const m = JSON.parse(await readFile(join(out, ".aistudio-manifest.json"), "utf8"));
  assert.equal(m.files.length, 4);
  assert.ok(m.files.filter(f=>f.stored).every(f=>/^[a-f0-9]{64}$/.test(f.sha256)));
  assert.equal(m.native_workspace_verified,false);
});

test("no visible AI Studio folder is a named failure, never OK", async () => {
  const out = await mkdtemp(join(tmpdir(), "ais-"));
  const r = await run({ token: "t", outDir: out, names: ["Google AI Studio"], fetchFn: fakeDrive([]) });
  assert.equal(r.verdict, "NO_AISTUDIO_FOLDER_VISIBLE");
});

test("a Drive 5xx is retried, not fatal", async () => {
  const out = await mkdtemp(join(tmpdir(), "ais-"));
  const r = await run({ token: "t", outDir: out, names: ["Google AI Studio"], expectedRootIds:["root1"], fetchFn: fakeDrive(TREE, { fail5xxOnce: true }) });
  assert.equal(r.verdict, "PARTIAL_CUSTODY");
});

test("names cannot escape the custody tree", () => {
  assert.equal(safeName("../../etc/passwd"), ".._.._etc_passwd");
  assert.equal(safeName(".."), "_");
  assert.equal(plan([{ id: "x", name: "f", mimeType: F, path: "f" }]).length, 0);
});

test("the grade is OK only when the folder was read; anything else is an anomaly", async () => {
  const { gradeDrive } = await import("../scripts/aistudio-drive.mjs");
  assert.equal(gradeDrive(null).verdict, "UNCONFIGURED");
  assert.equal(gradeDrive({ verdict: "NO_AISTUDIO_FOLDER_VISIBLE" }).tempo_kind, "anomaly");
  assert.equal(gradeDrive({ verdict: "OK", files: 3 }, "", "failure").verdict, "CUSTODY_PUSH_FAILED");
  const ok = gradeDrive({ verdict: "OK", files: 3, skipped: 0, roots_verified:true, newest: "2026-12-03T10:00:00Z" }, "abc123", "success");
  assert.equal(ok.verdict, "OK");
  assert.equal(ok.metrics.newest_modified, "2026-12-03T10:00:00Z");
});

test("a folder name with a quote or backslash is escaped for the Drive query", async () => {
  const seen = [];
  const out = await mkdtemp(join(tmpdir(), "ais-"));
  const fetchFn = async (url) => { seen.push(new URL(url).searchParams.get("q")); return { ok: true, json: async () => ({ files: [] }) }; };
  await run({ token: "t", outDir: out, names: ["a\\b'c"], fetchFn });
  assert.equal(seen[0].startsWith("name='a\\\\b\\'c' and"), true);
});

test("both independently observed roots are mandatory",async()=>{
 const out=await mkdtemp(join(tmpdir(),"ais-"));
 const r=await run({token:"t",outDir:out,names:["Google AI Studio"],expectedRootIds:["root1","root2"],fetchFn:fakeDrive(TREE)});
 assert.equal(r.verdict,"DRIVE_ROOTS_UNVERIFIED");
});
test("complete observed roots preserve native prompt and all-sheet export with creation time and digest",async()=>{
 const out=await mkdtemp(join(tmpdir(),"ais-"));
 const tree=[...TREE.filter(f=>f.id!=="s1"),{id:"root2",name:"Google AI Studio",mimeType:F},{id:"prompt",name:"Research",mimeType:"application/vnd.google-makersuite.prompt",createdTime:"2026-12-06T00:01:00Z",parent:"root2"},{id:"sheet",name:"Ledger",mimeType:"application/vnd.google-apps.spreadsheet",parent:"root2"}];
 const r=await run({token:"t",outDir:out,names:["Google AI Studio"],expectedRootIds:["root1","root2"],fetchFn:fakeDrive(tree)});
 assert.equal(r.verdict,"OK");assert.equal(r.roots,2);assert.equal(r.files,5);
 const m=JSON.parse(await readFile(join(out,".aistudio-manifest.json"),"utf8"));
 assert.equal(m.files.find(f=>f.id==="prompt").createdTime,"2026-12-06T00:01:00Z");
 assert.ok(m.files.find(f=>f.id==="sheet").path.endsWith(".xlsx"));
});
test("incomplete provider listing never returns success",async()=>{
 const out=await mkdtemp(join(tmpdir(),"ais-"));
 await assert.rejects(run({token:"t",outDir:out,names:["Google AI Studio"],expectedRootIds:["root1"],fetchFn:async()=>({ok:true,json:async()=>({files:[],incompleteSearch:true})})}),/DRIVE_INCOMPLETE_SEARCH/);
});
test("a checksum mismatch is retained as a partial custody gap, never stored",async()=>{
 const out=await mkdtemp(join(tmpdir(),"ais-"));
 const tree=[TREE[0],{...TREE[1],sha256Checksum:"0".repeat(64)}];
 const r=await run({token:"t",outDir:out,names:["Google AI Studio"],expectedRootIds:["root1"],fetchFn:fakeDrive(tree)});
 assert.equal(r.verdict,"PARTIAL_CUSTODY");assert.equal(r.files,0);
});
