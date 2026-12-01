// idp#7771: any web agent -- DeepSeek, Z.ai, MiniMax, Kimi, Gemini, a vendor not yet born -- enters
// through one edge door under its own key, lands on its own submit/web-<agent> branch, and the
// reviewed release must name the same agent the key does.
import test from "node:test";
import assert from "node:assert/strict";
import { handleIngest, ingest, laneFor, resolveAgent, sha256Hex, prepare, LANE } from "../src/aistudio.js";
import { encodeFiles, makeFetch, SOURCE_FILES } from "./aistudio-fakes.mjs";

const digest = async (key) => sha256Hex(new TextEncoder().encode(key));
const KEYS = async () => JSON.stringify({ deepseek: await digest("ds-key-1"), kimi: await digest("kimi-key-1") });

async function reviewed(files, agent, keys) {
  const prepared = await prepare(files);
  return {
    AI_STUDIO_INGEST_SECRET: "legacy-secret",
    WEB_AGENT_KEYS_JSON: keys,
    AI_STUDIO_GH_BROKER_URL: "https://broker.example/v1/github/installation-token",
    AI_STUDIO_GH_BROKER_AUTH: "broker-auth",
    AI_STUDIO_PUBLIC_RELEASE_MANIFEST_JSON: JSON.stringify({
      schema: "MERIDIAN-PUBLIC-RELEASE-V1", repo: "chidionyema/idp", source_sha: "a".repeat(40),
      issue: 7760, agent, instruction_id: "FIR-07",
      files: prepared.accepted.map((f) => ({ path: f.path, sha256: f.sha, bytes: f.bytes })),
    }),
  };
}

test("a key names exactly one agent; the legacy secret still means aistudio", async () => {
  const env = { AI_STUDIO_INGEST_SECRET: "legacy-secret", WEB_AGENT_KEYS_JSON: await KEYS() };
  assert.equal(await resolveAgent("ds-key-1", env), "deepseek");
  assert.equal(await resolveAgent("kimi-key-1", env), "kimi");
  assert.equal(await resolveAgent("legacy-secret", env), "aistudio");
  assert.equal(await resolveAgent("guess", env), null);
  assert.equal(await resolveAgent("", env), null);
});

test("each agent lands on its own submit branch, which submit-gate judges", () => {
  assert.equal(laneFor("aistudio"), LANE);
  assert.equal(laneFor("deepseek"), "submit/web-deepseek");
  assert.throws(() => laneFor("../main"), /AGENT_ID_INVALID/);
});

test("an unknown key is refused before any work", async () => {
  const req = new Request("https://edge.example/v1/aistudio/ingest", {
    method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}",
  });
  const res = await handleIngest(req, { WEB_AGENT_KEYS_JSON: await KEYS() }, async () => {
    throw new Error("no network may be touched");
  });
  assert.equal(res.status, 401);
});

test("a web agent's work commits to submit/web-<agent> under its own Agent trailer", async () => {
  const { fetchImpl, journal } = makeFetch();
  const files = await encodeFiles(SOURCE_FILES);
  const receipt = await ingest({ source: "stream", files }, await reviewed(files, "deepseek", await KEYS()), fetchImpl, "deepseek");
  assert.equal(receipt.lane, "submit/web-deepseek");
  assert.equal(receipt.custody.submit_ref, "submit/web-deepseek");
  const refs = journal.filter((e) => e.method === "POST" && e.path.endsWith("/git/refs"));
  assert.equal(refs[0].body.ref, "refs/heads/submit/web-deepseek");
  const commit = journal.find((e) => e.method === "POST" && e.path.endsWith("/git/commits"));
  assert.match(commit.body.message, /\nAgent: deepseek\n/);
});

test("a key cannot submit work the reviewed release names as another agent's", async () => {
  const { fetchImpl, journal } = makeFetch();
  const files = await encodeFiles(SOURCE_FILES);
  await assert.rejects(
    ingest({ source: "stream", files }, await reviewed(files, "kimi", await KEYS()), fetchImpl, "deepseek"),
    (e) => e.code === "AGENT_RELEASE_MISMATCH",
  );
  assert.equal(journal.filter((e) => e.method === "POST").length, 0, "nothing written before the identity check");
});
