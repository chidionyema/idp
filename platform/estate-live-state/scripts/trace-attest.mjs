#!/usr/bin/env node
// Attest to the trace spine as this GitHub Actions run, with its own OIDC identity (#8415).
// No imports: it runs in any workflow with `id-token: write` and plain Node.
//
//   node scripts/trace-attest.mjs execution     merge-when-green: the PRs this run landed ($LANDED_FILE,
//                                               one number per line) and its outcome ($OUTCOME)
//   node scripts/trace-attest.mjs observation   IO (context-index): one evidence event, $TRACE_EVENT_JSON
//
// The run id, event and actor are read by the edge from the verified token, never from this body.
// Exit: 0 attested, 1 refused, 2 BLIND (no OIDC in this job, edge unreachable). A failure here must
// never fail the work it reports on: callers run it with continue-on-error.

import { readFileSync } from "node:fs";

const EDGE = process.env.TRACE_EDGE_URL ?? "https://live.meridianlabs.cloud";
const AUDIENCE = "https://live.meridianlabs.cloud";

export async function oidcToken() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) return null;
  const r = await fetch(`${url}&audience=${encodeURIComponent(AUDIENCE)}`, { headers: { authorization: `Bearer ${bearer}` } });
  if (!r.ok) return null;
  return (await r.json()).value ?? null;
}

export async function attest(body) {
  const token = await oidcToken();
  if (!token) return { code: 2, line: "BLIND   attest  no OIDC token in this job (needs permissions: id-token: write)" };
  try {
    const r = await fetch(`${EDGE}/api/trace/attest`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await r.text();
    return r.ok ? { code: 0, line: `ok      attest  ${body.type} ${text.slice(0, 300)}`, body: JSON.parse(text) } : { code: 1, line: `FAIL    attest  ${body.type} HTTP ${r.status} ${text.slice(0, 300)}` };
  } catch (e) {
    return { code: 2, line: `BLIND   attest  ${String(e?.message ?? e)}` };
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2];
  let body;
  if (mode === "execution") {
    let landed = [];
    try {
      landed = readFileSync(process.env.LANDED_FILE ?? "/dev/null", "utf8").split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      landed = [];
    }
    body = { type: "execution", landed, outcome: process.env.OUTCOME ?? "unknown" };
  } else if (mode === "observation") {
    const e = JSON.parse(process.env.TRACE_EVENT_JSON ?? "{}");
    const now = Date.now();
    body = { type: "observation", events: [{ ...e, t: e.t ?? { occurred: now, observed: now } }] };
  } else {
    console.log("usage: trace-attest.mjs execution|observation");
    process.exit(2);
  }
  const out = await attest(body);
  console.log(out.line);
  process.exit(out.code);
}
