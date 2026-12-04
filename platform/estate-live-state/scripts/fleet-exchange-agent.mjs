#!/usr/bin/env node
// One side of a verified fleet exchange (idp#7481 E2-E3), run inside a GitHub Actions job.
//
//   node scripts/fleet-exchange-agent.mjs worker     claim the request, answer it at main, report
//   node scripts/fleet-exchange-agent.mjs observer   read the file at the worker's commit itself, report
//   node scripts/fleet-exchange-agent.mjs ask <path> ask as this workflow and wait for the verified answer
//   node scripts/fleet-exchange-agent.mjs selftest   the Optimus measure: how many AC-X falsifiers pass
//
// Identity is the job's GitHub OIDC token (audience https://live.meridianlabs.cloud); this script holds
// no secret. Inputs come from the dispatch payload through env, never through the shell:
//   REQUEST_ID, QPATH, COMMIT (observer), EDGE (default https://live.meridianlabs.cloud),
//   LIVE_STATE_READ_TOKEN (ask only, to read the result back).
// Exit: 0 done (a duplicate delivery is done), 1 refused or failed, 2 BLIND (no OIDC in this job).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const AUDIENCE = "https://live.meridianlabs.cloud";
const ID_RE = /^fx-[0-9]{13}-[0-9a-f]{8}$/;
const PATH_RE = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/** The answer to "what does <path> say at <commit>": its bytes' sha256 and its declared name. */
export function answerFor(bytes, { commit, path }) {
  const text = Buffer.from(bytes).toString("utf8");
  const name = (text.match(/^name:\s*["']?([^"'\n#]+?)["']?\s*(#.*)?$/m) ?? [])[1] ?? "";
  return { commit, path, sha256: createHash("sha256").update(bytes).digest("hex"), name };
}

async function oidcToken() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const tok = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !tok) return null;
  const r = await fetch(`${url}&audience=${encodeURIComponent(AUDIENCE)}`, { headers: { Authorization: `bearer ${tok}` }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`OIDC token request HTTP ${r.status}`);
  return (await r.json()).value;
}

async function call(edge, path, { token, body, method = "POST" }) {
  const r = await fetch(`${edge}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  let data = {};
  try {
    data = await r.json();
  } catch {
    /* status carries the verdict */
  }
  return { status: r.status, data };
}

const git = (...args) => execFileSync("git", args, { encoding: "buffer", stdio: ["ignore", "pipe", "pipe"] });

/** optimus.fleet_exchange.falsifiers_passing: the AC-X falsifiers that pass, run from the repo root. */
function selftest() {
  const test = new URL("../test/fleet-exchange.test.mjs", import.meta.url).pathname;
  let out = "";
  try {
    out = execFileSync(process.execPath, ["--test", test], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  } catch (e) {
    out = String(e.stdout ?? "");
  }
  const pass = Number((out.match(/^# pass (\d+)$/m) ?? [])[1] ?? 0);
  console.log(`optimus.fleet_exchange.falsifiers_passing=${pass}`);
  return 0;
}

async function main() {
  const [role, askPath] = process.argv.slice(2);
  if (role === "selftest") return selftest();
  const edge = process.env.EDGE ?? AUDIENCE;
  const id = process.env.REQUEST_ID ?? "";
  const token = await oidcToken();
  if (!token) {
    console.log("BLIND   fleet-exchange  no OIDC in this job (needs permissions: id-token: write)");
    return 2;
  }
  if (role === "worker" || role === "observer") {
    const path = process.env.QPATH ?? "";
    if (!ID_RE.test(id) || !PATH_RE.test(path)) {
      console.log(`FAIL    fleet-exchange  refusing payload id=${JSON.stringify(id)} path=${JSON.stringify(path)}`);
      return 1;
    }
    if (role === "worker") {
      const claim = await call(edge, "/exchange/claim", { token, body: { id } });
      if (claim.status === 409) {
        console.log(`ok      fleet-exchange  ${id} already ${claim.data.state}; duplicate delivery, nothing applied`);
        return 0;
      }
      if (claim.status !== 200) {
        console.log(`FAIL    fleet-exchange  claim ${id} HTTP ${claim.status} ${claim.data.error ?? ""}`);
        return 1;
      }
      const commit = git("rev-parse", "HEAD").toString().trim();
      const ans = answerFor(readFileSync(path), { commit, path });
      const res = await call(edge, "/exchange/result", { token, body: { id, fence: claim.data.fence, answer: ans } });
      console.log(`${res.status === 200 ? "ok     " : "FAIL   "} fleet-exchange  answered ${id} commit=${commit} sha256=${ans.sha256} name=${JSON.stringify(ans.name)} HTTP ${res.status}`);
      return res.status === 200 ? 0 : 1;
    }
    const commit = process.env.COMMIT ?? "";
    if (!SHA_RE.test(commit)) {
      console.log(`FAIL    fleet-exchange  refusing commit ${JSON.stringify(commit)}`);
      return 1;
    }
    git("fetch", "-q", "--depth=1", "origin", commit);
    const observed = answerFor(git("show", `${commit}:${path}`), { commit, path });
    const res = await call(edge, "/exchange/verify", { token, body: { id, observed } });
    console.log(`${res.data.state === "VERIFIED" ? "ok     " : "FAIL   "} fleet-exchange  observed ${id} at ${commit}: ${res.data.state ?? res.data.error} HTTP ${res.status}`);
    return res.data.state === "VERIFIED" ? 0 : 1;
  }
  if (role === "ask") {
    const read = process.env.LIVE_STATE_READ_TOKEN;
    if (!PATH_RE.test(askPath ?? "") || !read) {
      console.log("FAIL    fleet-exchange  ask needs a .github/workflows path and LIVE_STATE_READ_TOKEN");
      return 1;
    }
    const t0 = Date.now();
    const asked = await call(edge, "/exchange/ask", { token, body: { question: { kind: "workflow-at-main", path: askPath } } });
    if (asked.status !== 201) {
      console.log(`FAIL    fleet-exchange  ask HTTP ${asked.status} ${asked.data.error ?? ""}`);
      return 1;
    }
    console.log(`ok      fleet-exchange  asked ${asked.data.id} digest=${asked.data.digest} state=${asked.data.state}`);
    // A bounded proof wait in CI, not a founder-facing poll: the founder screen is pushed over /ws.
    // The worker and observer are dispatched workflow runs, so the bound covers the hosted-runner
    // queue (run 47273746497 timed out at 480s with the worker run still queued). 19 minutes fits
    // the release job's 25 and stays inside the DO's 24-minute delivery window.
    const waitMs = Number(process.env.FLEET_EXCHANGE_WAIT_S || 1140) * 1000;
    let last = null;
    while (Date.now() - t0 < waitMs) {
      await new Promise((r) => setTimeout(r, 10_000));
      const list = await call(edge, "/exchange", { token: read, method: "GET" });
      const item = (list.data.items ?? []).find((x) => x.id === asked.data.id);
      if (item) last = item;
      if (item && ["VERIFIED", "VERIFY_FAILED", "EXPIRED"].includes(item.state)) {
        console.log(`${item.state === "VERIFIED" ? "ok     " : "FAIL   "} fleet-exchange  ${item.id} ${item.state} in ${Date.now() - t0}ms  asked_by=${item.asked_by} answered_by=${item.answered_by} checked_by=${item.checked_by}`);
        console.log(`        receipts  ${item.receipts.map((r) => r.stage).join(" > ")}`);
        console.log(`        elapsed   delivered=${item.elapsed_ms.delivered}ms answered=${item.elapsed_ms.answered}ms verified=${item.elapsed_ms.verified}ms redeliveries=${item.redeliveries} duplicates=${item.duplicates}`);
        return item.state === "VERIFIED" ? 0 : 1;
      }
    }
    console.log(`FAIL    fleet-exchange  ${asked.data.id} not settled in ${Math.round(waitMs / 1000)}s: state=${last?.state ?? "unknown"} attempts=${last?.attempts ?? "?"}`);
    if (last) console.log(`        receipts  ${last.receipts.map((r) => r.stage).join(" > ")}`);
    return 1;
  }
  console.log("usage: fleet-exchange-agent.mjs worker|observer|ask <path>");
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => {
    console.log(`FAIL    fleet-exchange  ${e.message}`);
    process.exit(1);
  });
}
