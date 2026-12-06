/**
 * AgentSessionDO -- Cloud-Native Interactive Live Agent Session Durable Object (#8705, #8061).
 *
 * Single-writer Cloudflare Durable Object per live agent session on `live.meridianlabs.cloud`:
 *   - Zero Mac / localhost dependency (works from any phone or browser with the Mac off)
 *   - Real-time bidirectional WebSocket push (zero polling)
 *   - Mid-flight steering (`session.steer`), interrupt (`session.interrupt`), resume (`session.resume`)
 *   - Full durable history replay on reconnect across devices (`session.snapshot`)
 */

const META_KEY = "meta";
const SEQ_KEY = "seq";
const EV_PREFIX = "ev:";
const STEER_KEY = "steer_queue";
const PROJECTION_KEY = "session_projection_pending";
const MAX_EVENTS = 500;
const ALLOWED_AUTHORITIES = new Set(["read-only", "supervised", "autonomous-bounded"]);
const TERMINAL = new Set(["COMPLETED", "FAILED"]);
const GRANT_SESSION_RE=/^grant-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKFLOW_SESSION_RE=/^gha-[1-9][0-9]{0,19}-(?:0|[1-9][0-9]{0,9})-[a-f0-9]{16}$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function padSeq(seq) {
  return String(seq).padStart(10, "0");
}

export class AgentSessionDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/create" && request.method === "POST") return this.create(request);
    if (pathname === "/credential-admit" && request.method === "POST") return this.admitCredential(request);
    if (pathname === "/state" && request.method === "GET") return this.getState();
    if (pathname === "/evidence" && request.method === "POST") return this.readEvidence(request);
    if (pathname === "/event" && request.method === "POST") return this.appendEvent(request);
    if (pathname === "/steer" && request.method === "POST") return this.steer(request);
    if (pathname === "/interrupt" && request.method === "POST") return this.setControl("INTERRUPTED", "session.interrupted", request);
    if (pathname === "/resume" && request.method === "POST") return this.setControl("RUNNING", "session.resumed", request);
    if (pathname === "/ws") return this.upgrade(request);
    return json({ error: "not found" }, 404);
  }

  _extractVerifiedQuad(request) {
    const verified = request.headers.get("x-quad-verified") === "1";
    const quadId = String(request.headers.get("x-quad-id") ?? "").trim();
    const agent = String(request.headers.get("x-quad-agent") ?? "").trim();
    const model = String(request.headers.get("x-quad-model") ?? "").trim();
    if (!verified) {
      if (quadId || agent) {
        return { error: "QUAD_UNVERIFIED_HEADERS", status: 403 };
      }
      return { verified: false, quad_id: null, agent: "", model: "" };
    }
    if (!quadId || !agent) {
      return { error: "QUAD_HEADER_INCOMPLETE", status: 403 };
    }
    return { verified: true, quad_id: quadId, agent, model };
  }

  // Internal-only gateway admission. Credential ownership is distinct from
  // verified QUAD identity. No new permission is granted by creating a session.
  // A single storage transaction orders admissions against session state.
  async admitCredential(request){
    let b;try{b=await request.json();}catch{return json({error:"invalid JSON"},400);}
    const sid=b?.session_id,gid=b?.grant_id,principal=b?.principal,kind=b?.kind??"grant";
    const grant=kind==="grant"&&typeof sid==="string"&&GRANT_SESSION_RE.test(sid)&&sid==="grant-"+gid&&
      /^grant:[a-z0-9][a-z0-9._:-]{1,63}$/.test(principal??"");
    const workflow=kind==="oidc"&&typeof sid==="string"&&WORKFLOW_SESSION_RE.test(sid)&&
      /^[1-9][0-9]{0,19}$/.test(b?.run_id??"")&&(b.run_attempt===null||/^[1-9][0-9]{0,9}$/.test(b.run_attempt??""))&&
      sid.startsWith("gha-"+b.run_id+"-"+(b.run_attempt??"0")+"-")&&
      /^gha:chidionyema\/idp\/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/.test(principal??"");
    if((!grant&&!workflow)||![0,1].includes(b.tier))return json({error:"INVALID_CREDENTIAL_SCOPE"},422);
    const expected=grant?{kind,grant_id:gid,principal,tier:b.tier}:
      {kind,run_id:b.run_id,run_attempt:b.run_attempt,principal,tier:b.tier};
    // Do not bypass a deployment's stricter QUAD admission policy.
    if(this.env?.REQUIRE_VERIFIED_QUAD==="1")return json({error:"QUAD_IDENTITY_REQUIRED"},403);
    let admitted=null,error=null;
    await this.state.storage.transaction(async txn=>{
      let meta=await txn.get(META_KEY);
      const now=new Date().toISOString();
      if(!meta){
        meta={session_id:sid,agent:principal,model:"UNRESOLVED",mission:"Authenticated gateway execution scope",
          authority:b.tier===0?"read-only":"supervised",quad_id:null,identity_verified:false,
          credential_binding:expected,
          status:"RUNNING",created_at:now,updated_at:now,runtime:"cloudflare-edge-do"};
        await txn.put(STEER_KEY,[]);
      }
      const binding=meta.credential_binding;
      if(meta.session_id!==sid||!binding||Object.keys(expected).some(k=>binding[k]!==expected[k])){
        error="SESSION_CREDENTIAL_MISMATCH";return;
      }
      if(meta.status!=="RUNNING"){error="SESSION_"+meta.status;return;}
      const seq=((await txn.get(SEQ_KEY))??0)+1;
      const event={seq,ts:now,kind:"gateway.admitted",actor:principal,quad_id:null,identity_verified:false,
        payload:{credential_scope:kind,...(grant?{grant_id:gid}:{run_id:b.run_id,run_attempt:b.run_attempt})}};
      meta.updated_at=now;
      await txn.put(META_KEY,meta);
      await txn.put(SEQ_KEY,seq);
      await txn.put(`${EV_PREFIX}${padSeq(seq)}`,event);
      await txn.put(PROJECTION_KEY,this._projection(meta,event));
      admitted={session_id:sid,event_seq:seq,...expected,identity_verified:false,event};
    });
    if(!admitted)return json({error:error??"SESSION_ADMISSION_UNKNOWN"},409);
    await this._flushProjection();
    await this._broadcast({type:"session.event",session_id:sid,status:"RUNNING",event:admitted.event});
    const {event,...receipt}=admitted;
    return json({ok:true,...receipt});
  }

  _projection(meta,event){
    return {source:"agent-session-do",kind:"agent-session",subject:meta.session_id,
      ts:Date.parse(event.ts),interval_s:150,status:"DIRECT",
      evidence:`sessions/${meta.session_id}#event-${event.seq}`,value:{
        schema:"meridian.agent-session.lifecycle.v1",session_id:meta.session_id,
        agent:meta.agent,model:meta.model,authority:meta.authority,status:meta.status,
        quad_id:meta.quad_id,identity_verified:meta.identity_verified===true,
        credential_binding:meta.credential_binding??null,
        event_seq:event.seq,event_kind:event.kind,event_at:event.ts,
        worker_observed:event.identity_verified===true&&event.kind!=="session.admitted",
        operational_certified:false}};
  }

  async _recordEvent(kind, actor, payload, identity = null) {
    let event = null;
    await this.state.storage.transaction(async (txn) => {
      const seq = ((await txn.get(SEQ_KEY)) ?? 0) + 1;
      event = {
        seq,
        ts: new Date().toISOString(),
        kind,
        actor,
        quad_id: identity?.quad_id ?? null,
        identity_verified: Boolean(identity?.verified),
        payload: payload ?? {},
      };
      await txn.put(SEQ_KEY, seq);
      await txn.put(`${EV_PREFIX}${padSeq(seq)}`, event);
      const meta=await txn.get(META_KEY);
      if(meta){
        // Store the redacted projection in the same transaction as the event.
        // No prompt, tool payload, or claimed mission result is exported.
        await txn.put(PROJECTION_KEY,this._projection(meta,event));
      }
    });
    await this._flushProjection();
    return event;
  }

  async _flushProjection() {
    if(!this.env?.LIVE_STATE)return;
    const pending=await this.state.storage.get(PROJECTION_KEY);
    if(!pending)return;
    try{
      const target=this.env.LIVE_STATE.get(this.env.LIVE_STATE.idFromName("estate"));
      const result=await target.fetch(new Request("https://live-state/session-projection",{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(pending)}));
      if(!result.ok)throw Error("projection rejected");
      await this.state.storage.transaction(async txn=>{
        const latest=await txn.get(PROJECTION_KEY);
        if(latest?.value?.event_seq===pending.value.event_seq)await txn.put(PROJECTION_KEY,null);
      });
    }catch{
      // Retry only an unpublished committed event; not a heartbeat or polling
      // loop. The original timestamp is kept, so retry cannot freshen a session.
      await this.state.storage.setAlarm(Date.now()+15000);
    }
  }

  async alarm(){await this._flushProjection();}

  async _snapshot() {
    const meta = (await this.state.storage.get(META_KEY)) ?? null;
    const seq = (await this.state.storage.get(SEQ_KEY)) ?? 0;
    const steerQueue = (await this.state.storage.get(STEER_KEY)) ?? [];
    const evMap = await this.state.storage.list({ prefix: EV_PREFIX });
    const events = [...evMap.values()].slice(-MAX_EVENTS);
    return { meta, seq, steering_queue: steerQueue, events };
  }

  async _broadcast(frame) {
    const sockets = this.state.getWebSockets();
    if (sockets.length === 0) return;
    const raw = JSON.stringify(frame);
    for (const ws of sockets) {
      try {
        ws.send(raw);
      } catch {
        /* a dropped client socket does not break the session */
      }
    }
  }

  async create(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const mission = String(body?.mission ?? "").trim();
    const bodyAgent = String(body?.agent ?? "").trim();
    const bodyModel = String(body?.model ?? "").trim();
    const authority = String(body?.authority ?? "supervised").trim();
    const sessionId = String(body?.session_id ?? "").trim();

    if (!sessionId) return json({ error: "session_id is required" }, 422);
    if (GRANT_SESSION_RE.test(sessionId)||WORKFLOW_SESSION_RE.test(sessionId)) return json({error:"RESERVED_CREDENTIAL_SESSION"},403);
    if (!mission) return json({ error: "mission is required" }, 422);
    if (!ALLOWED_AUTHORITIES.has(authority)) {
      return json({ error: `invalid authority '${authority}'`, allowed: [...ALLOWED_AUTHORITIES] }, 422);
    }

    const quad = this._extractVerifiedQuad(request);
    if (quad.error) return json({ error: quad.error }, quad.status);
    if (!quad.verified && (this.env?.REQUIRE_VERIFIED_QUAD === "1" || authority === "autonomous-bounded")) {
      return json({ error: "QUAD_IDENTITY_REQUIRED", authority }, 403);
    }
    if (quad.verified && bodyAgent && bodyAgent !== quad.agent) {
      return json({ error: "QUAD_IDENTITY_SPOOFED", verified_agent: quad.agent, claimed_agent: bodyAgent }, 403);
    }

    const agent = quad.verified ? quad.agent : bodyAgent || "meridian-cloud";
    const model = (quad.verified && quad.model) ? quad.model : bodyModel || "pennyd/auto";

    const existing = await this.state.storage.get(META_KEY);
    if (existing) return json({ error: "session already exists", session_id: sessionId }, 409);

    const now = new Date().toISOString();
    const meta = {
      session_id: sessionId,
      agent,
      model,
      mission,
      authority,
      quad_id: quad.quad_id,
      identity_verified: quad.verified,
      status: "RUNNING",
      created_at: now,
      updated_at: now,
      runtime: "cloudflare-edge-do",
    };
    await this.state.storage.put(META_KEY, meta);
    await this.state.storage.put(STEER_KEY, []);
    const ev = await this._recordEvent("session.admitted", "founder", { agent, model, authority, mission }, quad);
    await this._broadcast({ type: "session.event", session_id: sessionId, status: meta.status, event: ev });
    return json({ ok: true, session: meta, event: ev }, 201);
  }

  // Internal readback of exact immutable event identities; never export the
  // underlying tool payload, prompt, or a bearer credential.
  async readEvidence(request){
    let body;try{body=await request.json();}catch{return json({error:"invalid JSON"},400);}
    const seqs=body?.event_seqs;
    if(!Array.isArray(seqs)||!seqs.length||seqs.length>64||
       !seqs.every(s=>Number.isSafeInteger(s)&&s>0)||new Set(seqs).size!==seqs.length)
      return json({error:"invalid evidence sequence set"},422);
    const meta=await this.state.storage.get(META_KEY);
    if(!meta)return json({error:"session not found"},404);
    const events=await Promise.all(seqs.map(async seq=>{
      const e=await this.state.storage.get(`${EV_PREFIX}${padSeq(seq)}`);
      if(!e||e.seq!==seq)return {event_seq:seq,state:"UNKNOWN_EVENT"};
      const verified=meta.identity_verified===true&&typeof meta.quad_id==="string"&&!!meta.quad_id&&
        e.identity_verified===true&&e.quad_id===meta.quad_id&&e.actor===meta.agent&&e.kind!=="session.admitted";
      return {event_seq:seq,event_at:e.ts,event_kind:e.kind,quad_id:verified?e.quad_id:null,
        state:verified?"VERIFIED_WORKER_EVENT":"UNVERIFIED_OR_CONTROLLER_EVENT",operational_certified:false};
    }));
    return json({session_id:meta.session_id,events,authority:"observation_only",operational_certified:false});
  }

  async getState() {
    const snap = await this._snapshot();
    if (!snap.meta) return json({ error: "session not found" }, 404);
    return json(snap, 200);
  }

  async appendEvent(request) {
    const meta = await this.state.storage.get(META_KEY);
    if (!meta) return json({ error: "session not found" }, 404);

    if(meta.credential_binding)return json({error:"CREDENTIAL_SESSION_EVENTS_INTERNAL_ONLY"},403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const kind = String(body?.kind ?? "").trim();
    const bodyActor = String(body?.actor ?? "").trim();
    if (!kind) return json({ error: "kind is required" }, 422);

    const quad = this._extractVerifiedQuad(request);
    if (quad.error) return json({ error: quad.error }, quad.status);
    if (meta.identity_verified) {
      if (!quad.verified) return json({ error: "QUAD_IDENTITY_REQUIRED" }, 403);
      if (quad.quad_id !== meta.quad_id) {
        return json({ error: "QUAD_IDENTITY_MISMATCH", expected_quad_id: meta.quad_id, actual_quad_id: quad.quad_id }, 403);
      }
      if (quad.agent !== meta.agent || (bodyActor && bodyActor !== quad.agent)) {
        return json({ error: "QUAD_ACTOR_MISMATCH", verified_agent: quad.agent, claimed_actor: bodyActor }, 403);
      }
    }
    const actor = quad.verified ? quad.agent : bodyActor || "worker";

    if (TERMINAL.has(meta.status)) return json({ error: "SESSION_TERMINAL", status: meta.status }, 409);
    if (meta.status === "INTERRUPTED" && kind !== "session.paused_ack") {
      return json(
        { error: "session is INTERRUPTED; worker must halt until resumed", status: meta.status },
        409,
      );
    }

    if (kind === "session.completed") meta.status = "COMPLETED";
    if (kind === "session.failed") meta.status = "FAILED";
    meta.updated_at = new Date().toISOString();
    await this.state.storage.put(META_KEY, meta);

    const ev = await this._recordEvent(kind, actor, body?.payload ?? {}, quad);
    const pendingSteering = (await this.state.storage.get(STEER_KEY)) ?? [];
    if (body?.ack_steering === true && pendingSteering.length > 0) {
      await this.state.storage.put(STEER_KEY, []);
    }

    await this._broadcast({ type: "session.event", session_id: meta.session_id, status: meta.status, event: ev });
    return json({ ok: true, status: meta.status, event: ev, steering_directives: pendingSteering }, 200);
  }

  async _applySteer(message, actor = "founder") {
    const meta = await this.state.storage.get(META_KEY);
    if (!meta) return { ok: false, status: 404, error: "session not found" };
    if (TERMINAL.has(meta.status)) return { ok: false, status: 409, error: "SESSION_TERMINAL" };
    const clean = String(message ?? "").trim();
    if (!clean) return { ok: false, status: 422, error: "message is required" };

    const directive = {
      id: `steer-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
      at: new Date().toISOString(),
      actor,
      message: clean,
    };
    const queue = (await this.state.storage.get(STEER_KEY)) ?? [];
    queue.push(directive);
    meta.updated_at = directive.at;
    await this.state.storage.put(STEER_KEY, queue);
    await this.state.storage.put(META_KEY, meta);

    const ev = await this._recordEvent("session.steer", actor, directive);
    await this._broadcast({ type: "session.event", session_id: meta.session_id, status: meta.status, event: ev });
    return { ok: true, status: 200, directive, event: ev };
  }

  async steer(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }
    const res = await this._applySteer(body?.message, "authorized-session-controller");
    return res.ok ? json(res, 200) : json({ error: res.error }, res.status);
  }

  async setControl(newStatus, eventKind, request) {
    const meta = await this.state.storage.get(META_KEY);
    if (!meta) return json({ error: "session not found" }, 404);
    if (TERMINAL.has(meta.status)) return json({ error: "SESSION_TERMINAL", status: meta.status }, 409);
    let reason = "";
    try {
      const b = await request.json();
      reason = String(b?.reason ?? "");
    } catch {
      /* empty body allowed */
    }
    meta.status = newStatus;
    meta.updated_at = new Date().toISOString();
    await this.state.storage.put(META_KEY, meta);
    const ev = await this._recordEvent(eventKind, "founder", { reason, status: newStatus });
    await this._broadcast({ type: "session.event", session_id: meta.session_id, status: meta.status, event: ev });
    return json({ ok: true, status: meta.status, event: ev }, 200);
  }

  async upgrade(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return json({ error: "expected a websocket upgrade" }, 426);
    }
    const snap = await this._snapshot();
    if (!snap.meta) return json({ error: "session not found" }, 404);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // The edge overwrites the header after authentication; persist authority across hibernation.
    this.state.acceptWebSocket(server, [request.headers.get("x-estate-session-control") === "1" ? "control" : "observe"]);
    server.send(JSON.stringify({ type: "session.snapshot", ...snap }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (message === "ping") {
      ws.send("pong");
      return;
    }
    let frame;
    try {
      frame = JSON.parse(String(message));
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "invalid JSON frame" }));
      return;
    }
    const controlFrame = ["session.steer", "session.interrupt", "session.resume"].includes(frame?.type);
    if (controlFrame && !this.state.getTags?.(ws)?.includes("control")) {
      ws.send(JSON.stringify({ type: "error", error: "SESSION_CONTROL_AUTHORITY_REQUIRED" }));
      return;
    }
    if (frame?.type === "session.steer") {
      const res = await this._applySteer(frame.message, "authorized-session-controller");
      if (!res.ok) ws.send(JSON.stringify({ type: "error", error: res.error }));
      return;
    }
    if (frame?.type === "session.interrupt" || frame?.type === "session.resume") {
      const nextStatus = frame.type === "session.interrupt" ? "INTERRUPTED" : "RUNNING";
      const kind = frame.type === "session.interrupt" ? "session.interrupted" : "session.resumed";
      const meta = await this.state.storage.get(META_KEY);
      if (meta && TERMINAL.has(meta.status)) {
        ws.send(JSON.stringify({ type: "error", error: "SESSION_TERMINAL" }));
        return;
      }
      if (meta) {
        meta.status = nextStatus;
        meta.updated_at = new Date().toISOString();
        await this.state.storage.put(META_KEY, meta);
        const ev = await this._recordEvent(kind, "founder", { reason: String(frame.reason ?? "") });
        await this._broadcast({ type: "session.event", session_id: meta.session_id, status: meta.status, event: ev });
      }
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}
