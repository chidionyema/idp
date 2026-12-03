import test from "node:test";
import assert from "node:assert/strict";
import { fold } from "../src/fold.mjs";
import {
  GREATER_BEAST_SCHEMA,
  projectGreaterBeast,
  renderGreaterBeastPanelHtml,
} from "../src/greater-beast.mjs";

const NOW = 1_796_295_000_000;

test("empty snapshot renders all six Greater Beast counters truthfully as BLIND, never fake zero", () => {
  const snap = fold([], NOW);
  const view = projectGreaterBeast(snap, NOW);

  assert.equal(view.schema, GREATER_BEAST_SCHEMA);
  assert.equal(view.overall_state, "BLIND");
  assert.equal(view.blind_counters.length, 6);
  for (const c of Object.values(view.counters)) {
    assert.equal(c.value, null);
    assert.equal(c.display, "--");
    assert.equal(c.state, "BLIND");
    assert.ok(typeof c.reason === "string" && c.reason.length > 0);
  }
});

test("live single-buffer snapshot computes exact six counters, atom lineage, ABYSS and Optimus verdicts", () => {
  const snap = fold(
    [
      {
        seq: 1,
        source: "continuity-store",
        kind: "will",
        subject: "reduction",
        ts: NOW - 5_000,
        interval_s: 300,
        status: "DIRECT",
        value: {
          total_instruction_history: 12,
          active_will_count: 4,
          verified_fulfilment_count: 6,
          unresolved_obligations_count: 4,
          continuity_violations_count: 1,
          conflicts: [],
          continuity_violations: [
            { mission_id: "m-stuck", state: "READY", reasons: ["non-terminal state READY stalled"] },
          ],
          active_will: [
            {
              mission_id: "m-1",
              instruction_id: "INS-8710",
              state: "EXECUTING",
              priority: "P0",
              runnable: true,
              in_conflict: false,
              takeover_needed: false,
              resource_id: "router-edge",
              last_checkpoint_digest: "abc123",
            },
          ],
        },
      },
      {
        seq: 2,
        source: "estate-discovery",
        kind: "discovery",
        subject: "topology",
        ts: NOW - 4_000,
        interval_s: 300,
        status: "DIRECT",
        value: {
          resources: [
            {
              id: "router-edge",
              resource_class: "models",
              status: "OPERATIONAL",
              verdict: "OK",
              declared_mobilisable: true,
              effective_mobilisable: true,
              authority_scope: "ci-secrets:cloudflare-router",
              actuator: "https://llm.meridianlabs.cloud/v1/chat/completions",
            },
            {
              id: "opaque-web-sessions",
              resource_class: "web-agents",
              status: "UNCONTROLLABLE",
              verdict: "UNPROBED-OK",
              declared_mobilisable: false,
              effective_mobilisable: false,
              authority_scope: "REFUSED:no-authorised-control-interface",
              actuator: "none",
            },
            {
              id: "spoofed-opaque",
              resource_class: "web-agents",
              status: "UNCONTROLLABLE",
              verdict: "OK",
              declared_mobilisable: true,
              effective_mobilisable: true,
              authority_scope: "REFUSED",
              actuator: "none",
            },
          ],
        },
      },
      {
        seq: 3,
        source: "optimus",
        kind: "optimus",
        subject: "beast.sovereign_kernel_operational",
        ts: NOW - 2_000,
        interval_s: 300,
        status: "DIRECT",
        value: 1,
      },
    ],
    NOW
  );

  const view = projectGreaterBeast(snap, NOW);
  assert.equal(view.overall_state, "REFUSED"); // continuity violation > 0
  assert.equal(view.blind_counters.length, 0);
  assert.equal(view.counters.total_instruction_history.value, 12);
  assert.equal(view.counters.active_will.value, 4);
  assert.equal(view.counters.verified_fulfilment.value, 6);
  assert.equal(view.counters.unresolved_obligations.value, 4);
  assert.equal(view.counters.mobilisable_resources.value, 1); // spoofed-opaque rejected!
  assert.equal(view.counters.continuity_violations.value, 1);
  assert.equal(view.mobilisable_resources.length, 1);
  assert.equal(view.mobilisable_resources[0].id, "router-edge");
  assert.equal(view.refused_resources.length, 2);
  assert.equal(view.atoms.length, 1);
  assert.equal(view.atoms[0].instruction_id, "INS-8710");
  assert.equal(view.abyss_interrupted.length, 1);
  assert.equal(view.optimus_verdicts.length, 1);
  assert.equal(view.optimus_verdicts[0].metric, "beast.sovereign_kernel_operational");
});

test("stale feeds fold to BLIND and never report stale counts as live", () => {
  const snap = fold(
    [
      {
        seq: 1,
        source: "continuity-store",
        kind: "will",
        subject: "reduction",
        ts: NOW - 900_000, // 900s old > 2 * 300s -> stale -> BLIND
        interval_s: 300,
        status: "DIRECT",
        value: {
          total_instruction_history: 99,
          active_will_count: 0,
          verified_fulfilment_count: 99,
          unresolved_obligations_count: 0,
          continuity_violations_count: 0,
        },
      },
    ],
    NOW
  );
  const view = projectGreaterBeast(snap, NOW);
  assert.equal(view.counters.total_instruction_history.state, "BLIND");
  assert.equal(view.counters.total_instruction_history.value, null);
  assert.match(view.counters.total_instruction_history.reason, /stale/);
});

test("renderGreaterBeastPanelHtml is token-pure (zero hex literals) and escapes untrusted HTML", () => {
  const snap = fold([], NOW);
  const view = projectGreaterBeast(snap, NOW);
  view.counters.active_will.reason = '<script>alert("xss")</script>';
  const html = renderGreaterBeastPanelHtml(view);

  assert.ok(html.includes("GREATER BEAST"));
  assert.ok(html.includes("LIVE WILLPOWER TO YIELD"));
  assert.ok(!html.includes("<script>"), "raw script tag leaked into HTML");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b/.test(html),
    false,
    "panel HTML must use CSS design tokens only, zero hardcoded hex colors"
  );
});
