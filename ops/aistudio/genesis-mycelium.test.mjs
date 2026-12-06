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
const {
  SURFACES,
  extractArtifacts,
  sha256Hex,
  pathFromHeader,
  envelopesFor,
  threadOf,
  surfaceOf,
  revisionFingerprint,
  createOutbox,
  submitWithOutbox,
  flushOutbox,
} = sandbox.module.exports;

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

test("idp#9260: browser envelopes carry keys accepted across AI Studio, Gemini Web, DeepSeek Web, ChatGPT Web, Claude Web, Kimi Web, Z.ai Web", async () => {
  const { normalizeTurn } = await import("../../platform/estate-live-state/src/turn-custody.mjs");
  assert.equal(surfaceOf("gemini.google.com"), "gemini-web");
  assert.equal(surfaceOf("aistudio.google.com"), "aistudio");
  assert.equal(surfaceOf("chat.deepseek.com"), "deepseek-web");
  assert.equal(surfaceOf("chatgpt.com"), "chatgpt-web");
  assert.equal(surfaceOf("claude.ai"), "claude-web");
  assert.equal(surfaceOf("kimi.com"), "kimi-web");
  assert.equal(surfaceOf("chat.z.ai"), "zai-web");
  assert.equal(surfaceOf("evil.example"), "");
  assert.equal(threadOf("/prompts/1AbC"), "prompts-1AbC");
  for (const host of Object.keys(SURFACES)) {
    const where = { hostname: host, pathname: "/app/xyz", href: `https://${host}/app/xyz` };
    const envs = await envelopesFor("Done.\n```ts src/a.ts\nexport const a = 1;\n```", 4, where);
    assert.equal(envs.length, 1);
    const turn = { schema: "MERIDIAN-TURN-V1", surface: envs[0].surface, ...envs[0].body.turn, files: envs[0].body.files, idempotency_key: envs[0].key };
    const res = await normalizeTurn(JSON.parse(JSON.stringify(turn)));
    assert.equal(res.ok, true, `${host}: ${res.error}`);
    assert.equal(res.turn.idempotency_key, envs[0].key);
    assert.equal(res.turn.files[0].path, "src/a.ts");
  }
});

test("idp#9260: a turn too large for one envelope is split into parts the edge accepts", async () => {
  const { normalizeTurn } = await import("../../platform/estate-live-state/src/turn-custody.mjs");
  const where = { hostname: "aistudio.google.com", pathname: "/prompts/big", href: "https://aistudio.google.com/prompts/big" };
  const envs = await envelopesFor("x".repeat(2_000_000), 1, where);
  assert.equal(envs.length, 3);
  assert.equal(new Set(envs.map((e) => e.key)).size, 3);
  for (const e of envs) {
    const res = await normalizeTurn({ schema: "MERIDIAN-TURN-V1", surface: e.surface, ...e.body.turn, files: e.body.files, idempotency_key: e.key });
    assert.equal(res.ok, true, res.error);
  }
});

test("idp#9260: no envelope leaves an unregistered host", async () => {
  assert.equal((await envelopesFor("hello", 0, { hostname: "evil.example", pathname: "/", href: "https://evil.example/" })).length, 0);
});

test("idp#9260 defect fixes: WAL-before-send, unbounded >250 queue, quarantine-never-drop on 422, visible storage error, SHA-256 equal-length revision detection", async () => {
  // Defect 6: equal-length edits produce distinct SHA-256 fingerprints
  const fpA = await revisionFingerprint("/chat/1", 2, "return true; ");
  const fpB = await revisionFingerprint("/chat/1", 2, "return false;");
  assert.equal("return true; ".length, "return false;".length);
  assert.notEqual(fpA, fpB, "equal-length revision edits must never collide");

  // Defect 1 & 4: WAL persists BEFORE fetch, and >250 queued items are NEVER truncated to 200
  const outbox = createOutbox({ idb: null });
  const where = { hostname: "chat.deepseek.com", pathname: "/c/thread-1", href: "https://chat.deepseek.com/c/thread-1" };
  let seenInPendingDuringFetch = false;
  await submitWithOutbox(outbox, "DeepSeek turn 0", 0, where, {
    getToken: () => "tok",
    fetchImpl: async () => {
      const pendingNow = await outbox.listPending();
      seenInPendingDuringFetch = pendingNow.length === 1;
      throw new Error("simulated browser crash / network drop");
    },
  });
  assert.equal(seenInPendingDuringFetch, true, "WAL invariant: envelope must exist in durable pending store BEFORE fetch runs");
  assert.equal((await outbox.listPending()).length, 1, "crashed transmission remains durably queued");

  for (let i = 1; i <= 250; i += 1) {
    await submitWithOutbox(outbox, `DeepSeek turn ${i}`, i, where, {
      getToken: () => "",
    });
  }
  assert.equal((await outbox.listPending()).length, 251, "unbounded outbox must keep all 251 items without 200-cap silent truncation");

  // Defect 3: HTTP 422 moves envelope to durable quarantine instead of silently dropping it
  const qBox = createOutbox({ idb: null });
  await submitWithOutbox(qBox, "Bad schema turn", 1, where, {
    getToken: () => "tok",
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: "TURN_SCHEMA" }), { status: 422 }),
  });
  assert.equal((await qBox.listPending()).length, 0);
  assert.equal((await qBox.listQuarantine()).length, 1, "422 refusal must move turn to quarantine, never delete");

  // Defect 2: storage errors are surfaced explicitly, never swallowed
  const failingOutbox = createOutbox({
    backend: {
      async put() { throw new Error("QUOTA_EXCEEDED"); },
      async delete() {},
      async list() { return []; },
    },
  });
  const res = await submitWithOutbox(failingOutbox, "Turn during quota failure", 1, where, { getToken: () => "tok" });
  assert.equal(res.ok, false);
  assert.equal(res.results[0].action, "STORAGE_ERROR");
  assert.equal(failingOutbox.telemetry.storage_errors, 1);
  assert.match(failingOutbox.telemetry.last_storage_error, /QUOTA_EXCEEDED/);

  // Flush delivers queued turns when network returns
  const flushed = await flushOutbox(outbox, {
    getToken: () => "tok",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, custody: "KEPT" }), { status: 200 }),
  });
  assert.equal(flushed.acked, 251);
  assert.equal(flushed.remaining, 0);
  assert.equal((await outbox.listPending()).length, 0);
});
