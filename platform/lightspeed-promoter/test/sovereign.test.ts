// I-9220 /v1 doors: falsifiers against a real SQLite (node:sqlite), real ECDSA P-256 keys and a
// real WebAuthn-shaped assertion. Each test names the rule it would catch being broken.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import {
  LightspeedBranchDO,
  d1SealCanonical,
  detectD1GuardedPaths,
  handleSovereign,
  readCandidateIdentity,
  validateOneShotModel,
  sha256Hex,
  signEs256Receipt,
  type SovereignEnv,
} from "../src/sovereign.ts";

const TREE = "a".repeat(40);
const BASE = "b".repeat(40);
const INGRESS = "ingress-token-0123456789";
const BUS = "bus-token-0123456789";

function sqlState() {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const sql = {
    exec(query: string, ...b: unknown[]) {
      const stmt = db.prepare(query);
      const rows = /^\s*(select|with)/i.test(query) ? (stmt.all(...(b as never[])) as Array<Record<string, unknown>>) : (stmt.run(...(b as never[])), []);
      return { toArray: () => rows };
    },
  };
  return { state: { storage: { sql, setAlarm: (ms: number) => void (alarm = ms), transactionSync: <T>(fn:()=>T):T=>{db.exec("BEGIN");try{const v=fn();db.exec("COMMIT");return v;}catch(e){db.exec("ROLLBACK");throw e;}} } }, alarm: () => alarm, db };
}

async function keys() {
  const receipt = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const founder = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    receiptPriv: JSON.stringify(await crypto.subtle.exportKey("jwk", receipt.privateKey)),
    founderPub: JSON.stringify(await crypto.subtle.exportKey("jwk", founder.publicKey)),
    founder,
  };
}

function rig(env: Partial<SovereignEnv>, now = () => 1_800_000_000_000) {
  const dos = new Map<string, LightspeedBranchDO>();
  const states = new Map<string, ReturnType<typeof sqlState>>();
  const full: SovereignEnv = {
    ALLOWED_TARGETS: "chidionyema/idp:main",
    LIGHTSPEED_SUBMIT_INGRESS_TOKEN: INGRESS,
    LIGHTSPEED_GENESIS_BUS_TOKEN: BUS,
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_FOUNDER_CHAT_ID: "c",
    __now: now,
    __fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    ...env,
    LIGHTSPEED_BRANCH_DO: {
      idFromName: (n: string) => n,
      get: (id: unknown) => ({
        fetch: (r: Request) => {
          const k = String(id);
          if (!dos.has(k)) {
            const s = sqlState();
            states.set(k, s);
            dos.set(k, new LightspeedBranchDO(s.state, full));
          }
          return dos.get(k)!.fetch(r);
        },
      }),
    },
  };
  return { env: full, dos, states };
}

const call = (env: SovereignEnv, path: string, init: RequestInit = {}) =>
  handleSovereign(new Request(`https://lightspeed.meridianlabs.cloud${path}`, init), env) as Promise<Response>;

const b64url = (u: Uint8Array) => Buffer.from(u).toString("base64url");

function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (x: Uint8Array) => {
    let v = Array.from(x);
    while (v.length > 1 && v[0] === 0) v.shift();
    if (v[0] & 0x80) v = [0, ...v];
    return [0x02, v.length, ...v];
  };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

async function passkeyAssertion(priv: CryptoKey, canonical: string, { uv = true } = {}) {
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))));
  const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin: "https://live.meridianlabs.cloud" }));
  const authData = new Uint8Array(37);
  authData[32] = uv ? 0x05 : 0x01;
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataJSON));
  const signed = new Uint8Array([...authData, ...clientHash]);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, signed));
  return { authenticatorData: b64url(authData), clientDataJSON: b64url(clientDataJSON), signature: b64url(rawToDer(raw)) };
}

test("onboarding answers with no secrets at all, and names only role namespaces", async () => {
  const { env } = rig({ TELEGRAM_BOT_TOKEN: undefined, LIGHTSPEED_RECEIPT_ES256_PRIV_JWK: undefined });
  const res = await call(env, "/v1/onboarding/bootstrap");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.soleSubmitDoor, "https://lightspeed.meridianlabs.cloud/v1/submissions");
  assert.ok(body.allowedRoleNamespaces.every((r: string) => r.startsWith("role:")));
});

test("mutating doors fail closed while the founder's Telegram is unbound", async () => {
  const { env } = rig({ TELEGRAM_BOT_TOKEN: undefined });
  for (const p of ["/v1/custody/prompt", "/v1/submissions", "/v1/reconciler/reap-zombie-claims"]) {
    assert.equal((await call(env, p, { method: "POST", body: "{}", headers: { Authorization: `Bearer ${INGRESS}` } })).status, 503, p);
  }
});

test("custody: verbatim prompt, its sha256, a 300 s alarm, a signed receipt; same id with other words is refused", async () => {
  const k = await keys();
  const { env, states } = rig({ LIGHTSPEED_RECEIPT_ES256_PRIV_JWK: k.receiptPriv });
  assert.equal((await call(env, "/v1/custody/prompt", { method: "POST", body: JSON.stringify({ prompt_verbatim: "x" }) })).status, 401);
  const prompt = "ship it  \n exactly as typed";
  const res = await call(env, "/v1/custody/prompt", {
    method: "POST",
    headers: { Authorization: `Bearer ${INGRESS}` },
    body: JSON.stringify({ prompt_verbatim: prompt, surface: "telegram", session_id: "s1", instruction_id: "I-1" }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.promptSha256, await sha256Hex(prompt));
  assert.ok(body.es256CustodySig);
  const st = states.get("chidionyema/idp:main")!;
  const row = st.db.prepare("SELECT prompt_verbatim FROM instruction_custody_ledger WHERE instruction_id='I-1'").get() as { prompt_verbatim: string };
  assert.equal(row.prompt_verbatim, prompt, "stored byte for byte");
  assert.equal(st.alarm(), 1_800_000_000_000 + 300_000);
  const clash = await call(env, "/v1/custody/prompt", {
    method: "POST",
    headers: { Authorization: `Bearer ${INGRESS}` },
    body: JSON.stringify({ prompt_verbatim: "different words", instruction_id: "I-1" }),
  });
  assert.equal(clash.status, 409);
});

test("custody without a receipt key is a named 503, never an exception", async () => {
  const { env } = rig({});
  const res = await call(env, "/v1/custody/prompt", {
    method: "POST",
    headers: { Authorization: `Bearer ${INGRESS}` },
    body: JSON.stringify({ prompt_verbatim: "p" }),
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "RECEIPT_KEY_UNPROVISIONED");
});

test("submissions: allowlist, vendor-named actor refused, missing tree refused, plain path admitted", async () => {
  const k = await keys();
  const { env } = rig({ LIGHTSPEED_RECEIPT_ES256_PRIV_JWK: k.receiptPriv });
  const sub = (b: Record<string, unknown>) =>
    call(env, "/v1/submissions", { method: "POST", headers: { Authorization: `Bearer ${INGRESS}` }, body: JSON.stringify(b) });
  const good = { repo: "chidionyema/idp", instruction_id: "I-2", exact_tree_sha: TREE, tested_base_oid: BASE, actor_role: "role:coder", changed_files: [{ filename: "docs/a.md" }] };
  assert.equal((await sub({ ...good, repo: "evil/repo" })).status, 403);
  assert.equal((await sub({ ...good, actor_role: "claude-forge" })).status, 422);
  assert.equal((await sub({ ...good, exact_tree_sha: "zz" })).status, 422);
  assert.equal((await sub(good)).status, 409, "no immutable instruction custody");
  await call(env, "/v1/custody/prompt", { method: "POST", headers: { Authorization: `Bearer ${INGRESS}` }, body: JSON.stringify({ prompt_verbatim: "ship the change", instruction_id: "I-2", session_id: "s2", surface: "test" }) });
  const responses = await Promise.all([sub(good), sub(good)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  const admitted = await responses.find((r) => r.status === 201)!.json();
  const replay = await responses.find((r) => r.status === 409)!.json();
  assert.equal(admitted.state, "ADMITTED");
  assert.equal(replay.error, "CANDIDATE_ALREADY_RESERVED");
  assert.equal(replay.candidateId, admitted.candidateId);
  assert.equal((await sub(good)).status, 409);
});

test("guarded paths need a real Face ID assertion over this exact tree (and renames count both names)", async () => {
  const k = await keys();
  const { env } = rig({ LIGHTSPEED_RECEIPT_ES256_PRIV_JWK: k.receiptPriv, FOUNDER_WEBAUTHN_P256_PUB_JWK: k.founderPub });
  assert.deepEqual(detectD1GuardedPaths([{ previous_filename: ".github/workflows/x.yml", filename: "docs/x.yml" }]), [".github/workflows/x.yml"]);
  assert.deepEqual(detectD1GuardedPaths([{ filename: "docs/../.github/x" }]), ["TRAVERSAL_GUARD:docs/../.github/x"]);
  const changed = [{ filename: ".github/workflows/ci.yml" }];
  const hash = await sha256Hex(".github/workflows/ci.yml");
  const canonical = d1SealCanonical("chidionyema/idp", TREE, hash, "web");
  const sub = (seal: unknown, tree = TREE) =>
    call(env, "/v1/submissions", {
      method: "POST",
      headers: { Authorization: `Bearer ${INGRESS}` },
      body: JSON.stringify({ repo: "chidionyema/idp", instruction_id: "I-3", exact_tree_sha: tree, tested_base_oid: BASE, actor_role: "role:coder", changed_files: changed, founder_d1_seal: seal }),
    });
  await call(env, "/v1/custody/prompt", { method: "POST", headers: { Authorization: `Bearer ${INGRESS}` }, body: JSON.stringify({ prompt_verbatim: "ship guarded change", instruction_id: "I-3", session_id: "s3", surface: "test" }) });
  const none = await sub(undefined);
  assert.equal(none.status, 403);
  assert.equal((await none.json()).sealChallenge, canonical);
  assert.equal((await sub(await passkeyAssertion(k.founder.privateKey, canonical, { uv: false }))).status, 403, "no Face ID flag");
  assert.equal((await sub(await passkeyAssertion(k.founder.privateKey, canonical), "c".repeat(40))).status, 403, "seal for another tree");
  assert.equal((await sub(await passkeyAssertion(k.founder.privateKey, canonical))).status, 201);
});

test("reaper routes vendor-named or idle claims to a role and leaves a live role claim alone", async () => {
  const { env } = rig({});
  const res = await call(env, "/v1/reconciler/reap-zombie-claims", {
    method: "POST",
    headers: { Authorization: `Bearer ${BUS}` },
    body: JSON.stringify({
      issues: [
        { number: 1, claimed_by: "claude-forge", last_active_sec_ago: 10, merged_unproven: true },
        { number: 2, claimed_by: "role:coder", last_active_sec_ago: 10, merged_unproven: false },
        { number: 3, claimed_by: "role:coder", last_active_sec_ago: 9000, merged_unproven: false },
      ],
    }),
  });
  const body = await res.json();
  assert.deepEqual(body.reaped.map((r: { issue: number }) => r.issue), [1, 3]);
  assert.equal(body.reaped[0].newRoute, "role:verifier -> bin/verify_three_proofs.py");
});

test("the alarm advances custody checkpoints and reaps expired candidates", async () => {
  const k = await keys();
  let t = 1_800_000_000_000;
  const { env, states, dos } = rig({ LIGHTSPEED_RECEIPT_ES256_PRIV_JWK: k.receiptPriv }, () => t);
  await call(env, "/v1/custody/prompt", { method: "POST", headers: { Authorization: `Bearer ${INGRESS}` }, body: JSON.stringify({ prompt_verbatim: "p", instruction_id: "I-4" }) });
  await call(env, "/v1/submissions", {
    method: "POST",
    headers: { Authorization: `Bearer ${INGRESS}` },
    body: JSON.stringify({ repo: "chidionyema/idp", instruction_id: "I-4", exact_tree_sha: TREE, tested_base_oid: BASE, actor_role: "role:coder", changed_files: [] }),
  });
  t += 900_001;
  await dos.get("chidionyema/idp:main")!.alarm();
  const st = states.get("chidionyema/idp:main")!;
  assert.match((st.db.prepare("SELECT status FROM instruction_custody_ledger WHERE instruction_id='I-4'").get() as { status: string }).status, /^CHECKPOINT_1_VERIFIED$/);
  assert.equal((st.db.prepare("SELECT state FROM candidates").get() as { state: string }).state, "REJECTED_GATE");
});

test("the worker routes /v1 to the new doors and keeps /health on the existing promoter", async () => {
  const { env } = rig({});
  const base = { MODE: "production", TARGET_BRANCH: "main", COMMIT_SHA: "x", REPO: "chidionyema/idp" };
  const v1 = await worker.fetch(new Request("https://lightspeed.meridianlabs.cloud/v1/onboarding/bootstrap"), { ...base, ...env } as never);
  assert.equal(v1.status, 200);
  const health = await worker.fetch(new Request("https://lightspeed.meridianlabs.cloud/health"), { ...base, ...env } as never);
  assert.equal((await health.json()).service, "lightspeed-promoter");
});

test("the release's derived receipt key signs a receipt the public half verifies; same root, same key", async () => {
  const { deriveReceiptJwk } = await import("../scripts/derive-receipt-jwk.mjs");
  const a = deriveReceiptJwk("root-under-test");
  const b = deriveReceiptJwk("root-under-test");
  assert.deepEqual(a.pubJwk, b.pubJwk);
  assert.notDeepEqual(deriveReceiptJwk("another-root").pubJwk, a.pubJwk);
  const msg = "CUSTODY:I-9230:abc:1";
  const sigB64 = await signEs256Receipt(JSON.stringify(a.jwk), msg);
  assert.ok(sigB64);
  const pub = await crypto.subtle.importKey("jwk", a.pubJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const raw = Uint8Array.from(atob(sigB64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, raw, new TextEncoder().encode(msg)), true);
  assert.throws(() => deriveReceiptJwk(""), /BLIND/);
});

test("one-shot candidate identity is read from GitHub; tree, base and truncated manifest cannot be forged",async()=>{const commit="c".repeat(40);const read=(over:Record<string,unknown>={},files= [{filename:".github/workflows/ci.yml"}])=>async(path:string)=>new Response(JSON.stringify(path.startsWith("/git/commits/")?{sha:commit,tree:{sha:TREE},parents:[{sha:BASE}],...over}:{status:"ahead",ahead_by:1,behind_by:0,files}));const identity=await readCandidateIdentity(read(),commit,TREE,BASE);assert.deepEqual(detectD1GuardedPaths(identity.files),[".github/workflows/ci.yml"]);await assert.rejects(readCandidateIdentity(read({tree:{sha:BASE}}),commit,TREE,BASE),/MISMATCH/);await assert.rejects(readCandidateIdentity(read({parents:[{sha:TREE}]}),commit,TREE,BASE),/MISMATCH/);await assert.rejects(readCandidateIdentity(read({},Array.from({length:300},(_,i)=>({filename:"docs/"+i}))),commit,TREE,BASE),/INCOMPLETE/);});
test("materialisation refuses caller-supplied benign manifest when GitHub shows a guarded file",async()=>{const k=await keys(),commit="c".repeat(40);const {env}=rig({LIGHTSPEED_RECEIPT_ES256_PRIV_JWK:k.receiptPriv,GH_DISPATCHER_APP_TOKEN:"fixture",__fetch:(async(url:RequestInfo|URL)=>{const u=String(url);return new Response(JSON.stringify(u.includes("/git/commits/")?{sha:commit,tree:{sha:TREE},parents:[{sha:BASE}]}:u.includes("/compare/")?{status:"ahead",ahead_by:1,behind_by:0,files:[{filename:".github/workflows/ci.yml"}]}:{object:{sha:BASE}}));}) as typeof fetch});const post=(path:string,body:unknown)=>call(env,path,{method:"POST",headers:{Authorization:`Bearer ${INGRESS}`},body:JSON.stringify(body)});await post("/v1/custody/prompt",{instruction_id:"I-manifest",prompt_verbatim:"ship"});const r=await post("/v1/submissions",{repo:"chidionyema/idp",instruction_id:"I-manifest",candidate_commit_sha:commit,exact_tree_sha:TREE,tested_base_oid:BASE,actor_role:"role:coder",changed_files:[{filename:"docs/benign.md"}]});assert.equal(r.status,403);assert.equal((await r.json()).error,"D1_CORE_SECURITY_SEAL_REQUIRED");});

test("one-shot mathematical model refuses cycles, omission, unknown dependencies, cost and deadline breaches",()=>{const expected={instruction:"I",promptSha:"p",commit:"c",tree:"t",base:"b",requirements:["sc-01","adv-fail-closed"],now:1000,maxMs:1000};const good={version:1,instruction:"I",prompt_sha256:"p",commit:"c",tree:"t",base:"b",incremental_cost_pence:0,paid_inference_calls:0,deadline_ms:1900,steps:[{id:"p",kind:"prepare",depends_on:[],max_ms:100},{id:"e",kind:"effect",depends_on:["p"],max_ms:100,operation:"promote_exact_commit",resource:"c",compensation:"verified_rollback_or_freeze"},{id:"v",kind:"verify",depends_on:["e"],max_ms:100,requirements:["sc-01","adv-fail-closed"]}]};assert.equal(validateOneShotModel(good,expected),null);for(const mutate of [(m:any)=>m.steps[0].depends_on=["v"],(m:any)=>m.steps[2].requirements=["sc-01"],(m:any)=>m.steps[2].depends_on=["unknown"],(m:any)=>m.incremental_cost_pence=1,(m:any)=>m.steps[0].max_ms=1000,(m:any)=>m.commit="other",(m:any)=>m.steps[2].depends_on=["p"]]){const m=structuredClone(good);mutate(m);assert.notEqual(validateOneShotModel(m,expected),null);}});

test("atomic effect reservation survives ambiguous transport; a later alarm reconciles without repeating the write",async()=>{const k=await keys();let main=BASE,writes=0;const commit="c".repeat(40);const {env,states,dos}=rig({LIGHTSPEED_RECEIPT_ES256_PRIV_JWK:k.receiptPriv,QUEUE_TARGETS:"chidionyema/idp:main",__gh:{getRef:async()=>main,getCommit:async()=>({tree:TREE,parents:[BASE]}),contains:async(a,b)=>a===b,advance:async()=>{writes++;main=commit;throw Error("lost reply")},request:async()=>new Response(JSON.stringify({total_count:1,check_runs:[{id:1,name:"ci-success",status:"completed",conclusion:"success"}]}))}});await call(env,"/v1/custody/prompt",{method:"POST",headers:{Authorization:`Bearer ${INGRESS}`},body:JSON.stringify({instruction_id:"I-effect",prompt_verbatim:"ship"})});const st=states.get("chidionyema/idp:main")!,d=dos.get("chidionyema/idp:main")!,model=JSON.stringify({fixture:true}),digest=await sha256Hex(model),now=1800000000000;st.db.prepare("INSERT INTO candidates VALUES (?,?,?,?,?,?,?,?,?,?)").run("cand","I-effect","chidionyema/idp",BASE,TREE,"role:coder","ADMITTED",now+60000,null,now);st.db.prepare("INSERT INTO candidate_identity VALUES (?,?,?,?,?)").run("cand",commit,TREE,BASE,"manifest");st.db.prepare("INSERT INTO candidate_execution_model VALUES (?,?,?,?)").run("cand",digest,model,now+60000);st.db.prepare("INSERT INTO candidate_effect VALUES (?,?,?,?,?,?,?)").run("cand",commit,BASE,digest,"READY","",now);const go=()=>d.fetch(new Request("https://do.internal/verify-and-promote",{method:"POST",body:JSON.stringify({candidateId:"cand"})}));assert.equal((await go()).status,409);assert.equal(writes,1);await d.alarm();assert.equal(writes,1);assert.equal((st.db.prepare("SELECT state FROM candidate_effect").get() as any).state,"OBSERVED");assert.equal((await go()).status,200);assert.equal(writes,1);});

test("runtime accepts independently signed exact-candidate evidence once, never promotes it to universal yield",async()=>{
  const k=await keys(),now=1800000000000,commit="c".repeat(40);
  const publicJwk=await crypto.subtle.exportKey("jwk",k.founder.publicKey);
  const {env,states}=rig({LIGHTSPEED_RECEIPT_ES256_PRIV_JWK:k.receiptPriv,OPTIMUS_TRUST_JSON:JSON.stringify({optimus:{publicJwk,services:["apis"]}})});
  const request=(certificate:unknown,token=BUS)=>call(env,"/v1/certifications",{method:"POST",headers:{Authorization:"Bearer "+token},body:JSON.stringify({certificate})});
  assert.equal((await request({},INGRESS)).status,401);
  assert.equal((await request({candidateId:"cand",certificateId:"proof",verifierAuthorityId:"optimus"})).status,404);
  const st=states.get("chidionyema/idp:main")!;
  st.db.prepare("INSERT INTO candidates VALUES (?,?,?,?,?,?,?,?,?,?)").run("cand","I-proof","chidionyema/idp",BASE,TREE,"role:coder","PROMOTED",now+60000,null,now-2000);
  st.db.prepare("INSERT INTO candidate_effect VALUES (?,?,?,?,?,?,?)").run("cand",commit,BASE,"model","OBSERVED","",now-1000);
  const {certificatePayload}=await import("../src/universal_lifecycle.ts");
  type Cert=import("../src/universal_lifecycle.ts").OptimusFitnessCertificate;
  const proofs=["artifact_identity","operational_behaviour","independent_effect"].map((proofClass,i)=>({proofClass,provenanceSource:"source"+i,observerPlane:"plane"+i,observedArtifactSha:TREE,passed:true,observedAtMs:now-100,evidenceDigest:String(i+1).repeat(64)})) as unknown as Cert["proofs"];
  const cert:Cert={certificateId:"proof",candidateId:"cand",instructionId:"I-proof",serviceClass:"apis",exactTreeSha:TREE,deploymentId:"live-deployment",verifierAuthorityId:"optimus",chronosClockId:"clock",issuedAtMs:now,proofs,es256Signature:""};
  const sign=async(c:Cert):Promise<Cert>=>({...c,es256Signature:b64url(new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},k.founder.privateKey,new TextEncoder().encode(certificatePayload(c)))))});
  const signed=await sign(cert);
  assert.equal((await request({...signed,instructionId:"wrong"})).status,422);
  const accepted=await request(signed);
  assert.equal(accepted.status,201);
  assert.equal((await accepted.json()).operationalYield,0);
  assert.equal((await request(signed)).status,200);
  assert.equal((await request(await sign({...cert,deploymentId:"other"}))).status,409);
  assert.equal((st.db.prepare("SELECT COUNT(*) AS n FROM receipt_outbox WHERE outcome = 'INDEPENDENT_SERVICE_PROOF_ACCEPTED'").get() as any).n,1);
  assert.equal((st.db.prepare("SELECT state FROM candidates").get() as any).state,"PROMOTED");
  env.OPTIMUS_TRUST_JSON=undefined;
  assert.equal((await request(signed)).status,503);
});

test("signed policy pin requires distinct authority signatures, CAS epoch, expiry and serial clamp",async()=>{
 const {receiptPriv}=await keys();
 const pair=async()=>crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]) as Promise<CryptoKeyPair>;
 const c=await pair(),g=await pair();
 const trust={conscience:{id:"conscience",publicJwk:await crypto.subtle.exportKey("jwk",c.publicKey)},genesis:{id:"genesis",publicJwk:await crypto.subtle.exportKey("jwk",g.publicKey)}};
 let now=1800000000000;
 const target="chidionyema/idp:main";
 const {env}=rig({QUEUE_TARGETS:target,QUEUE_REQUIRED_CHECKS:"ci-success",LIGHTSPEED_POLICY_TRUST_JSON:JSON.stringify(trust),LIGHTSPEED_RECEIPT_ES256_PRIV_JWK:receiptPriv},()=>now);
 const {policyPayload}=await import("../src/signed-policy.mjs");
 const sign=async(k:CryptoKey,p:any)=>Buffer.from(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},k,new TextEncoder().encode(policyPayload(p)))).toString("base64");
 const p:any={schema:"LIGHTSPEED-POLICY-V1",target,epoch:1,previous_sha:null,instruction_id:"I-8986",issued_at_ms:now,not_before_ms:now,expires_at_ms:now+60000,batch_ceiling:4,emergency_reserved_slots:1,evidence_sha:"a".repeat(64),shadow_receipt_sha:"b".repeat(64),conscience_id:"conscience",genesis_id:"genesis"};
 const seal=async(v:any)=>({...v,conscience_signature:await sign(c.privateKey,v),genesis_signature:await sign(g.privateKey,v)});
 const path="/v1/queue/policy?target="+encodeURIComponent(target);
 const send=(v:any,token=BUS)=>call(env,path,{method:"POST",headers:{authorization:"Bearer "+token},body:JSON.stringify({policy:v})});
 const sealed=await seal(p);
 assert.equal((await send(sealed,"bad")).status,401);
 assert.equal((await send({...sealed,batch_ceiling:8})).status,422);
 const first=await send(sealed);assert.equal(first.status,201);const a=await first.json() as any;assert.equal(a.enforcedBatchCeiling,1);
 assert.equal((await send(sealed)).status,200);
 assert.equal((await send(await seal({...p,epoch:3,previous_sha:a.policySha}))).status,409);
 assert.equal((await send(await seal({...p,epoch:2,previous_sha:a.policySha}))).status,201);
 now+=60000;assert.equal((await send(sealed)).status,422);
});

test("causal evidence is dual signed, exact-batch bound and append-only, never an execution grant",async()=>{
 const {receiptPriv}=await keys();
 const make=async()=>crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]) as Promise<CryptoKeyPair>;
 const c=await make(),g=await make(),now=1800000000000,target="chidionyema/idp:main",base="a".repeat(40),tip="b".repeat(40),baseTree="d".repeat(40),tipTree="e".repeat(40);
 const trust={conscience:{id:"conscience",publicJwk:await crypto.subtle.exportKey("jwk",c.publicKey)},genesis:{id:"genesis",publicJwk:await crypto.subtle.exportKey("jwk",g.publicKey)}};
 const {env,states}=rig({QUEUE_TARGETS:target,LIGHTSPEED_POLICY_TRUST_JSON:JSON.stringify(trust),LIGHTSPEED_RECEIPT_ES256_PRIV_JWK:receiptPriv,__gh:{getCommit:async(sha:string)=>({tree:sha===base?baseTree:tipTree,parents:[]})} as any},()=>now);
 await call(env,"/v1/queue/state",{headers:{authorization:"Bearer "+BUS}});
 const db=states.get(target)!.db;
 const batch={id:"b1",base,tip,members:[["A","1".repeat(40),tip],["B","2".repeat(40),tip]],started:1};
 db.prepare("INSERT INTO queue_state(target,state_json,updated_ms) VALUES(?,?,?)").run(target,JSON.stringify({lanes:{},history:[],batch:null,queued:[],isolation:{b1:{batch,reason:"red",state:"DEPENDENCY_EVIDENCE_REQUIRED",observedAt:2}}}),now);
 const {causalEvidencePayload}=await import("../src/causal-evidence.mjs");
 const sign=async(k:CryptoKey,p:any)=>Buffer.from(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},k,new TextEncoder().encode(causalEvidencePayload(p)))).toString("base64");
 const obs=(mask:number,verdict:string,n:number)=>({base,tip,mask,tree:mask===0?baseTree:tipTree,context_sha:"c".repeat(64),receipt_sha:n.toString(16).padStart(64,"0"),run_id:"run-"+n,verdict});
 const p:any={schema:"LIGHTSPEED-CAUSAL-EVIDENCE-V1",target,batch_id:"b1",epoch:1,previous_sha:null,instruction_id:"I-8986",issued_at_ms:now,expires_at_ms:now+60000,conscience_id:"conscience",genesis_id:"genesis",graph:{schema:"meridian.patch.dependencies.v1",base,tip,nodes:batch.members.map(m=>({id:m[0],head:m[1],depends_on:[]}))},observations:[obs(0,"PASS",1),obs(3,"FAIL",2)]};
 const seal=async(v:any)=>({...v,conscience_signature:await sign(c.privateKey,v),genesis_signature:await sign(g.privateKey,v)});
 const send=(v:any,token=BUS)=>call(env,"/v1/queue/causal-evidence?target="+encodeURIComponent(target),{method:"POST",headers:{authorization:"Bearer "+token},body:JSON.stringify({evidence:v})});
 const sealed=await seal(p);
 assert.equal((await send(sealed,"bad")).status,401);
 assert.equal((await send({...sealed,observations:[]})).status,422);
 const first=await send(sealed);assert.equal(first.status,201);const a=await first.json() as any;assert.equal(a.operationalYield,0);assert.deepEqual(a.result.next,[]);
 assert.equal((await send(sealed)).status,200);
 assert.equal((await send(await seal({...p,epoch:2,previous_sha:a.evidenceSha,observations:[obs(3,"PASS",3)]}))).status,409);
 const second=await send(await seal({...p,epoch:2,previous_sha:a.evidenceSha,observations:[...p.observations,obs(3,"PASS",3)]}));
 assert.equal(second.status,201);const b=await second.json() as any;assert.equal(b.result.state,"P0_GATE_NONDETERMINISM");assert.deepEqual(b.result.strikes,[]);
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM queue_causal_evidence").get()!.n,1);
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM receipt_outbox").get()!.n,2);
});

test("POST /v1/grants/introspect fails closed (401/503) and delegates valid mtg1_ grants to LIVE_STATE_HTTP", async () => {
  const { env } = rig();
  assert.equal((await call(env, "/v1/grants/introspect", { method: "POST" })).status, 401);
  assert.equal((await call(env, "/v1/grants/introspect", { method: "POST", headers: { authorization: "Bearer not-a-grant" } })).status, 401);
  assert.equal((await call(env, "/v1/grants/introspect", { method: "POST", headers: { authorization: "Bearer mtg1_testtoken" } })).status, 503);
  const wired = {
    ...env,
    LIVE_STATE_HTTP: {
      fetch: async (req: Request) => {
        assert.ok(req.url.includes("/v1/mcp/grants/introspect?tool=lightspeed.submit"));
        return new Response(JSON.stringify({ ok: true, active: true, principal: "role:coder" }), { status: 200 });
      },
    },
  };
  const okRes = await call(wired, "/v1/grants/introspect?tool=lightspeed.submit&target=chidionyema/idp", {
    method: "POST",
    headers: { authorization: "Bearer mtg1_testtoken" },
  });
  assert.equal(okRes.status, 200);
  assert.equal(((await okRes.json()) as { active: boolean }).active, true);
});
