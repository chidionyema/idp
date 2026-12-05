import { test } from "node:test";
import assert from "node:assert/strict";
import { appId, listAppRepos, readHead, readCustody, gradeCustody, mirrorApp, beatFor, CUSTODY_REPO } from "../scripts/aistudio-apps-lib.mjs";
import { SYNC_ENTITIES } from "../src/sync-entities.mjs";

const reply = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const sha = (c) => c.repeat(40);
const inst = (names) => ({ repositories: names.map((n) => ({ name: n, full_name: `o/${n}`, private: true, default_branch: "main", pushed_at: "2026-11-19T16:00:00Z" })) });

test("only ais-<8 hex>-slug names are AI Studio apps", () => {
  assert.equal(appId("ais-8e741d78-relayops-gateway"), "8e741d78");
  assert.equal(appId("ais-4ce54b9b"), "4ce54b9b"); // an untitled app has no slug
  assert.equal(appId("ais-4ce54b9bx"), null);
  assert.equal(appId("ais-XYZ-nope"), null);
  assert.equal(appId("idp"), null);
});
test("the App's repositories are filtered to AI Studio apps and paginated", async () => {
  const r = await listAppRepos({ fetchFn: reply(200, inst(["ais-8e741d78-a", "idp", "ais-d9222193-b"])), token: "t" });
  assert.deepEqual(r.repos.map((x) => x.id), ["8e741d78", "d9222193"]);
});
test("an ais- repo with no parseable id is reported, never skipped", async () => {
  const r = await listAppRepos({ fetchFn: reply(200, inst(["ais-4ce54b9b", "ais-nothex-x", "ais-d9222193-b"])), token: "t" });
  assert.deepEqual(r.repos.map((x) => x.id), ["4ce54b9b", "d9222193"]);
  assert.deepEqual(r.unparsed, ["ais-nothex-x"]);
});
test("an unreadable or malformed installation answer is reported, never an empty pass", async () => {
  assert.equal((await listAppRepos({ fetchFn: reply(401, {}), token: "t" })).ok, false);
  assert.equal((await listAppRepos({ fetchFn: reply(200, { nope: 1 }), token: "t" })).ok, false);
  assert.equal((await listAppRepos({ fetchFn: async () => { throw new Error("ECONNRESET"); }, token: "t" })).ok, false);
});
test("a head must be a 40-hex sha", async () => {
  assert.equal((await readHead({ fetchFn: reply(200, { object: { sha: sha("a") } }), token: "t", app: { full_name: "o/x", default_branch: "main", name: "x" } })).sha, sha("a"));
  assert.equal((await readHead({ fetchFn: reply(200, { object: { sha: "zz" } }), token: "t", app: { full_name: "o/x", default_branch: "main", name: "x" } })).ok, false);
});
test("a public custody repository is refused, fail closed", async () => {
  const r = await readCustody({ fetchFn: reply(200, { private: false }), token: "t" });
  assert.equal(r.ok, false); assert.match(r.reason, /never mirrored to a public repository/);
});
test("custody refs are read as an id to sha map", async () => {
  const f = async (u) => (String(u).includes("matching-refs")
    ? reply(200, [{ ref: "refs/heads/aistudio/8e741d78", object: { sha: sha("c") } }, { ref: "refs/heads/aistudio/junk", object: { sha: sha("d") } }])()
    : reply(200, { private: true })());
  const r = await readCustody({ fetchFn: f, token: "t" });
  assert.deepEqual(r.map, { "8e741d78": sha("c") });
});
const apps = [{ id: "aaaaaaaa", head: sha("1"), pushed_at: "2026-11-19T10:00:00Z" }, { id: "bbbbbbbb", head: sha("2"), pushed_at: "2026-11-19T12:00:00Z" }];
test("every app mirrored at its head is OK", () => {
  const g = gradeCustody({ apps, custody: { aaaaaaaa: sha("1"), bbbbbbbb: sha("2") } });
  assert.equal(g.verdict, "OK"); assert.equal(g.tempo_kind, "heartbeat"); assert.equal(g.metrics.mirrored, 2);
});
for (const [name, custody, verdict] of [
  ["nothing mirrored", {}, "PENDING_INGEST"],
  ["one app missing", { aaaaaaaa: sha("1") }, "PENDING_INGEST"],
  ["one app at a stale head", { aaaaaaaa: sha("1"), bbbbbbbb: sha("9") }, "PENDING_INGEST"],
]) {
  test(`${name} is ${verdict}, an anomaly, never green`, () => {
    const g = gradeCustody({ apps, custody });
    assert.equal(g.verdict, verdict); assert.equal(g.tempo_kind, "anomaly"); assert.equal(g.exit_code, 1);
  });
}
test("no visible app is NO_APPS_VISIBLE, never green", () => {
  const g = gradeCustody({ apps: [], custody: {} });
  assert.equal(g.verdict, "NO_APPS_VISIBLE"); assert.equal(g.exit_code, 1);
});
test("mirroring puts the token in the environment only, never in an argument", async () => {
  const calls = [];
  const run = async (args, env) => { calls.push({ args, env }); return { code: 0 }; };
  const r = await mirrorApp({ run, token: "SECRET-TOKEN", app: { id: "aaaaaaaa", full_name: "o/ais-aaaaaaaa-x", name: "ais-aaaaaaaa-x", default_branch: "main" }, head: sha("1"), tmp: "/t" });
  assert.equal(r.ok, true); assert.equal(calls.length, 3);
  assert.ok(!JSON.stringify(calls.map((c) => c.args)).includes("SECRET-TOKEN"), "no token in any argv");
  assert.ok(calls.every((c) => c.env.GIT_CONFIG_VALUE_0.startsWith("AUTHORIZATION: basic ")));
  assert.ok(calls[2].args.includes(`https://github.com/${CUSTODY_REPO}.git`));
  assert.ok(calls[2].args.includes(`+${sha("1")}:refs/heads/aistudio/aaaaaaaa`));
});
test("a failed fetch or push is reported and never counted as mirrored", async () => {
  const failAt = (n) => { let i = 0; return async () => ({ code: ++i === n ? 1 : 0 }); };
  const app = { id: "aaaaaaaa", full_name: "o/x", name: "x", default_branch: "main" };
  assert.equal((await mirrorApp({ run: failAt(2), token: "t", app, head: sha("1"), tmp: "/t" })).ok, false);
  assert.equal((await mirrorApp({ run: failAt(3), token: "t", app, head: sha("1"), tmp: "/t" })).ok, false);
});
test("the beat carries the verdict and the counts", () => {
  const b = beatFor("sync:aistudio-app-custody", gradeCustody({ apps, custody: {} }), 3600, 1);
  assert.equal(b.verdict, "PENDING_INGEST"); assert.equal(b.metrics.behind, 2); assert.equal(b.interval_s, 3600);
});
test("the custody sync is a registered entity whose producer is the workflow", () => {
  const e = SYNC_ENTITIES.find((x) => x.entity_id === "sync:aistudio-app-custody");
  assert.ok(e); assert.equal(e.sync.home_status, "github-actions"); assert.equal(e.sync.probe.kind, "none");
});
