#!/usr/bin/env node
// Multi-AD OCI Always-Free VM.Standard.A1.Flex capacity probe & spend-capped gate (#7387, #8061).
//
// Enforces hard Always-Free spend caps (ocpus <= 4, memory_gb <= 24) and checks every
// Availability Domain in the target region via `oci compute compute-capacity-report create`.
// Prefers AD-1 when multiple ADs are AVAILABLE (co-located with surviving 50 GB volume).
//
// Exit codes:
//   0  at least one AD reports AVAILABLE for the requested Always-Free A1.Flex shape
//   75 EX_TEMPFAIL — all ADs checked cleanly, all report OUT_OF_HOST_CAPACITY
//   2  BLIND — CLI/auth/compartment error or invalid spend-cap request (fail-closed)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const ALWAYS_FREE_MAX_OCPUS = 4;
export const ALWAYS_FREE_MAX_MEM_GB = 24;
export const SHAPE = "VM.Standard.A1.Flex";
export const PREFERRED_AD_SUFFIX = "AD-1";

export function validateAlwaysFreeShape({ ocpus, memoryGb }) {
  if (!Number.isInteger(ocpus) || ocpus < 1 || ocpus > ALWAYS_FREE_MAX_OCPUS) {
    throw new Error(`REFUSED_SPEND_CAP: ocpus=${ocpus} exceeds Always-Free bound 1..${ALWAYS_FREE_MAX_OCPUS}`);
  }
  if (!Number.isInteger(memoryGb) || memoryGb < 1 || memoryGb > ALWAYS_FREE_MAX_MEM_GB) {
    throw new Error(`REFUSED_SPEND_CAP: memoryGb=${memoryGb} exceeds Always-Free bound 1..${ALWAYS_FREE_MAX_MEM_GB}`);
  }
}

export function buildCapacityReport({
  region,
  compartmentId,
  ocpus = 2,
  memoryGb = 12,
  adResults,
  nowMs = Date.now(),
}) {
  validateAlwaysFreeShape({ ocpus, memoryGb });
  if (!Array.isArray(adResults) || adResults.length === 0) {
    return {
      exitCode: 2,
      blind: true,
      availableAd: null,
      error: "no availability domains probed",
      results: [],
      events: [
        {
          source: "oci-a1-capacity-probe",
          kind: "oci-arm-capacity",
          subject: `${region || "unknown"}:all`,
          ts: nowMs,
          interval_s: 900,
          status: "BLIND",
          reason: "no availability domains probed",
        },
      ],
    };
  }

  const errors = adResults.filter((r) => r.error);
  const available = adResults
    .filter((r) => !r.error && r.status === "AVAILABLE")
    .map((r) => r.ad);

  // Prefer AD-1 (co-located with surviving 50 GB CSI block volume) when multiple ADs are available.
  available.sort((a, b) => {
    const aPref = a.endsWith(PREFERRED_AD_SUFFIX) ? 0 : 1;
    const bPref = b.endsWith(PREFERRED_AD_SUFFIX) ? 0 : 1;
    return aPref !== bPref ? aPref - bPref : a.localeCompare(b);
  });

  const availableAd = available[0] ?? null;
  const blind = availableAd === null && errors.length === adResults.length;
  const exitCode = availableAd !== null ? 0 : blind ? 2 : 75;

  const summary = {
    schema: "estate.oci-a1-capacity.v1",
    region,
    compartment_id: compartmentId,
    shape: SHAPE,
    ocpus,
    memory_gb: memoryGb,
    available_ad: availableAd,
    blind,
    results: adResults,
    checked_at_ms: nowMs,
  };
  const sha256 = createHash("sha256").update(JSON.stringify(summary)).digest("hex");

  const events = adResults.map((r) =>
    r.error
      ? {
          source: "oci-a1-capacity-probe",
          kind: "oci-arm-capacity",
          subject: r.ad,
          ts: nowMs,
          interval_s: 900,
          status: "BLIND",
          reason: String(r.error).slice(0, 180),
          evidence: { sha256 },
        }
      : {
          source: "oci-a1-capacity-probe",
          kind: "oci-arm-capacity",
          subject: r.ad,
          ts: nowMs,
          interval_s: 900,
          status: "DIRECT",
          value: {
            shape: SHAPE,
            ocpus,
            memory_gb: memoryGb,
            availability_status: r.status,
            available_count: r.available_count ?? null,
          },
          evidence: { sha256 },
        },
  );

  return { exitCode, blind, availableAd, summary, sha256, events };
}

function runOci(args, env) {
  const out = execFileSync("oci", args, {
    encoding: "utf8",
    timeout: 45_000,
    env: { OCI_CLI_PROFILE: "DEFAULT", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

export async function postEvents({ baseUrl, token, events }) {
  if (!token) return { posted: false, reason: "no LIVE_STATE_INGEST_TOKEN" };
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/append`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(events),
    signal: AbortSignal.timeout(10_000),
  });
  return { posted: res.ok, status: res.status };
}

async function main() {
  const args = process.argv.slice(2);
  const val = (flag, fb) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fb;
  };
  const compartmentId = val(
    "--compartment",
    process.env.OCI_COMPARTMENT_OCID ||
      "ocid1.compartment.oc1..aaaaaaaaynd3mq5nhnccywzbmwfdevpkmvyzwcsxm7kyevei5s72ikyge5oq",
  );
  const region = val("--region", process.env.OCI_REGION || "uk-london-1");
  const ocpus = Number.parseInt(val("--ocpus", "2"), 10);
  const memoryGb = Number.parseInt(val("--memory-gb", "12"), 10);
  const emitEdge = args.includes("--emit-edge");

  try {
    validateAlwaysFreeShape({ ocpus, memoryGb });
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }

  let ads = [];
  try {
    const adDoc = runOci(
      ["iam", "availability-domain", "list", "--compartment-id", compartmentId, "--output", "json"],
      process.env,
    );
    ads = (adDoc.data || []).map((d) => d.name).filter(Boolean);
  } catch (e) {
    console.error(`BLIND: failed to list ADs: ${String(e.stderr || e.message).trim().slice(0, 180)}`);
    process.exit(2);
  }

  const shapeJson = JSON.stringify([
    { instanceShape: SHAPE, instanceShapeConfig: { ocpus, memoryInGBs: memoryGb } },
  ]);
  const adResults = ads.map((ad) => {
    try {
      const rep = runOci(
        [
          "compute",
          "compute-capacity-report",
          "create",
          "--availability-domain",
          ad,
          "--compartment-id",
          compartmentId,
          "--shape-availabilities",
          shapeJson,
          "--output",
          "json",
        ],
        process.env,
      );
      const item = (rep?.data?.["shape-availabilities"] || [])[0] || {};
      return {
        ad,
        status: item["availability-status"] || "UNKNOWN",
        available_count: item["available-count"] ?? null,
        error: null,
      };
    } catch (e) {
      return {
        ad,
        status: "BLIND",
        available_count: null,
        error: String(e.stderr || e.message).trim().slice(0, 180),
      };
    }
  });

  const report = buildCapacityReport({ region, compartmentId, ocpus, memoryGb, adResults });
  if (emitEdge) {
    const baseUrl = process.env.LIVE_STATE_URL || "https://live.meridianlabs.cloud";
    const postRes = await postEvents({
      baseUrl,
      token: process.env.LIVE_STATE_INGEST_TOKEN,
      events: report.events,
    });
    report.edge_post = postRes;
  }
  console.log(JSON.stringify({ ...report.summary, sha256: report.sha256, exit_code: report.exitCode }, null, 2));
  process.exit(report.exitCode);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
