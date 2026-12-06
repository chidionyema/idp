import test from "node:test";
import assert from "node:assert/strict";
import {
  CANONICAL_18_SQUAD_DESIGN,
  LEGION_MUSTER_SCHEMA,
  REQUIRED_SEVEN_AXES,
  WILL_DIST_AEI_SCHEMA,
  projectLegionMusterSurface,
  projectWillDistAeiSurface,
} from "../src/will-dist-aei-projector.mjs";

test("WILL-DIST v2 projector enforces all 7 AEI-2300 axes and 6 truthfulness gates on direct snapshot", () => {
  const now = 1_765_030_000_000;
  const snap = {
    subjects: {
      "will-dist:hypergraph": {
        status: "DIRECT",
        last_seen_ts: now - 5000,
        value: {
          regime: "NOMINAL",
          conserved: true,
          wal_tip_sha256: "a".repeat(64),
          total_cost: 4200,
          budget_ceiling: 20000,
          workers: [
            { worker_id: "w1", quad_urn: "urn:quad:role:coder:1", domain: "engineering", dof_level: 1, healthy: true, quarantined: false },
            { worker_id: "w2", quad_urn: "urn:quad:role:verifier:1", domain: "governance", dof_level: 0, healthy: false, quarantined: true },
          ],
          obligations: [
            { id: "O01", programme: "Core", evidence_tier: "OPERATING_PROVEN", source_link: "idp#8415", settled: true },
            { id: "O02", programme: "Core", evidence_tier: "BUILT_PENDING_CUTOVER", source_link: "idp#9172", settled: false },
          ],
          atoms: [{ id: "atom-1", kind: "obligation.settled" }],
        },
      },
    },
  };
  const proj = projectWillDistAeiSurface(snap, now);
  assert.equal(proj.schema, WILL_DIST_AEI_SCHEMA);
  assert.equal(proj.seven_axes_complete, true);
  assert.deepEqual(Object.keys(proj.seven_axes), [...REQUIRED_SEVEN_AXES]);
  assert.equal(proj.six_gates_passed, true);
  assert.equal(proj.proof_sha256.length, 64);
  assert.equal(proj.seven_axes.state.obligations[0].state_color, "green");
  assert.equal(proj.seven_axes.state.obligations[1].state_color, "amber");
  assert.ok(proj.broken_attention.includes("worker:w2"));
});

test("negative falsifier: BLIND will-dist feed never renders green and halts all worker motion", () => {
  const snap = {
    subjects: {
      "will-dist:hypergraph": {
        status: "BLIND",
        value: {
          workers: [{ worker_id: "w1", quad_urn: "urn:quad:role:coder:1", healthy: true, quarantined: false }],
          obligations: [{ id: "O01", evidence_tier: "OPERATING_PROVEN", source_link: "idp#8415", settled: true }],
        },
      },
    },
  };
  const proj = projectWillDistAeiSurface(snap, 1_765_030_000_000);
  assert.equal(proj.six_gates_passed, true);
  assert.equal(proj.seven_axes.state.obligations[0].state_color, "grey");
  assert.equal(proj.seven_axes.identity.workers[0].motion_live, false);
  assert.ok(proj.broken_attention.includes("will-dist:hypergraph:BLIND"));
});

test("Legion Muster projects all 18 canonical squads with truthful blindness", () => {
  assert.equal(CANONICAL_18_SQUAD_DESIGN.length, 18);
  const blind = projectLegionMusterSurface({ subjects: {} }, 1_765_030_000_000);
  assert.equal(blind.schema, LEGION_MUSTER_SCHEMA);
  assert.equal(blind.feed_status, "BLIND");
  assert.equal(blind.squads.length, 18);
  assert.equal(blind.truthful_blindness_ok, true);
  assert.equal(blind.counters.live_ready.state, "BLIND");
  assert.equal(blind.squads.every((s) => s.state_color !== "green" && s.motion_live === false), true);
});
