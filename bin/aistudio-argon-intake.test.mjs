import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const script = fileURLToPath(new URL("./aistudio-argon-intake.mjs", import.meta.url));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "aistudio-intake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const custody = join(root, "custody"), argon = join(root, "argon");
  mkdirSync(custody); mkdirSync(argon);
  const git = (...args) => execFileSync("git", ["-C", custody, ...args], { stdio: "pipe" }).toString().trim();
  git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
  const set = (id, files) => {
    for (const [path, data] of Object.entries(files)) { const dest = join(custody, path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, data); }
    git("add", "-A"); git("commit", "-qm", "fixture", "--allow-empty"); git("update-ref", "refs/remotes/origin/aistudio/"+id, "HEAD");
  };
  const run = flag => spawnSync(process.execPath, [script, "--custody", custody, "--argon", argon, flag], { encoding: "utf8" });
  const dir = join(argon, "src", "aistudio", "12345678");
  return { set, run, dir, git };
}
test("empty catalogue cannot pass", t => { const f = fixture(t); assert.equal(f.run("--verify").status, 1); });
test("missing and stale receipts fail; populated single-file apps integrate", t => {
  const f = fixture(t); f.set("12345678", { "src/index.js": "version one" });
  assert.equal(f.run("--verify").status, 1); assert.equal(f.run("--write").status, 0); assert.equal(f.run("--verify").status, 0);
  f.set("12345678", { "src/index.js": "version two" }); assert.equal(f.run("--verify").status, 1);
  assert.equal(f.run("--write").status, 0); assert.equal(f.run("--verify").status, 0);
});
test("same-head corruption is repaired; extra files fail verification", t => {
  const f = fixture(t); f.set("12345678", { "src/index.js": "expected" }); assert.equal(f.run("--write").status, 0);
  writeFileSync(join(f.dir, "index.js"), "corrupt"); writeFileSync(join(f.dir, "extra.js"), "extra");
  assert.equal(f.run("--verify").status, 1); assert.equal(f.run("--write").status, 0); assert.equal(f.run("--verify").status, 0);
  assert.equal(readFileSync(join(f.dir, "index.js"), "utf8"), "expected");
});
test("README-only custody is explicitly empty and cannot constitute complete proof by itself", t => {
  const f = fixture(t); f.set("12345678", { "README.md": "placeholder" }); assert.equal(f.run("--verify").status, 1);
  f.set("87654321", { "src/index.js": "source" }); assert.equal(f.run("--write").status, 0);
  const result = f.run("--verify"); assert.equal(result.status, 0); assert.match(result.stdout, /verified=1 empty=1 mismatched=0/);
});
test("empty replacement does not silently erase prior source", t => {
  const f = fixture(t); f.set("12345678", { "src/index.js": "source" }); assert.equal(f.run("--write").status, 0);
  f.git("rm", "src/index.js"); f.set("12345678", { "README.md": "placeholder" });
  assert.equal(f.run("--write").status, 1); assert.equal(f.run("--verify").status, 1); assert.equal(readFileSync(join(f.dir, "index.js"), "utf8"), "source");
});

test("historical identical README-only mirror is retained but never certified as an app", t => {
  const f = fixture(t);
  f.set("12345678", { "README.md": "placeholder" });
  f.set("87654321", { "src/index.js": "source" });
  mkdirSync(join(f.dir, "_root"), { recursive: true });
  const path = join(f.dir, "_root", "README.md");
  writeFileSync(path, "placeholder");
  assert.equal(f.run("--write").status, 0);
  const v = f.run("--verify");
  assert.equal(v.status, 0);
  assert.match(v.stdout, /verified=1 empty=1 mismatched=0/);
  assert.equal(readFileSync(path, "utf8"), "placeholder");
  writeFileSync(path, "divergent");
  assert.equal(f.run("--verify").status, 1);
  writeFileSync(path, "placeholder");
  writeFileSync(join(f.dir, "real.js"), "prior application");
  assert.equal(f.run("--write").status, 1);
  assert.equal(readFileSync(join(f.dir, "real.js"), "utf8"), "prior application");
});
