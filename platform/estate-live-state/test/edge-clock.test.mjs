import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EDGE_CLOCK, clockEvent, dueAt, runEdgeClock } from "../src/edge-clock.mjs";
import { eventProblem } from "../src/fold.mjs";

const MIN = 60000;
const T0 = 1_796_400_000_000; // 2026-12-04T13:20:00Z, a multiple of 5 minutes
const WORKFLOW = readFileSync(
  fileURLToPath(new URL("../../../.github/workflows/public-sites-edge.yml", import.meta.url)),
  "utf8",
);

test("the public-sites watch is due every 5th minute and at no other minute", () => {
  const due = [];
  for (let m = 0; m < 60; m++) if (dueAt(T0 + m * MIN).some((c) => c.event === "public-sites-watch")) due.push(m);
  assert.deepEqual(due, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
  assert.deepEqual(dueAt(Number.NaN), []);
  assert.deepEqual(dueAt(T0, [{ event: "x", every_min: 0 }]), [], "a zero period never fires");
});

test("a dispatch GitHub accepts is a DIRECT event the live state admits", async () => {
  const sent = [];
  const events = await runEdgeClock({}, T0, { dispatch: async (type, p) => (sent.push([type, p]), { ok: true }) });
  assert.deepEqual(sent, [["public-sites-watch", { clock: "edge", scheduled_ms: T0 }]]);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "DIRECT");
  assert.equal(eventProblem(events[0]), null);
});

test("a refused, throwing or unprovisioned dispatch is BLIND with its reason, never silent", async () => {
  const refused = await runEdgeClock({}, T0, { dispatch: async () => ({ ok: false, error: "dispatch HTTP 403" }) });
  const thrown = await runEdgeClock({}, T0, {
    dispatch: async () => {
      throw new Error("token mint HTTP 401");
    },
  });
  const none = await runEdgeClock({}, T0); // no FLEET_GH_APP_* in env
  for (const [evs, why] of [[refused, "403"], [thrown, "401"], [none, "not provisioned"]]) {
    assert.equal(evs[0].status, "BLIND");
    assert.ok(evs[0].reason.includes(why), evs[0].reason);
    assert.equal(eventProblem(evs[0]), null, "the live state must admit the BLIND event");
  }
});

test("each outcome is appended to the live-state Durable Object in one batch", async () => {
  const posts = [];
  const env = {
    LIVE_STATE: {
      idFromName: (n) => n,
      get: (id) => ({ fetch: async (req) => (posts.push([id, req.url, JSON.parse(await req.text())]), new Response("{}")) }),
    },
  };
  await runEdgeClock(env, T0, { dispatch: async () => ({ ok: true }) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], "estate");
  assert.equal(posts[0][1], "https://live-state/append");
  assert.equal(posts[0][2][0].subject, "public-sites-watch");
  assert.equal((await runEdgeClock(env, T0 + MIN, { dispatch: async () => ({ ok: true }) })).length, 0);
  assert.equal(posts.length, 1, "an off-minute appends nothing");
});

test("every clock entry has a workflow that listens for it and never redeploys a healthy edge", () => {
  for (const c of EDGE_CLOCK) {
    assert.equal(c.workflow, ".github/workflows/public-sites-edge.yml");
    assert.match(WORKFLOW, new RegExp(`repository_dispatch:\\s*\\n\\s*types: \\[[^\\]]*\\b${c.event}\\b`));
  }
  assert.match(
    WORKFLOW,
    /elif \[ "\$rc" -eq 0 \] && \[ "\$\{\{ github\.event_name \}\}" = "repository_dispatch" \]; then\s*\n\s*echo "need_heal=no"/,
    "a healthy probe on the 5-minute tick must not mint a token or redeploy",
  );
});

test("clockEvent bounds the reason and carries the period", () => {
  const e = clockEvent(EDGE_CLOCK[0], T0, { ok: false, error: "x".repeat(500) });
  assert.equal(e.reason.length, 200);
  assert.equal(e.interval_s, 300);
});
