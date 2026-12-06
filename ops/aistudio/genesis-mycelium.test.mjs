import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("./genesis-mycelium.user.js", import.meta.url), "utf8");
const sandbox = {
  module: { exports: {} },
  exports: {},
  crypto,
  TextEncoder,
  TextDecoder,
  btoa,
  atob,
  console,
};
createContext(sandbox);
runInContext(source, sandbox);
const { extractArtifacts, sha256Hex, pathFromHeader } = sandbox.module.exports;

test("extracts fenced code blocks that name a file", () => {
  const text = [
    "Built the control plane.",
    "```ts:src/engine/routerCore.ts\nconst lanes = 4;\n```",
    "```json:package.json\n{\"name\":\"pennyd\"}\n```",
    "```bash\nnpm test\n```",
  ].join("\n");
  const files = extractArtifacts(text);
  assert.deepEqual(
    Array.from(files, (file) => file.path),
    ["src/engine/routerCore.ts", "package.json"],
  );
  assert.equal(files[0].content, "const lanes = 4;\n");
});

test("falls back to a leading path comment", () => {
  const text = "```ts\n// src/components/App.tsx\nexport const App = () => null;\n```";
  const files = extractArtifacts(text);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "src/components/App.tsx");
});

test("dedupes the same path inside one turn", () => {
  const text = "```ts:a.ts\none\n```\n```ts:a.ts\ntwo\n```";
  const files = extractArtifacts(text);
  assert.equal(files.length, 1);
  assert.equal(files[0].content, "two\n");
});

test("sha256 matches the engine's digest for the same bytes", async () => {
  assert.equal(
    await sha256Hex("const lanes = 4;\n"),
    "982372e0d00fda4d776f1ff6a5252e78324826dbdc875c4b550d5129904b0962",
  );
  assert.equal(pathFromHeader("ts src/engine/keyStore.ts", ""), "src/engine/keyStore.ts");
});

test("idp#9260: the browser's envelope carries keys the custody edge recomputes and accepts", async () => {
  const { normalizeTurn } = await import("../../platform/estate-live-state/src/turn-custody.mjs");
  const { envelopesFor, threadOf, surfaceOf } = sandbox.module.exports;
  assert.equal(surfaceOf("gemini.google.com"), "gemini-web");
  assert.equal(surfaceOf("aistudio.google.com"), "aistudio");
  assert.equal(surfaceOf("evil.example"), "");
  assert.equal(threadOf("/prompts/1AbC"), "prompts-1AbC");
  for (const host of ["aistudio.google.com", "gemini.google.com"]) {
    const where = { hostname: host, pathname: "/app/xyz", href: `https://${host}/app/xyz` };
    const envs = await envelopesFor("Done.\n```ts src/a.ts\nexport const a = 1;\n```", 4, where);
    assert.equal(envs.length, 1);
    const turn = { schema: "MERIDIAN-TURN-V1", surface: envs[0].surface, ...envs[0].body.turn, files: envs[0].body.files, idempotency_key: envs[0].key };
    const res = await normalizeTurn(JSON.parse(JSON.stringify(turn)));
    assert.equal(res.ok, true, res.error);
    assert.equal(res.turn.idempotency_key, envs[0].key);
    assert.equal(res.turn.files[0].path, "src/a.ts");
  }
});

test("idp#9260: a turn too large for one envelope is split into parts the edge accepts", async () => {
  const { normalizeTurn } = await import("../../platform/estate-live-state/src/turn-custody.mjs");
  const { envelopesFor } = sandbox.module.exports;
  const where = { hostname: "aistudio.google.com", pathname: "/prompts/big", href: "https://aistudio.google.com/prompts/big" };
  const envs = await envelopesFor("x".repeat(2_000_000), 1, where);
  assert.equal(envs.length, 3);
  assert.equal(new Set(envs.map((e) => e.key)).size, 3);
  for (const e of envs) {
    const res = await normalizeTurn({ schema: "MERIDIAN-TURN-V1", surface: e.surface, ...e.body.turn, files: e.body.files, idempotency_key: e.key });
    assert.equal(res.ok, true, res.error);
  }
});

test("idp#9260: no envelope leaves a page that is not AI Studio or Gemini Web", async () => {
  const { envelopesFor } = sandbox.module.exports;
  assert.equal((await envelopesFor("hello", 0, { hostname: "evil.example", pathname: "/", href: "https://evil.example/" })).length, 0);
});

test("idp#9260: default endpoint targets live.meridianlabs.cloud and never retired pages.dev 404", () => {
  const { DEFAULT_ENDPOINT } = sandbox.module.exports;
  assert.equal(DEFAULT_ENDPOINT, "https://live.meridianlabs.cloud");
  assert.equal(source.includes("genesis-founder-surface.pages.dev"), false);
});
