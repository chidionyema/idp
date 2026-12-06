// Drain the founder's Meridian-Direct-Inbox and AI Studio prompts (idp#9260), run by aistudio-drive-sync.
//   node scripts/drive-direct-inbox.mjs   GOOGLE_OAUTH_ACCESS_TOKEN, LIVE_STATE_INGEST_TOKEN, DRIVE_OWNER_EMAIL
// A throw-away lightspeed.custody grant is minted with the ingest credential for the run and revoked after.
// An inbox the service account cannot see prints BLIND and exits 0: the sync's own verdict is not this job's.
import { drainDirectInbox, driveClient } from "../src/drive-direct-inbox.mjs";

const BASE = (process.env.LIVE_STATE_BASE ?? "https://live.meridianlabs.cloud").replace(/\/+$/, "");
const LS = (process.env.LIGHTSPEED_BASE ?? "https://lightspeed.meridianlabs.cloud").replace(/\/+$/, "");
const token = process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? "";
const ingest = process.env.LIVE_STATE_INGEST_TOKEN ?? "";
const owner = process.env.DRIVE_OWNER_EMAIL ?? "";
if (!token || !ingest || !owner) { console.log("BLIND   drive-inbox  needs the Google token, the ingest credential and DRIVE_OWNER_EMAIL"); process.exit(0); }

const call = async (path, bearer, body) => {
  const r = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const minted = await call("/v1/mcp/grants", ingest, { principal: "aistudio-drive-inbox", tools: ["lightspeed.custody"], prefix: "chidionyema/idp", tier: 1, ttl_days: 1 });
if (minted.status !== 201) { console.log(`FAIL    drive-inbox  the custody grant was refused: ${minted.status}`); process.exit(1); }
let code = 0;
try {
  const r = await drainDirectInbox({ drive: driveClient(token), ownerEmail: owner, introspectUrl: `${BASE}/v1/mcp/grants/introspect`, submissionsUrl: `${LS}/v1/submissions`, custodyUrl: `${LS}/v1/custody/prompt`, custodyGrant: minted.json.grant });
  const sub = r.tasks.filter((t) => t.status === "SUBMITTED").length;
  console.log(`optimus.estate.drive_inbox_tasks=${r.tasks.length}`);
  console.log(`optimus.estate.drive_inbox_prompts=${r.prompts.length}`);
  console.log(`${r.verdict === "INBOX_NOT_VISIBLE" ? "BLIND  " : "ok     "} drive-inbox  verdict=${r.verdict} tasks=${r.tasks.length} (submitted ${sub}) prompts=${r.prompts.length}`);
  if (r.verdict === "INBOX_NOT_VISIBLE") console.log("        share the Meridian-Direct-Inbox folder (Editor) with the sync's service account to open it");
} catch (e) {
  console.log(`FAIL    drive-inbox  ${String(e?.message ?? e).slice(0, 160)}`);
  code = 1;
} finally {
  const rv = await call("/v1/mcp/grants/revoke", ingest, { grant_id: minted.json.claims?.gid, reason: "drive inbox run complete" });
  if (rv.status !== 200) { console.log(`FAIL    drive-inbox  the run grant was not revoked: ${rv.status}`); code = 1; }
}
process.exit(code);
