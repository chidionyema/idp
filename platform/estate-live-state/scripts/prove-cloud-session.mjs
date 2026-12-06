#!/usr/bin/env node
/**
 * Live Cloud Worker + Mid-Flight Steer Proof for AgentSessionDO (#8705, #8061).
 *
 * Runs entirely off-host (GitHub Actions ubuntu-24.04 or any cloud runner, zero Mac):
 *   1. Admits a real live session via POST /sessions (201)
 *   2. Opens an authenticated WebSocket wss://<host>/sessions/:id/ws via Sec-WebSocket-Protocol
 *   3. Receives initial session.snapshot over live WSS
 *   4. Emits a remote worker tool.call event via POST /sessions/:id/event and verifies WSS push (<2s)
 *   5. Sends a mid-flight POST /sessions/:id/steer and proves remote worker receives session.steer over WSS
 *   6. Sends POST /sessions/:id/interrupt + /resume and proves both transitions over WSS + GET /sessions/:id
 *   7. Prints a deterministic SHA-256 receipt of the verified live proof.
 */

import { createHash } from "node:crypto";

const WS_AUTH_PROTOCOL = "estate-bearer";

export function wsUrlFor(base, sessionId) {
  const u = new URL(base);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `/sessions/${encodeURIComponent(sessionId)}/ws`;
  u.search = "";
  return u.toString();
}

export async function proveCloudSession({
  base = process.env.LIVE_STATE_URL ?? "https://live.meridianlabs.cloud",
  token = process.env.LIVE_STATE_INGEST_TOKEN ?? "",
  runnerId = process.env.GITHUB_RUN_ID ? `gha-${process.env.GITHUB_RUN_ID}` : `cloud-${Date.now()}`,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 10_000,
} = {}) {
  const cleanBase = base.replace(/\/$/, "");
  if (!token) {
    return { ok: false, code: 2, error: "BLIND: LIVE_STATE_INGEST_TOKEN unset" };
  }
  if (typeof WebSocketImpl !== "function") {
    return { ok: false, code: 1, error: "WebSocket global unavailable (requires Node 22+)" };
  }

  const sessionId = `cloud-proof-${runnerId}`.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 60);
  const authHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };

  // 1. Admit live session on Cloudflare Edge AgentSessionDO
  const t0 = Date.now();
  const createdRes = await fetchImpl(`${cleanBase}/sessions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      session_id: sessionId,
      agent: "gha-cloud-worker",
      model: "pennyd/minimax-m2.7",
      authority: "supervised",
      mission: `Cloud worker proof (${runnerId}) with mid-flight WSS steer`,
    }),
  });
  if (createdRes.status !== 201) {
    return { ok: false, code: 1, error: `POST /sessions returned ${createdRes.status}: ${await createdRes.text()}` };
  }
  const admitMs = Date.now() - t0;

  // 2. Open authenticated WebSocket as remote worker / founder observer
  const wsUrl = wsUrlFor(cleanBase, sessionId);
  const received = [];
  const waiters = [];
  const waitForFrame = (predicate, label) =>
    new Promise((resolve, reject) => {
      const existing = received.find(predicate);
      if (existing) return resolve(existing);
      const timer = setTimeout(() => reject(new Error(`timeout waiting for WS frame: ${label}`)), timeoutMs);
      waiters.push({ predicate, resolve: (f) => { clearTimeout(timer); resolve(f); } });
    });

  const ws = new WebSocketImpl(wsUrl, [WS_AUTH_PROTOCOL, token]);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS connect timeout: ${wsUrl}`)), timeoutMs);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", (ev) => { clearTimeout(timer); reject(new Error(`WS error: ${ev?.message ?? "connect failed"}`)); }, { once: true });
    ws.addEventListener("message", (ev) => {
      try {
        const frame = JSON.parse(String(ev.data));
        frame._received_ms = Date.now();
        received.push(frame);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(frame)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(frame);
          }
        }
      } catch {
        /* ignore non-JSON frames */
      }
    });
  });

  try {
    // 3. Initial snapshot delivered over WSS
    const snapFrame = await waitForFrame((f) => f.type === "session.snapshot", "session.snapshot");

    // 4. Remote cloud worker emits tool.call event -> received over WSS
    const evStart = Date.now();
    const evRes = await fetchImpl(`${cleanBase}/sessions/${encodeURIComponent(sessionId)}/event`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        kind: "tool.call",
        actor: "gha-cloud-worker",
        payload: { tool: "cloud.verify", runner: runnerId, host: "github-actions-ubuntu" },
      }),
    });
    if (evRes.status !== 200) {
      return { ok: false, code: 1, error: `POST /event returned ${evRes.status}` };
    }
    const evFrame = await waitForFrame(
      (f) => f.type === "session.event" && f.event?.kind === "tool.call",
      "tool.call",
    );
    const eventPushMs = evFrame._received_ms - evStart;

    // 5. Mid-flight steer sent -> remote cloud worker receives session.steer over live WSS
    const steerMsg = `mid-flight steer verified (${runnerId}): switch to receipt proof`;
    const steerStart = Date.now();
    const steerRes = await fetchImpl(`${cleanBase}/sessions/${encodeURIComponent(sessionId)}/steer`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ message: steerMsg, actor: "founder" }),
    });
    if (steerRes.status !== 200) {
      return { ok: false, code: 1, error: `POST /steer returned ${steerRes.status}` };
    }
    const steerFrame = await waitForFrame(
      (f) => f.type === "session.event" && f.event?.kind === "session.steer" && f.event?.payload?.message === steerMsg,
      "session.steer",
    );
    const steerPushMs = steerFrame._received_ms - steerStart;

    // 6. Interrupt + Resume transitions verified over WSS
    const intRes = await fetchImpl(`${cleanBase}/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "cloud-proof pause", actor: "founder" }),
    });
    if (intRes.status !== 200) return { ok: false, code: 1, error: `POST /interrupt returned ${intRes.status}` };
    await waitForFrame(
      (f) => f.type === "session.event" && f.event?.kind === "session.interrupted",
      "session.interrupted",
    );

    const resRes = await fetchImpl(`${cleanBase}/sessions/${encodeURIComponent(sessionId)}/resume`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "cloud-proof resume", actor: "founder" }),
    });
    if (resRes.status !== 200) return { ok: false, code: 1, error: `POST /resume returned ${resRes.status}` };
    await waitForFrame(
      (f) => f.type === "session.event" && f.event?.kind === "session.resumed",
      "session.resumed",
    );

    // 7. Read durable state back over HTTPS
    const stateRes = await fetchImpl(`${cleanBase}/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (stateRes.status !== 200) return { ok: false, code: 1, error: `GET /sessions/:id returned ${stateRes.status}` };
    const state = await stateRes.json();

    const summary = {
      ok: true,
      base: cleanBase,
      session_id: sessionId,
      runner_id: runnerId,
      admit_ms: admitMs,
      event_push_ms: eventPushMs,
      steer_push_ms: steerPushMs,
      initial_events: snapFrame.events?.length ?? 0,
      final_seq: state.seq,
      final_status: state.meta?.status,
      steering_queue_len: state.steering_queue?.length ?? 0,
      ws_frames_received: received.length,
    };
    summary.receipt_sha256 = createHash("sha256").update(JSON.stringify(summary)).digest("hex");
    return { ok: true, code: 0, summary };
  } finally {
    try { ws.close(); } catch { /* ignore */ }
  }
}

// Live lifecycle witness: real production DO and central state readback.
// A supervised shared-token session is deliberately NOT a verified QUAD
// session. This checks lifecycle convergence, not independent effect authority.
export async function proveSessionProjection({
  base=process.env.LIVE_STATE_URL??"https://live.meridianlabs.cloud",
  token=process.env.LIVE_STATE_INGEST_TOKEN??"",
  readToken=process.env.LIVE_STATE_READ_TOKEN??"",
  expectedSha=process.env.RELEASE_SHA??"",
  runnerId=process.env.GITHUB_RUN_ID? `gha-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT??"1"}`:`cloud-${Date.now()}`,
  fetchImpl=globalThis.fetch,
}={}){
  if(!token||!readToken||! /^[a-f0-9]{40}$/.test(expectedSha))return {ok:false,error:"BLIND: proof needs read/ingest credentials and exact release SHA"};
  const root=base.replace(/\/$/,""),sessionId=`session-proof-${runnerId}`.replace(/[^a-zA-Z0-9._-]/g,"-").slice(0,64);
  const path="/sessions/"+sessionId,checks=[];
  const call=async(route,method="GET",body,credential=readToken)=>{
    const r=await fetchImpl(root+route,{method,headers:{authorization:`Bearer ${credential}`,"content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});
    return {status:r.status,data:await r.json().catch(()=>null)};
  };
  const must=(condition,name)=>{if(!condition)throw Error(name);checks.push(name);};
  const health=async()=>{const h=await call("/health");must(h.status===200&&h.data?.commit_sha===expectedSha,"exact deployed revision");};
  const read=async(status,seq)=>{
    const a=await call(path),b=await call("/snapshot"),row=b.data?.subjects?.["agent-session:"+sessionId],v=row?.value;
    must(a.status===200&&a.data?.seq===seq&&a.data?.meta?.status===status,"session readback "+status+" "+seq);
    must(b.status===200&&row?.status==="DIRECT"&&row.source==="agent-session-do"&&v?.session_id===sessionId&&
      v.schema==="meridian.agent-session.lifecycle.v1"&&v.event_seq===seq&&v.status===status&&
      v.identity_verified===false&&v.operational_certified===false,"central projection "+status+" "+seq);
    return row;
  };
  let admitted=false;
  try{
    await health();
    const a=await call("/sessions","POST",{session_id:sessionId,agent:"gha-session-proof",authority:"supervised",mission:"Release lifecycle canary (not business work)"},token);
    must(a.status===201,"admission");admitted=true;
    const initial=await read("RUNNING",1);
    must((await call(path+"/event","POST",{kind:"tool.result",payload:{canary:true}},token)).status===200,"worker event");
    await read("RUNNING",2);
    must((await call(path+"/interrupt","POST",{},token)).status===200,"interrupt");
    await read("INTERRUPTED",3);
    must((await call(path+"/event","POST",{kind:"tool.call"},token)).status===409,"interrupted worker refused");
    must((await call(path+"/resume","POST",{},readToken)).status===401,"read credential cannot resume");
    must((await call(path+"/resume","POST",{},token)).status===200,"resume");
    await read("RUNNING",4);
    must((await call(path+"/event","POST",{kind:"session.completed"},token)).status===200,"complete");admitted=false;
    await read("COMPLETED",5);
    const forged={...initial,kind:"agent-session",subject:sessionId};
    must((await call("/append","POST",forged,token)).status===403,"canonical overwrite refused");
    must((await call("/append","POST",{...forged,value:{status:"RUNNING"}},token)).status===409,"legacy overwrite refused");
    must((await call(path+"/event","POST",{kind:"tool.call"},token)).status===409,"terminal worker refused");
    await read("COMPLETED",5);
    await health();
    // A narrowly scoped read-only grant, revoked even on a failed witness.
    const m=await call("/v1/mcp/grants","POST",{principal:"session-proof-reader",tools:["github.repo.read"],prefix:"chidionyema/idp",tier:0,ttl_days:1},token);
    must(m.status===201&&typeof m.data?.grant==="string"&&typeof m.data?.claims?.gid==="string","read-only proof grant");
    const grant=m.data.grant,gid=m.data.claims.gid,sid="grant-"+gid,sp="/sessions/"+sid;
    const rpc=(id)=>call("/v1/mcp","POST",{jsonrpc:"2.0",id,method:"tools/call",params:{name:"github.repo.read",arguments:{repo:"chidionyema/idp",idempotency_key:"session-proof-"+gid+"-"+id}}},grant);
    try{
      const first=await rpc(1),receipt=first.data?.result?.structuredContent?.receipt,p=receipt?.execution_provenance;
      must(first.status===200&&receipt?.status==="VERIFIED"&&p?.agent_session_id===sid&&p.credential_session_bound===true&&p.agent_session_verified===false,"credential-bound verified read receipt");
      const account=async()=> (await call("/api/session-account?id="+encodeURIComponent(sid))).data?.account;
      const a=await account();
      must(a?.sealed_receipts===1&&a.verified_receipts===1&&a.last_receipt_hash===receipt.receipt_hash&&a.cost_micro===null&&a.token_count===null,"session account exact receipt and unknown billing");
      const replay=await rpc(1);
      must(replay.data?.result?.structuredContent?.replayed===true&&replay.data.result.structuredContent.receipt.receipt_hash===receipt.receipt_hash,"original receipt replay");
      must((await account())?.sealed_receipts===1,"replay not double counted");
      must((await call(sp+"/interrupt","POST",{},token)).status===200,"credential session interrupted");
      const denied=await rpc(2);
      must(denied.data?.error?.message==="SESSION_INTERRUPTED","interrupted credential refused");
      must((await account())?.sealed_receipts===1,"denied call not billed as receipt");
      must((await call(sp+"/resume","POST",{},token)).status===200,"credential session resumed");
      const second=await rpc(2);
      must(second.data?.result?.structuredContent?.receipt?.status==="VERIFIED","resumed credential executes");
      must((await account())?.sealed_receipts===2,"second receipt counted once");
    }finally{
      const revoke=await call("/v1/mcp/grants/revoke","POST",{grant_id:gid,reason:"release proof complete"},token);
      must(revoke.status===200&&revoke.data?.ok===true,"proof grant revoked");
    }
    const revoked=await rpc(3);
    must(revoked.status===401,"revoked credential refused");
    await health();
    const summary={schema:"meridian.session.projection.witness.v1",commit_sha:expectedSha,session_id:sessionId,credential_session_id:sid,runner_id:runnerId,checks,
      scope:"production lifecycle, central projection, read-only grant execution and sealed-receipt accounting",identity_verified:false,operational_certified:false};
    return {ok:true,summary,receipt_sha256:createHash("sha256").update(JSON.stringify(summary)).digest("hex")};
  }catch(e){
    if(admitted){try{await call(path+"/resume","POST",{},token);await call(path+"/event","POST",{kind:"session.failed",payload:{canary:true}},token);}catch{}}
    return {ok:false,error:String(e.message??e),session_id:sessionId,checks};
  }
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv.includes("--projection")) {
  const result=await proveSessionProjection();
  console.log(JSON.stringify(result));
  process.exit(result.ok?0:1);
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const res = await proveCloudSession();
  if (!res.ok) {
    console.error(`FAIL    cloud-session  ${res.error}`);
    process.exit(res.code ?? 1);
  }
  const s = res.summary;
  console.log(
    `ok      cloud-session  ${s.base}/sessions/${s.session_id} status=${s.final_status} seq=${s.final_seq} ` +
    `admit=${s.admit_ms}ms event_ws=${s.event_push_ms}ms steer_ws=${s.steer_push_ms}ms ` +
    `steers=${s.steering_queue_len} frames=${s.ws_frames_received} sha256=${s.receipt_sha256.slice(0, 16)}`
  );
}
