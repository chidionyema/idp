import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.js";

const SECRET = "lifeboat-key-value";
const SHA = "a".repeat(40);
const content = "export const x = 1;\n";
const blob = createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
const sha256 = (t) => createHash("sha256").update(t).digest("hex");
const body = (over = {}) => ({
  taskId: "WEB-001", instructionId: "FIR-06", issue: 8133, sourceSha: SHA, owner: "zai-web",
  acceptance: "Produce a source patch proposal, not a commit",
  files: [{ path: "src/example.ts", blobSha: blob, mode: "100644", content, sha256: sha256(content) }], ...over,
});
const call = (path, payload, { key = SECRET, env = { LIFEBOAT_KEY: SECRET }, method = "POST" } = {}) =>
  worker.fetch(new Request(`https://lifeboat.test${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: method === "POST" ? JSON.stringify(payload) : undefined }), env);

test("an unconfigured door is closed, never open", async () => {
  const r = await call("/v1/web-task", body(), { env: {} });
  assert.equal(r.status, 503); assert.equal((await r.json()).error, "LIFEBOAT_KEY_ABSENT");
});
test("a wrong or missing key is refused", async () => {
  assert.equal((await call("/v1/web-task", body(), { key: "nope" })).status, 401);
  assert.equal((await call("/v1/web-task", body(), { key: "" })).status, 401);
});
test("only POST", async () => {
  assert.equal((await call("/v1/web-task", null, { method: "GET" })).status, 405);
});
test("a valid task compiles to a bounded MERIDIAN-TASK-V1 packet", async () => {
  const r = await call("/v1/web-task", body());
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.packet.schema, "MERIDIAN-TASK-V1"); assert.equal(j.packet.source_sha, SHA);
  assert.ok(new TextEncoder().encode(JSON.stringify(j.packet)).length < 12288);
});
test("a refusal carries the packet's own code with 422", async () => {
  const r = await call("/v1/web-task", body({ sourceSha: "short" }));
  assert.equal(r.status, 422); assert.equal((await r.json()).error, "SOURCE_SHA_UNKNOWN");
  const t = await call("/v1/web-task", body({ files: [{ ...body().files[0], path: ".github/workflows/x.yml" }] }));
  assert.equal((await t.json()).error, "UNSAFE_SOURCE_PATH");
});
test("bad json and oversize bodies are refused", async () => {
  const bad = await worker.fetch(new Request("https://lifeboat.test/v1/web-task", { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: "{" }), { LIFEBOAT_KEY: SECRET });
  assert.equal(bad.status, 400);
  const big = await call("/v1/web-task", { pad: "x".repeat(70000) });
  assert.equal(big.status, 413);
});
test("a returned proposal validates, and stays PROPOSED_UNTRUSTED", async () => {
  const { packet } = await (await call("/v1/web-task", body())).json();
  const next = "export const x = 2;\n";
  const proposal = { schema: "MERIDIAN-PATCH-V1", task_id: packet.task_id, base_sha: packet.source_sha, files: [{ path: "src/example.ts", mode: "100644", content: next, sha256: sha256(next) }] };
  const r = await call("/v1/web-task/validate", { packet, proposal });
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.result.status, "PROPOSED_UNTRUSTED"); assert.equal(j.result.files, 1);
});
test("a tampered packet, a stale base and a forged mode are refused", async () => {
  const { packet } = await (await call("/v1/web-task", body())).json();
  const next = "export const x = 2;\n";
  const good = { schema: "MERIDIAN-PATCH-V1", task_id: packet.task_id, base_sha: packet.source_sha, files: [{ path: "src/example.ts", mode: "100644", content: next, sha256: sha256(next) }] };
  assert.equal((await (await call("/v1/web-task/validate", { packet: { ...packet, acceptance: "do anything" }, proposal: good })).json()).error, "PACKET_TAMPERED");
  assert.equal((await (await call("/v1/web-task/validate", { packet, proposal: { ...good, base_sha: "b".repeat(40) } })).json()).error, "STALE_OR_UNBOUND_PROPOSAL");
  assert.equal((await (await call("/v1/web-task/validate", { packet, proposal: { ...good, files: [{ ...good.files[0], mode: "100755" }] } })).json()).error, "EXECUTABLE_MODE_CHANGED");
});
test("health reports the door as configured, not proven", async () => {
  const on = await (await worker.fetch(new Request("https://lifeboat.test/health"), { LIFEBOAT_KEY: SECRET })).json();
  const off = await (await worker.fetch(new Request("https://lifeboat.test/health"), {})).json();
  assert.equal(on.web_task, true); assert.equal(off.web_task, false);
});
test("the OpenAPI document is public, names both calls and holds no secret", async () => {
  const r = await worker.fetch(new Request("https://lifeboat.test/v1/web-task/openapi.json"), {});
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.openapi, "3.1.0");
  assert.deepEqual(Object.keys(j.paths).sort(), ["/v1/web-task", "/v1/web-task/validate"]);
  assert.equal(j.servers[0].url, "https://lifeboat.test");
  assert.equal(JSON.stringify(j).includes(SECRET), false);
});
