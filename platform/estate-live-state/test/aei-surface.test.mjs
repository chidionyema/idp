// Falsifiers for the Cloudflare Edge AEI-2300 founder surface at GET /.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { browserException } from "../scripts/prove-founder-browser.mjs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import worker from "../src/index.mjs";
import { AEI_PAGE, projectResearchDreams, projectFounderSessions, projectFounder2300 } from "../src/aei-page.mjs";
import { EstateLiveStateDO } from "../src/live-state-do.mjs";

test("Research and Dreams projection fails closed and separates simulated evidence", () => {
  const now=1800000000000;
  const rec={status:"DIRECT",ts:now-1000,interval_s:60,evidence:"run:1",value:{agent:"A",verbatimText:"PRIVATE"}};
  const snap={subjects:{"dream:d":rec,"triad:r":{...rec,value:{mode:"synthetic"}},"dream.founder_visible_ack:c":{...rec,ts:now+1},"research:x":{...rec,evidence:""},"memory:m":{...rec,ts:now-121000},"secret:x":rec}};
  assert.equal(projectResearchDreams(null,true,true,now).connected,false);
  assert.equal(projectResearchDreams(snap,false,true,now).connected,false);
  assert.equal(projectResearchDreams(snap,true,false,now).connected,false);
  const p=projectResearchDreams(snap,true,true,now);
  assert.equal(p.groups.dreams[0].status,"OBSERVED RECORD");
  assert.equal(p.groups.simulations[0].status,"SIMULATED / NON-PRODUCTION");
  assert.equal(p.groups.coaching[0].status,"BLIND / STALE");
  assert.equal(p.groups.research[0].status,"UNVERIFIED RECORD");
  assert.equal(p.groups.memory[0].status,"BLIND / STALE");
  assert.ok(!JSON.stringify(p).includes("PRIVATE"));
  assert.equal(Object.values(p.groups).flat().length,5);
  assert.equal(p.groups.cadence.length,0);
  assert.ok(AEI_PAGE.includes('id="view-research"'));
  assert.ok(AEI_PAGE.includes('id="homeResearch"'));
  assert.ok(!AEI_PAGE.includes('/coach/inject'));
});

const here = dirname(fileURLToPath(import.meta.url));
const tokensPath = join(here, "..", "..", "..", "packages", "estate-ui-kit", "tokens.json");

function rig(secrets = {}) {
  const m = new Map();
  const storage = {
    async get(k) { return m.get(k); },
    async put(k, v) { m.set(k, structuredClone(v)); },
    async list({ prefix }) {
      return new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    async transaction(fn) { return fn(storage); },
    async getAlarm() { return null; },
    async setAlarm() {},
  };
  const obj = new EstateLiveStateDO({ storage, getWebSockets: () => [], acceptWebSocket() {} }, {});
  const env = {
    LIVE_STATE: { idFromName: (n) => n, get: () => ({ fetch: (req) => obj.fetch(req) }) },
    LIVE_STATE_READ_TOKEN: "read" in secrets ? secrets.read : "r-secret",
    LIVE_STATE_INGEST_TOKEN: "ingest" in secrets ? secrets.ingest : "i-secret",
    COMMIT_SHA: secrets.sha ?? "abc123",
    DEPLOYMENT_ZONE: "zone-b-cloudflare-edge",
  };
  const call = (path, { method = "GET", headers = {}, body } = {}) =>
    worker.fetch(
      new Request(`https://live.meridianlabs.cloud${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
  return { call, obj };
}

test("GET / serves AEI-2300 HTML with strict security headers and leaks zero private state", async () => {
  const { call } = rig();
  await call("/append", {
    method: "POST",
    headers: { authorization: "Bearer i-secret", "content-type": "application/json" },
    body: { source: "sweep", kind: "optimus", subject: "secret_metric_xyz", status: "DIRECT", value: 42 },
  });
  const r = await call("/");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.match(r.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  const html = await r.text();
  assert.ok(!html.includes("secret_metric_xyz"), "unauthenticated GET / must never leak DO subjects");
  assert.ok(!html.includes("r-secret"), "unauthenticated GET / must never leak read secret");
  assert.ok(html.includes('id="homeDeployedRevision" title="Exact deployed source identity">UNKNOWN</span>'));
  assert.ok(!html.includes("__AEI_RELEASE_IDENTITY__"));
});

test("POST /auth/session fails closed and exchanges read token for HttpOnly cookie that cannot write", async () => {
  const { call } = rig();
  assert.equal((await call("/auth/session", { method: "POST" })).status, 401);
  assert.equal((await call("/auth/session", { method: "POST", headers: { authorization: "Bearer i-secret" } })).status, 401);
  assert.equal((await rig({ read: undefined }).call("/auth/session", { method: "POST", headers: { authorization: "Bearer x" } })).status, 503);

  const login = await call("/auth/session", { method: "POST", headers: { authorization: "Bearer r-secret" } });
  assert.equal(login.status, 200);
  const sc = login.headers.get("set-cookie") || "";
  assert.match(sc, /^aei_session=[0-9a-f]{64};/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  assert.match(sc, /Max-Age=2592000/);
  assert.match(sc, /Domain=\.meridianlabs\.cloud/);
  assert.match(sc, /Secure/);
  const cookiePair = sc.split(";")[0];

  // Cookie authorizes read (/snapshot and /ws) but NEVER write (/append)
  assert.equal((await call("/snapshot", { headers: { cookie: cookiePair } })).status, 200);
  assert.equal((await call("/ws", { headers: { cookie: cookiePair } })).status, 426);
  assert.equal((await call("/append", { method: "POST", headers: { cookie: cookiePair }, body: { source: "s", kind: "k", subject: "a", status: "DIRECT", value: 1 } })).status, 401);

  // Tampered cookie is refused
  assert.equal((await call("/snapshot", { headers: { cookie: "aei_session=0000" } })).status, 401);

  // Logout clears cookie
  const out = await call("/auth/logout", { method: "POST" });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie") || "", /Max-Age=0/);
});

test("AEI_PAGE matches packages/estate-ui-kit/tokens.json verbatim and has zero XSS/purity violations", () => {
  const tokens = JSON.parse(readFileSync(tokensPath, "utf8"));
  for (const mode of ["dark", "light"]) {
    for (const [k, v] of Object.entries(tokens.color[mode])) {
      assert.ok(AEI_PAGE.toLowerCase().includes(v.$value.toLowerCase()), `missing ${mode} token ${k} (${v.$value})`);
    }
  }
  for (const [k, v] of Object.entries(tokens.type)) {
    if (k.startsWith("$")) continue;
    assert.ok(AEI_PAGE.includes(v.$value), `missing type step ${k} (${v.$value})`);
  }
  assert.ok(AEI_PAGE.includes("--tap-min:44px"), "must bind WCAG 44px tap target token");
  assert.ok(/<h1\b/.test(AEI_PAGE), "must include semantic <h1>");
  assert.ok(AEI_PAGE.includes('id="voiceBtn"'), "must include voice-first control");
  assert.ok(!/onclick=.*\$\{/.test(AEI_PAGE), "zero inline onclick interpolations allowed");
  assert.ok(!/style\s*=\s*"[^"]*(color|font-size)\s*:/.test(AEI_PAGE), "zero inline color/font-size styles allowed");
  assert.ok(!/font-size\s*:\s*\d+px/.test(AEI_PAGE), "zero off-scale px font-size literals allowed");
  assert.ok(!/rgba?\(/.test(AEI_PAGE), "zero raw rgba() colour literals allowed");
  assert.ok(!/setInterval\s*\(/.test(AEI_PAGE), "zero setInterval polling allowed on edge UI");
  assert.ok(!/127\.0\.0\.1|localhost|8799/.test(AEI_PAGE), "zero laptop loopback references allowed");
  assert.ok(AEI_PAGE.includes('id="view-sessions"'), "must fold AgentSessionDO live sessions into the one surface");
  const blanks = AEI_PAGE.match(/target="_blank"[^>]*>/g) || [];
  for (const b of blanks) assert.ok(b.includes('rel="noopener noreferrer"'), `missing noopener: ${b}`);
});

test("single cloud surface invariant (AGENTS.md \u00a76): / and /pulse serve the one AEI-2300 UI and pulse-page.mjs is deleted", async () => {
  const { call } = rig();
  const rootRes = await call("/");
  const pulseRes = await call("/pulse");
  assert.equal(rootRes.status, 200);
  assert.equal(pulseRes.status, 200);
  assert.equal(await rootRes.text(), await pulseRes.text());
  assert.equal(pulseRes.headers.get("x-frame-options"), "DENY");
  assert.match(pulseRes.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  const legacyPulsePath = join(here, "..", "src", "pulse-page.mjs");
  assert.throws(() => readFileSync(legacyPulsePath, "utf8"), /ENOENT/, "duplicate pulse-page.mjs must stay deleted");
});

test("Founder session observatory distinguishes credential, QUAD, stale and terminal records",()=>{
 const now=1800000000000;
 const r=(id,over={},ts=now)=>({source:"agent-session-do",status:"DIRECT",ts,value:{schema:"meridian.agent-session.lifecycle.v1",session_id:id,event_seq:2,status:"RUNNING",agent:"worker",...over}});
 const snap={subjects:{"agent-session:a":r("a",{credential_binding:{kind:"grant"}}),"agent-session:b":r("b",{identity_verified:true,quad_id:"q"}),"agent-session:c":r("c",{},now-400000),"agent-session:d":r("d",{status:"COMPLETED"},now-400000),"agent-session:e":{...r("e"),source:"forged"}}};
 const p=projectFounderSessions(snap,true,true,now);
 assert.equal(p.counts.running,2);assert.equal(p.counts.unknown,2);assert.equal(p.counts.terminal,1);
 assert.equal(p.counts.credential_bound,1);assert.equal(p.counts.quad_verified,1);assert.equal(p.certified,false);
 assert.equal(projectFounderSessions(snap,false,true,now).counts,null);
 assert.equal(projectFounderSessions(snap,true,false,now).rows.length,0);
 for(const id of ["homeSessionsOpen","sessAccountMetrics","sessLineageRead","sessAssurance"])assert.ok(AEI_PAGE.includes('id="'+id+'"'));
 assert.ok(AEI_PAGE.includes("/api/session-account?id="));
});

test("AEI-2300 home has seven non-compensatory axes and never certifies from telemetry",()=>{
 const now=1800000000000;
 const snap={seq:12,subjects:{"control:economics":{status:"DIRECT",ts:now,value:{budget_remaining_minor:100}},"capability:test":{status:"DIRECT",ts:now,value:{}}}};
 const p=projectFounder2300(snap,true,true,now);
 assert.deepEqual(p.axes.map(a=>a.name),["Time","Identity","Capability","State","Causality","Authority","Cost"]);
 assert.equal(p.certified,false);
 assert.equal(p.axes[6].status,"UNKNOWN");
 assert.equal(p.axes[2].status,"OBSERVED");
 assert.ok(projectFounder2300(snap,false,true,now).axes.every(a=>a.status==="UNKNOWN"));
 assert.ok(projectFounder2300(snap,true,false,now).axes.every(a=>a.status==="UNKNOWN"));
 snap.subjects["control:economics"].value.currency="GBP";
 assert.equal(projectFounder2300(snap,true,true,now).axes[6].status,"OBSERVED");
 snap.subjects["control:economics"].ts=now-400000;
 assert.equal(projectFounder2300(snap,true,true,now).axes[6].status,"UNKNOWN");
 for(const id of ["home2300Axes","home2300Voice","home2300Brief","home2300Recovery"])assert.ok(AEI_PAGE.includes('id="'+id+'"'));
});

test("Founder home exposes exact safe deployed revision, never an injected value",async()=>{
 const sha="a".repeat(40);
 const {call}=rig({sha});
 const html=await (await call("/")).text();
 assert.ok(html.includes('id="homeDeployedRevision" title="Exact deployed source identity">'+sha+'</span>'));
 const health=await (await call("/health")).json();
 assert.equal(health.commit_sha,sha);
 const invalid=await (await rig({sha:"<script>bad()</script>"}).call("/")).text();
 assert.ok(!invalid.includes("<script>bad()</script>"));
});


test("browser projection functions execute without Worker bundler globals",()=>{
 const start=AEI_PAGE.indexOf("function projectFounderSessions(");
 const end=AEI_PAGE.indexOf("const RESEARCH_GROUPS",start);
 assert.ok(start>=0&&end>start);
 const script=AEI_PAGE.slice(start,end);
 const now=1800000000000;
 const context={snap:{seq:12,subjects:{"issue-intelligence:estate":{status:"DIRECT",ts:now,value:{classes_total:1,class_status_counts:{open:1},coverage:"SCANNED"}}}},now};
 const result=runInNewContext(script+"\n({initial:projectFounder2300(null,false,false,now),live:projectFounder2300(snap,true,true,now),intel:homeIntelligence(snap,true,true,now),ml:projectLearningPortfolio(snap,true,true,now)})",context);
 assert.equal(result.initial.axes.length,7);
 assert.equal(result.initial.connected,false);
 assert.equal(result.live.connected,true);
 assert.equal(result.live.certified,false);
 assert.equal(result.intel.classes,1);
 assert.equal(result.ml.disciplineCount,13);
 const config=readFileSync(new URL("../wrangler.toml",import.meta.url),"utf8");
 assert.match(config,/^keep_names\s*=\s*false\s*$/m,"the deployed bundler must not inject module-scope name helpers");
 // Reproduce the documented esbuild keepNames transform in the isolated realm.
 const injected=script.replace(/const unknown\s*=\s*\(\)\s*=>\s*labels\.map\(([^\n]+)\);/, "const unknown=__name(()=>labels.map($1),\"unknown\");");
 assert.notEqual(injected,script);
 assert.throws(()=>runInNewContext(injected+"\nprojectFounder2300(null,false,false,now)",{now}),/__name is not defined/);
});


test("browser runtime diagnostics identify the helper failure without leaking arbitrary exception text",()=>{
 assert.equal(browserException({exception:{className:"ReferenceError",description:"ReferenceError: __name is not defined\nprivate payload"},lineNumber:8}),"ReferenceError: __name is not defined at line 9");
 assert.equal(browserException({exception:{className:"TypeError",description:"private payload"}}),"TypeError");
});
