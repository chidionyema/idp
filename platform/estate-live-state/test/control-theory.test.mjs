// Falsifiers for the Whole-Estate Control-Theory Engine on Cloudflare Edge (live.meridianlabs.cloud).
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";
import {
  DEFAULT_CBF_CONFIG,
  checkQueueStability,
  evaluateCbf,
  identifyLinearDynamics,
  reconcileObservation,
  simulateMpcHorizon,
  superviseEstate,
  verifyLyapunovProgress,
  verifyObligationBalance,
} from "../src/control-theory.mjs";

function memoryState() {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) {
      const snapshot = new Map(m);
      try {
        return await fn(storage);
      } catch (e) {
        m.clear();
        for (const [k, v] of snapshot) m.set(k, v);
        throw e;
      }
    },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  return { storage, getWebSockets: () => [], acceptWebSocket() {}, _m: m };
}

function rig() {
  const obj = new EstateLiveStateDO(memoryState(), {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "r-secret",
    LIVE_STATE_INGEST_TOKEN: "i-secret",
    COMMIT_SHA: "ctrl-edge-proof",
  };
  const call = (path, { method = "GET", token, body } = {}) =>
    worker.fetch(
      new Request(`https://live.meridianlabs.cloud${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call };
}

test("CBF-7, Lyapunov, Queueing rho<1, and Obligation Conservation match canonical Rust meridian-control", () => {
  // Preemptive trigger before disk floor: h_disk = +500 > 0, h_dot + gamma*h = -400 + 250 = -150 < 0.
  const pre = evaluateCbf({
    disk_free_mb: 2000,
    disk_delta_mb_per_min: -400,
    swap_used_mb: 300,
    swap_delta_mb_per_min: 0,
    load_1m: 3.0,
    active_heavy_sessions: 1,
  });
  assert.equal(pre.safe_for_local_heavy_work, false);
  assert.equal(pre.h_disk, 500);
  assert.equal(pre.cbf_disk_margin, -150);
  assert.equal(pre.required_reflex, "PREEMPTIVE_CBF_OFFLOAD_TO_CLOUD_CI");

  // Non-finite fails closed as BLIND.
  assert.equal(evaluateCbf({ disk_free_mb: NaN }).blind, true);

  // Lyapunov RED + GREEN.
  assert.equal(verifyLyapunovProgress(10, 7, 1).ok, true);
  assert.equal(verifyLyapunovProgress(10, 9.5, 1).ok, false);

  // Queue stability RED + GREEN.
  assert.equal(checkQueueStability(4, 8).rho, 0.5);
  assert.equal(checkQueueStability(8, 8).ok, false);
  assert.equal(checkQueueStability(1, 0).ok, false);

  // Obligation conservation RED + GREEN.
  assert.equal(verifyObligationBalance({ u_prev: 3, n_accepted: 2, s_settled: 1, c_cancelled: 1, u_actual: 3 }).ok, true);
  assert.equal(verifyObligationBalance({ u_prev: 3, n_accepted: 0, s_settled: 0, c_cancelled: 0, u_actual: 2 }).ok, false);
});

test("Kalman observer overrules divergent internal agent claim with external oracle (Kimi #8882 failure class)", () => {
  const rec = reconcileObservation({
    prior_mean: 0.5,
    prior_variance: 0.25,
    y_internal: 1.0,
    internal_variance: 0.5,
    y_external: 0.0,
    external_variance: 0.01,
    divergence_threshold: 0.2,
  });
  assert.equal(rec.ok, true);
  assert.equal(rec.epistemic_divergence, true);
  assert.equal(rec.authoritative_source, "EXTERNAL_ORACLE_OVERRULED_INTERNAL_REPORT");
  assert.ok(rec.estimated_state < 0.05);
});

test("OLS system identification recovers exact burn slope and MPC certifies safe offload vs unsafe burn", () => {
  const sysid = identifyLinearDynamics([[0, 6000], [1, 5880], [2, 5760], [3, 5640]]);
  assert.equal(sysid.ok, true);
  assert.ok(Math.abs(sysid.slope_per_unit_t - -120) < 1e-9);

  const host = {
    disk_free_mb: 2600,
    disk_delta_mb_per_min: -300,
    swap_used_mb: 300,
    swap_delta_mb_per_min: 0,
    load_1m: 2.0,
    active_heavy_sessions: 1,
  };
  const d = { extra_disk_burn_mb_per_min: 0, extra_swap_growth_mb_per_min: 0, certifier_rate_multiplier: 1.0 };

  const unsafeRollout = simulateMpcHorizon({
    initial_host: host,
    arrival_rate_per_hr: 10,
    certifier_service_rate_per_hr: 8,
    control: { disk_reclaim_mb_per_min: 0, swap_relief_mb_per_min: 0, arrival_throttle_fraction: 0, dt_minutes: 1 },
    disturbance: d,
    config: DEFAULT_CBF_CONFIG,
    horizon_steps: 5,
  });
  assert.equal(unsafeRollout.horizon_safe, false);

  const safeRollout = simulateMpcHorizon({
    initial_host: host,
    arrival_rate_per_hr: 10,
    certifier_service_rate_per_hr: 8,
    control: { disk_reclaim_mb_per_min: 300, swap_relief_mb_per_min: 0, arrival_throttle_fraction: 0.5, dt_minutes: 1 },
    disturbance: d,
    config: DEFAULT_CBF_CONFIG,
    horizon_steps: 5,
  });
  assert.equal(safeRollout.horizon_safe, true);
  assert.equal(safeRollout.max_queue_rho, 0.625);
});

test("Edge HTTP /control/state fails closed unauthenticated, reports BLIND until continuity and survival telemetry is also ingested", async () => {
  const { call } = rig();
  assert.equal((await call("/control/state")).status, 401);
  assert.equal((await call("/control/evaluate", { method: "POST", body: {} })).status, 401);

  // Empty live state must report BLIND honestly — never SAFE!
  const emptyRes = await call("/control/state", { token: "r-secret" });
  assert.equal(emptyRes.status, 200);
  const emptyBody = await emptyRes.json();
  assert.equal(emptyBody.decision.overall_status, "BLIND");
  assert.equal(emptyBody.receipt_sha256.length, 64);

  // Ingest live 7-domain telemetry through EstateLiveStateDO /append
  const now = Date.now();
  const ev = (subject, value) => ({
    source: "control-probe",
    kind: "control",
    subject,
    ts: now,
    status: "DIRECT",
    value,
    interval_s: 900,
  });
  const w = await call("/append", {
    method: "POST",
    token: "i-secret",
    body: [
      ev("obligations", { u_prev: 3, n_accepted: 2, s_settled: 1, c_cancelled: 1, u_actual: 3 }),
      ev("workforce", { active_agents: 4, stagnant_agents: 0, fit_lanes: 3 }),
      ev("host", { disk_free_mb: 5000, disk_delta_mb_per_min: -50, swap_used_mb: 200, swap_delta_mb_per_min: 10, load_1m: 2.5, active_heavy_sessions: 1 }),
      ev("delivery", { arrival_rate_per_hr: 4, certifier_service_rate_per_hr: 8, prev_defect_potential: 10, curr_defect_potential: 7, min_lyapunov_drop: 1 }),
      ev("economics", { budget_remaining_minor: 5000, billing_class_collisions: 0 }),
      ev("attention", { pending_founder_interrupts: 1, max_founder_interrupts: 3 }),
      ev("infra", { cloud_provider_count: 2 }),
    ],
  });
  assert.equal(w.status, 200);

  const liveRes = await call("/control/state", { token: "r-secret" });
  assert.equal(liveRes.status, 200);
  const liveBody = await liveRes.json();
  assert.equal(liveBody.decision.overall_status, "BLIND");
  assert.equal(liveBody.decision.invariants.obligations_conserved, true);
  assert.equal(liveBody.decision.invariants.cbf_safe, true);
  assert.equal(liveBody.decision.invariants.lyapunov_convergent, true);
  assert.equal(liveBody.decision.invariants.queue_stable, true);
  assert.equal(liveBody.decision.directives.length, 7);
  const capacity={schema:"meridian.continuity.capacity.v2",dimensions:["cpu"],
    groups:[{id:"quota",capacity:{cpu:3},reserved:{cpu:0},domains:[],observed_at_ms:now}],
    pools:["a","b"].map(id=>({id,groups:["quota"],capacity:{cpu:1},reserved:{cpu:0},domains:[id],ready:true,observed_at_ms:now})),
    services:[{id:"control",minimum:1,desired:1,per_unit:{cpu:1},eligible_pools:["a","b"]}]};
  const survival={observed_at_ms:now,failure_lower_ms:1800000,detect_upper_ms:60000,decide_upper_ms:60000,recover_upper_ms:720000};
  const extra=await call("/append",{method:"POST",token:"i-secret",body:[ev("continuity",capacity),ev("survival",survival)]});
  assert.equal(extra.status,200);
  const qualified=await (await call("/control/state",{token:"r-secret"})).json();
  assert.equal(qualified.decision.overall_status,"SAFE");
  assert.equal(qualified.decision.continuity.operational_certified,false);

  // POST /control/evaluate MPC counterfactual endpoint
  const evalRes = await call("/control/evaluate", {
    method: "POST",
    token: "r-secret",
    body: {
      mode: "mpc",
      initial_host: { disk_free_mb: 2600, disk_delta_mb_per_min: -300, swap_used_mb: 300, swap_delta_mb_per_min: 0, load_1m: 2, active_heavy_sessions: 1 },
      arrival_rate_per_hr: 10,
      certifier_service_rate_per_hr: 8,
      control: { disk_reclaim_mb_per_min: 300, swap_relief_mb_per_min: 0, arrival_throttle_fraction: 0.5, dt_minutes: 1 },
      disturbance: { extra_disk_burn_mb_per_min: 0, extra_swap_growth_mb_per_min: 0, certifier_rate_multiplier: 1.0 },
      horizon_steps: 5,
    },
  });
  assert.equal(evalRes.status, 200);
  const evalBody = await evalRes.json();
  assert.equal(evalBody.result.horizon_safe, true);
  assert.equal(superviseEstate({}).overall_status, "BLIND");
});
