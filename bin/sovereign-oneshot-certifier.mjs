#!/usr/bin/env node
// bin/sovereign-oneshot-certifier.mjs -- single-command sweeper & certifier (I-9220, founder
// attachment 2026-12-04; the attachment's bin/sovereign_oneshot_certifier.py, ported because new
// Python is refused by the estate's 2026-10-30 language law). Delivers:
//   #7799/#7819  Chronos meta-fitness: a fault canary the detector must catch, a healthy control it
//                must pass; a detector that passes the fault fails itself
//   #7481/#8133  peer-frame negative suite: replay, forged HMAC, stale timestamp, vendor-named peer
//   #9048        live release probes (--live-probes): HTTP 200 and no mock markers
//   #8410        Meridian model export: verified completed instructions -> JSONL + SHA-256 manifest
//   ask 7        agy recovery: every agy/antigravity ref, with its unlanded commit count vs main
//
//   node bin/sovereign-oneshot-certifier.mjs [--live-probes] [--out DIR]
//   Development diagnostics only: no universal production proof is collected by this program.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const FORBIDDEN_MOCK_MARKERS = ["Sister Beatrice", "Unitree B2", "INITIAL_SPECIALIST_FLEET", "89.5%"];
const VENDOR_PEER = /^(claude-|chatgpt-|gemini-|kimi-)/i;

export function assertQuarantine(path) {
  const s = String(path);
  if (s.includes("/.estate/") || s.endsWith("/estate.db")) throw new Error(`HISTORY_QUARANTINE_VIOLATION: ${s}`);
}

export function runChronosSelfCanary(detector) {
  const caught = !detector({ endpoint: "canary://fault-injection", http_status: 530, merkle_valid: false });
  const passedHealthy = detector({ endpoint: "canary://healthy", http_status: 200, merkle_valid: true });
  return {
    check: "CHRONOS_META_SELF_FITNESS_7799",
    stage_badge: "DEVELOPMENT_STAGE_CONCEPT -- NOT PRODUCTION DEPLOYED",
    canary_fault_caught: caught,
    healthy_control_passed: passedHealthy,
    ok: caught && passedHealthy,
  };
}

export const defaultFitnessDetector = (s) => Number(s.http_status) === 200 && Boolean(s.merkle_valid);

const canon = (v) => JSON.stringify(v, Object.keys(v ?? {}).sort());

export function runFleetNegativeTests(secret = "fleet-7481-test-key", nowSec = Math.floor(Date.now() / 1000)) {
  const seen = new Set();
  const mac = (actor, ts, nonce, payload) => createHmac("sha256", secret).update(`${actor}:${ts}:${nonce}:${canon(payload)}`).digest("hex");
  const verify = (f) => {
    const actor = String(f.actor_role ?? "");
    if (VENDOR_PEER.test(actor)) return [false, "REJECT_VENDOR_COLONISED_PEER"];
    if (Math.abs(nowSec - Number(f.ts ?? 0)) > 60) return [false, "REJECT_EXPIRED_TIMESTAMP"];
    const nonce = String(f.nonce ?? "");
    if (!nonce || seen.has(nonce)) return [false, "REJECT_REPLAY_NONCE"];
    const want = Buffer.from(mac(actor, f.ts, nonce, f.payload), "hex");
    const got = Buffer.from(String(f.hmac ?? ""), "hex");
    if (want.length !== got.length || !timingSafeEqual(want, got)) return [false, "REJECT_INVALID_HMAC"];
    seen.add(nonce);
    return [true, "ACCEPTED"];
  };
  const payload = { mission: "#8133", evidence: "3_PROOF_REQUEST" };
  const good = { actor_role: "role:verifier", ts: nowSec, nonce: "n-1", payload, hmac: mac("role:verifier", nowSec, "n-1", payload) };
  const pos = verify(good);
  const replay = verify(good);
  const forged = verify({ ...good, nonce: "n-2", hmac: "0".repeat(64) });
  const stale = verify({ ...good, nonce: "n-3", ts: nowSec - 900, hmac: mac("role:verifier", nowSec - 900, "n-3", payload) });
  const vendor = verify({ ...good, nonce: "n-4", actor_role: "claude-forge", hmac: mac("claude-forge", nowSec, "n-4", payload) });
  const ok =
    pos[0] &&
    !replay[0] && replay[1] === "REJECT_REPLAY_NONCE" &&
    !forged[0] && forged[1] === "REJECT_INVALID_HMAC" &&
    !stale[0] && stale[1] === "REJECT_EXPIRED_TIMESTAMP" &&
    !vendor[0] && vendor[1] === "REJECT_VENDOR_COLONISED_PEER";
  return { check: "FLEET_7481_NEGATIVE_SUITE_AND_8133_BUS", ok, negative_cases_verified: 4 };
}

export async function verifyWebsiteRelease(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { headers: { "User-Agent": "genesis-release-certifier/1.0" }, signal: AbortSignal.timeout(6000) });
    const html = await res.text();
    const mock = FORBIDDEN_MOCK_MARKERS.filter((m) => html.includes(m));
    return { url, http_status: res.status, mock_contamination: mock, ok: res.status === 200 && mock.length === 0 };
  } catch (e) {
    return { url, http_status: 0, error: String(e?.message ?? e), ok: false };
  }
}

export async function exportMeridianModelDataset(dbPath, outDir) {
  assertQuarantine(dbPath);
  mkdirSync(outDir, { recursive: true });
  const records = [];
  let source = "absent";
  if (existsSync(dbPath)) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    source = "genesis.db";
    for (const r of db
      .prepare("SELECT id, intent, proposed_action, verified_outcome FROM otto_instructions WHERE status = 'COMPLETED' ORDER BY updated_at DESC")
      .all()) {
      records.push({
        instruction_id: r.id,
        messages: [
          { role: "system", content: "Meridian Sovereign Deterministic Planner (Ring 0/1)" },
          { role: "user", content: r.intent },
          { role: "assistant", content: JSON.stringify({ action: r.proposed_action, verified_outcome: r.verified_outcome }) },
        ],
      });
    }
    db.close();
  }
  const raw = records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
  const jsonl = join(outDir, "meridian-sovereign-sft-v1.jsonl");
  writeFileSync(jsonl, raw);
  const manifest = {
    issue: "#8410",
    exporter: "meridian-sovereign-distiller-v1",
    source,
    records_exported: records.length,
    artifact_jsonl: jsonl,
    sha256: createHash("sha256").update(raw).digest("hex"),
    dual_home_targets: ["r2://meridian-models/sft-v1/", "oci://meridian-uk-london-1/models/sft-v1/"],
    exported_at_utc: Math.floor(Date.now() / 1000),
  };
  writeFileSync(join(outDir, "meridian-export-manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

export function harvestOrphanedAgyWork() {
  let refs = [];
  try {
    refs = execFileSync("git", ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/", "refs/remotes/"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    refs = [];
  }
  const agy = refs.filter((l) => /agy|antigravity|7799|7819/i.test(l));
  const unlanded = agy.map((l) => {
    const [ref] = l.split(" ");
    let ahead = null;
    try {
      ahead = Number(execFileSync("git", ["rev-list", "--count", `origin/main..${ref}`], { encoding: "utf8" }).trim());
    } catch {
      ahead = null;
    }
    return { ref, commits_not_on_main: ahead };
  });
  return {
    ask: "RECOVER_AND_CONTINUE_ALL_AGY_WORK",
    discovered_agy_refs: unlanded,
    linked_merged_unproven_prs: ["#9063 (#7819)", "#9093 (#7799)"],
    next_deterministic_transition: "verify_three_proofs -> POST https://lightspeed.meridianlabs.cloud/v1/submissions",
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const outIdx = argv.indexOf("--out");
  const out = outIdx >= 0 ? argv[outIdx + 1] : "/tmp/meridian-model-export-8410";
  const report = {
    chronos_7799_7819: runChronosSelfCanary(defaultFitnessDetector),
    fleet_7481_8133: runFleetNegativeTests(),
    meridian_export_8410: await exportMeridianModelDataset(env.GENESIS_DB_PATH || "/var/lib/genesis/genesis.db", out),
    agy_continuity: harvestOrphanedAgyWork(),
    live_release_9048: [],
  };
  if (argv.includes("--live-probes")) {
    for (const u of [
      "https://meridianlabs.cloud",
      "https://genesis-founder-surface.pages.dev",
      "https://concierge.meridianlabs.cloud/healthz",
      "https://lightspeed.meridianlabs.cloud/v1/onboarding/bootstrap",
    ]) {
      report.live_release_9048.push(await verifyWebsiteRelease(u));
    }
  }
  const diagnosticOk = report.chronos_7799_7819.ok && report.fleet_7481_8133.ok &&
    report.live_release_9048.length === 4 && report.live_release_9048.every((c) => c.ok);
  // A synthetic detector and HTTP page probes cannot establish real effects, universal
  // surface coverage, or independent production evidence. Do not certify even if they pass.
  report.production_certification = {
    status: "NOT_CERTIFIED",
    diagnostics_ok: diagnosticOk,
    reason: "MISSING_INDEPENDENT_EFFECT_PROOFS_AND_SURFACE_COVERAGE",
  };
  console.log(JSON.stringify(report, null, 2));
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
