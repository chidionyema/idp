import test from "node:test";
import assert from "node:assert/strict";
import { FLEET_REACTOR_SCHEMA, SESSION_STALE_MS, projectFleetReactor } from "../src/fleet-reactor.mjs";

test("projectFleetReactor: projects AgentSessionDO sessions, WSS steer controls, blast radius, and zero polling", () => {
  const now = 1_700_000_000_000;
  const snap = {
    schema: "estate-live-state.v1",
    subjects: {
      "agent-session:cloud-worker-1": {
        status: "DIRECT",
        ts: now - 15_000,
        value: { agent: "legion-worker", model: "minimax-m2.7", authority: "cloud", status: "RUNNING", mission: "verify deployment" },
      },
      "agent-session:cloud-worker-stale": {
        status: "DIRECT",
        ts: now - SESSION_STALE_MS - 60_000,
        value: { agent: "legion-worker", model: "minimax-m2.7", authority: "cloud", status: "INTERRUPTED", mission: "paused lane" },
      },
      "legion-lane:lane-42": {
        status: "DIRECT",
        ts: now - 5_000,
        value: { state: "active", owner: "worker-42" },
      },
      "host:cloudflare-edge": {
        status: "DIRECT",
        ts: now - 10_000,
        value: { ok: true },
      },
    },
  };

  const fleet = projectFleetReactor(snap, now);
  assert.equal(fleet.schema, FLEET_REACTOR_SCHEMA);
  assert.equal(fleet.transport.mode, "wss-push");
  assert.equal(fleet.transport.polling_interval_ms, 0);
  assert.equal(fleet.summary.workforce_status, "DIRECT");
  assert.equal(fleet.summary.sessions_total, 2);
  assert.equal(fleet.summary.sessions_running, 1);
  assert.equal(fleet.summary.sessions_interrupted, 1);
  assert.equal(fleet.summary.sessions_stale, 1);
  assert.equal(fleet.summary.lanes_total, 1);
  assert.equal(fleet.summary.hosts_total, 1);

  const active = fleet.sessions.find((s) => s.session_id === "cloud-worker-1");
  assert.equal(active.stale, false);
  assert.equal(active.steerable, true);
  assert.equal(active.controls.ws, "/sessions/cloud-worker-1/ws");
  assert.equal(active.controls.steer, "/sessions/cloud-worker-1/steer");
  assert.equal(active.controls.interrupt, "/sessions/cloud-worker-1/interrupt");
  assert.equal(active.controls.resume, "/sessions/cloud-worker-1/resume");

  const stale = fleet.sessions.find((s) => s.session_id === "cloud-worker-stale");
  assert.equal(stale.stale, true);

  assert.ok(fleet.blast_radius["edge:agent-session-do"].includes("session:cloud-worker-1"));
  assert.ok(fleet.blast_radius["edge:live-state-do"].includes("lane:lane-42"));
});

test("projectFleetReactor: empty snapshot reports BLIND workforce honestly, never green", () => {
  const fleet = projectFleetReactor({ subjects: {} }, 1_700_000_000_000);
  assert.equal(fleet.summary.workforce_status, "BLIND");
  assert.equal(fleet.summary.sessions_total, 0);
  assert.equal(fleet.topology.nodes.find((n) => n.id === "edge:agent-session-do").status, "BLIND");
});
