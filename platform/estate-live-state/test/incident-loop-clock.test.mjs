// idp#9197: the edge clock wakes the incident loop at the minutes incident-loop.yml names.
// GitHub fired that 15-minute schedule about once a day on 2026-12-01..04.
import { test } from "node:test";
import assert from "node:assert/strict";
import { incidentTickDue, wakeIncidentLoop, INCIDENT_TICK_MINUTES } from "../src/incident-clock.mjs";
import { FleetExchangeDO } from "../src/fleet-exchange-do.mjs";

const at = (m) => Date.UTC(2026, 11, 4, 6, m, 0);

function memoryState() {
  const m = new Map();
  return { storage: { get: async (k) => m.get(k), put: async (k, v) => void m.set(k, v), list: async () => new Map(), delete: async (k) => m.delete(k) } };
}

test("the tick is due exactly at :04 :19 :34 :49", () => {
  assert.deepEqual([...INCIDENT_TICK_MINUTES], [4, 19, 34, 49]);
  for (let m = 0; m < 60; m++) assert.equal(incidentTickDue(at(m)), [4, 19, 34, 49].includes(m), `minute ${m}`);
  assert.equal(incidentTickDue(Number.NaN), false);
});

test("the edge's once-a-minute tick sends incident-loop-tick at a due minute and nothing otherwise", async () => {
  const sent = [];
  let now = at(19);
  const env = { __now: () => now, __incidentDispatch: async (type, payload) => (sent.push([type, payload]), { ok: true }) };
  const x = new FleetExchangeDO(memoryState(), env);
  await x.tick();
  assert.deepEqual(sent, [["incident-loop-tick", { scheduled_time: "2026-12-04T06:19:00.000Z" }]]);
  now = at(20);
  await x.tick();
  assert.equal(sent.length, 1, "minute 20 is not a tick");
});

test("an unprovisioned App is named, never a silent drop or a throw", async () => {
  const r = await wakeIncidentLoop({}, at(4));
  assert.equal(r.ok, false);
  assert.match(r.error, /not provisioned/);
});

test("a dispatch that throws is a verdict, not a crash", async () => {
  const r = await wakeIncidentLoop({ __incidentDispatch: async () => { throw new Error("HTTP 401"); } }, at(34));
  assert.deepEqual(r, { ok: false, error: "HTTP 401" });
});
