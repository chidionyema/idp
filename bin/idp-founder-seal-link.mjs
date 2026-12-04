#!/usr/bin/env node
// idp-founder-seal-link -- one Telegram button that asks the founder to approve exact pull requests
// with Face ID (idp#9141).
//
//   node bin/idp-founder-seal-link.mjs --change "<what is approved, in words>" --pr 9119 [--pr 9136 ...]
//
// It reads each PR's CURRENT head from GitHub (gh api), pins them in an idp-founder-approval-v1
// manifest, and prints the link https://live.meridianlabs.cloud/seal#<manifest>. With
// TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT set (the estate's SEED_HERMES_TELEGRAM_* secrets in Actions)
// it sends the founder one button. The manifest travels in the URL fragment, which no server sees.
// Nothing here can approve anything: only the founder's Face ID over this manifest mints the grant,
// and a head that moves after the tap is not covered by it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { canonicalApprovalPayload } from "../platform/founder-passkey/batch-grant-do.mjs";

const SEAL_URL = process.env.FOUNDER_SEAL_URL || "https://live.meridianlabs.cloud/seal";
const REPO = process.env.GITHUB_REPOSITORY || "chidionyema/idp";
const TTL_SECONDS = 600; // the grant contract's ceiling; the founder taps within 10 minutes

function fail(msg) {
  process.stderr.write(`REFUSED founder-seal-link: ${msg}\n`);
  process.exit(2);
}

export function parseArgs(argv) {
  const out = { prs: [], change: "", send: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pr") out.prs.push(Number(argv[++i]));
    else if (a === "--change") out.change = String(argv[++i] ?? "");
    else if (a === "--no-send") out.send = false;
    else fail(`unknown argument ${a}`);
  }
  if (out.prs.length < 1 || out.prs.length > 5 || out.prs.some((n) => !Number.isInteger(n) || n <= 0)) {
    fail("name 1 to 5 pull requests with --pr <number>");
  }
  if (!out.change || out.change.length > 250 || /[\r\n\x00-\x1f]/.test(out.change)) {
    fail("--change is one line of at most 250 characters");
  }
  return out;
}

const gh = (path, jq) =>
  execFileSync("gh", ["api", path, "--jq", jq], { encoding: "utf8", timeout: 20_000 }).trim();

export function buildManifest({ change, targets, baseSha, now = new Date() }) {
  const sorted = [...targets].sort((a, b) => a.pr - b.pr);
  const content = createHash("sha256")
    .update(sorted.map((t) => `${t.pr}@${t.head}`).join("\n"))
    .digest("hex");
  return {
    version: "idp-founder-approval-v1",
    requestedAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    baseSha,
    contentSha256: content,
    change,
    targets: sorted,
  };
}

/** The id the worker gives the grant this manifest mints (batch-grant-do.mjs mint()). */
export function grantIdFor(manifest) {
  const hex = createHash("sha256").update(canonicalApprovalPayload(manifest)).digest("hex");
  return `bg-${hex.slice(0, 16)}`;
}

/** The line the seal gate (bin/idp-seal-gate.mjs) reads. It is an index, not an approval: the gate
 * reads the grant itself, which exists only once the founder's Face ID signs this manifest. */
export function grantIndexLine(manifest, pr) {
  const t = manifest.targets.find((x) => x.pr === pr);
  return `founder-seal grant=${grantIdFor(manifest)} pr=${pr} head=${t.head} -- waiting for the founder's Face ID; this line approves nothing by itself.`;
}

async function postIndex(manifest) {
  for (const t of manifest.targets) {
    try {
      execFileSync("gh", ["api", `repos/${REPO}/issues/${t.pr}/comments`, "-f", `body=${grantIndexLine(manifest, t.pr)}`], {
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (err) {
      fail(`could not post the grant index on PR #${t.pr}: ${String(err.stderr || err.message).trim()}`);
    }
  }
}

export function sealLink(manifest, enrollmentCommit) {
  const blob = Buffer.from(
    JSON.stringify({ manifest, enrollment_commit: enrollmentCommit, ttl_seconds: TTL_SECONDS }),
  ).toString("base64url");
  return `${SEAL_URL}#${blob}`;
}

async function sendTelegram(text, url) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT;
  if (!token || !chat) return "not sent: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT not set here";
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chat,
      text,
      reply_markup: { inline_keyboard: [[{ text: "Approve with Face ID", url }]] },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  return `telegram ${res.status}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targets = args.prs.map((pr) => ({ pr, head: gh(`repos/${REPO}/pulls/${pr}`, ".head.sha") }));
  const baseSha = gh(`repos/${REPO}/commits/main`, ".sha");
  const manifest = buildManifest({ change: args.change, targets, baseSha });
  const url = sealLink(manifest, baseSha);
  process.stdout.write(`${url}\n`);
  if (args.send) {
    await postIndex(manifest);
    const text = `${args.change}\n${targets.map((t) => `PR #${t.pr}`).join(", ")} -- one tap, valid 10 minutes.`;
    process.stderr.write(`${await sendTelegram(text, url)}\n`);
  }
}

// Optimus: can a founder grant be minted WITHOUT the founder's passkey? 1 before idp#9141, 0 after.
async function optimus() {
  const { default: worker, BatchGrantDO } = await import("../platform/estate-live-state/src/index.mjs");
  const map = new Map();
  const storage = {
    get: async (k) => map.get(k),
    put: async (k, v) => void map.set(k, v),
    transaction: async (fn) => fn(storage),
  };
  const grants = new BatchGrantDO({ storage }, {});
  const env = {
    LIVE_STATE_INGEST_TOKEN: "t",
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ credentials: [] }) }) },
    BATCH_GRANTS: { idFromName: (n) => n, get: () => ({ fetch: (r) => grants.fetch(r) }) },
  };
  const manifest = buildManifest({
    change: "optimus probe",
    targets: [{ pr: 1, head: "1".repeat(40) }],
    baseSha: "a".repeat(40),
  });
  const res = await worker.fetch(
    new Request("https://live.meridianlabs.cloud/auth/passkey/grant/mint", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ manifest, enrollment_commit: "c".repeat(40), ttl_seconds: 300 }),
    }),
    env,
  );
  process.stdout.write(`optimus.founder.grants_mintable_without_passkey ${res.status === 201 ? 1 : 0}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (process.argv.includes("--optimus") ? optimus() : main()).catch((err) => fail(err.message));
}
