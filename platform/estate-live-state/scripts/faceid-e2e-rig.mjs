// Local E2E rig: the real worker + DO in memory, served on http://localhost:PORT, with a server clock
// that the test can move (POST /__advance?ms=N) and an invite minter (POST /__invite).
import http from "node:http";
const root = process.argv[2];
const port = Number(process.argv[3] || 8787);
let offset = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + offset;
const { default: worker } = await import(`${root}/platform/estate-live-state/src/index.mjs`);
const { EstateLiveStateDO } = await import(`${root}/platform/estate-live-state/src/live-state-do.mjs`);
const { BatchGrantDO } = await import(`${root}/platform/founder-passkey/batch-grant-do.mjs`);
const gm = new Map();
const gstorage = {
  async get(k) { return gm.get(k); }, async put(k, v) { gm.set(k, structuredClone(v)); },
  async delete(k) { return gm.delete(k); }, async list() { return new Map(gm); },
  async transaction(fn) { return fn(gstorage); },
};
const grants = new BatchGrantDO({ storage: gstorage }, {});
const m = new Map();
const storage = {
  async get(k) { return m.get(k); }, async put(k, v) { m.set(k, structuredClone(v)); },
  async delete(k) { return m.delete(k); },
  async list({ prefix } = {}) { return new Map([...m].filter(([k]) => !prefix || k.startsWith(prefix)).sort()); },
  async transaction(fn) { return fn(storage); }, async getAlarm() { return null; }, async setAlarm() {},
};
const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
const env = {
  LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
  BATCH_GRANTS: { idFromName: (n) => n, get: () => ({ fetch: (req) => grants.fetch(req) }) },
  LIVE_STATE_READ_TOKEN: "r-secret", LIVE_STATE_INGEST_TOKEN: "i-secret", COMMIT_SHA: "e2e",
};
http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname === "/__grants") { res.end(JSON.stringify([...gm.keys()].filter((k) => k.startsWith("grant:")))); return; }
  if (url.pathname === "/__advance") { offset += Number(url.searchParams.get("ms")); res.end(String(offset)); return; }
  let r;
  try {
  if (url.pathname === "/__invite") {
    r = await worker.fetch(new Request(`http://localhost:${port}/auth/passkey/invite`, { method: "POST", headers: { authorization: "Bearer i-secret", "content-type": "application/json" }, body: "{}" }), env);
  } else {
    r = await worker.fetch(new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body }), env);
  }
  } catch (e) { res.writeHead(500); res.end(String(e)); return; }
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log(`rig on ${port}`));
