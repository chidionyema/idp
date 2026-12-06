// I-9220 sovereign one-shot (founder attachment, 2026-12-04 08:40Z): the vendor-neutral /v1 doors on
// the LightSpeed edge, beside the existing promoter (src/index.ts routes /v1/* here and keeps every
// earlier route and the PromoterDO intact).
//
//   GET  /v1/onboarding/bootstrap             public: one onboarding contract for every agent
//   POST /v1/custody/prompt                   Bearer LIGHTSPEED_SUBMIT_INGRESS_TOKEN: verbatim prompt
//                                             custody, sha256, 300 s checkpoint alarm, ES256 receipt
//   POST /v1/submissions                      Bearer LIGHTSPEED_SUBMIT_INGRESS_TOKEN: submission
//                                             custody; guarded paths need a Face ID (WebAuthn) seal
//   POST /v1/reconciler/reap-zombie-claims    Bearer LIGHTSPEED_GENESIS_BUS_TOKEN
//   GET  /v1/receipts/ws                      Bearer LIGHTSPEED_GENESIS_BUS_TOKEN: receipt outbox
//
// Corrections to the attachment, each because the original could not run as written:
//   - custody lives in the Durable Object's own SQLite: the attachment's D1 binding named a
//     placeholder database id (00000000-...-8986) that no account holds, so every deploy would fail;
//   - the Telegram readiness check gates the mutating doors only, so onboarding answers while the
//     founder's chat secrets are still being provisioned (it returned 503 for every route);
//   - a missing receipt key is a named 503, never an exception;
//   - the Face ID seal is verified as a real WebAuthn assertion (ECDSA P-256 over
//     authenticatorData || SHA-256(clientDataJSON), DER signature, challenge bound to the exact tree):
//     a raw signature over a string, as written, is never what a passkey produces;
//   - promotion resolves the ref's GraphQL node id before updateRef (the attachment passed a
//     synthetic "REF_MAIN_..." id that GitHub rejects).
// Secrets, by name only: LIGHTSPEED_SUBMIT_INGRESS_TOKEN, LIGHTSPEED_GENESIS_BUS_TOKEN,
// GH_DISPATCHER_APP_TOKEN, GH_PROMOTER_APP_TOKEN, LIGHTSPEED_RECEIPT_ES256_PRIV_JWK,
// FOUNDER_WEBAUTHN_P256_PUB_JWK, TELEGRAM_BOT_TOKEN, TELEGRAM_FOUNDER_CHAT_ID.

// The one JavaScript door to the Telegram Bot API (idp#9228); this file never names the API itself.
import { telegramMethodUrl } from "../../lifeboat/src/telegram.js";
import { Engine as QueueEngine, emptyState, type State as QueueState } from "./queue-engine.ts";
import { policyPayload, validPolicy, verifyPolicy, nextPolicyEpoch } from "./signed-policy.mjs";
import { admitCausalEvidence, appendOnlyEvidence, evidenceMatches } from "./causal-evidence.mjs";
import { D1_GUARDED_PREFIXES, detectD1GuardedPaths } from "./path-fence.mjs";
import { GithubQueueBackend, QUEUE_PERMISSIONS, parseQueueTargets, readRequiredChecks, type QueueTarget } from "./queue-github.ts";
import { githubAppClient, githubClient, type Gh } from "./github.ts";
import { evaluateStaticTokenFallback, staticFenceMode } from "./static-token-fence.ts";
import { compilePromptToScenarios } from "../../estate-live-state/src/instruction-custody.mjs";
import { compileAdversarialScenarios } from "../../estate-live-state/src/adversarial-classes.mjs";
import { verifyOptimusCertificate, certificatePayload, type OptimusTrust, type OptimusFitnessCertificate, type DeliveryTransaction } from "./universal_lifecycle.ts";

export interface SovereignEnv {
  LIGHTSPEED_BRANCH_DO: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } };
  ALLOWED_TARGETS?: string;
  CUSTODY_QUEUE_TTL_MS?: string;
  VERIFY_DEADLINE_MS?: string;
  PROMPT_CHECKPOINT_INTERVAL_MS?: string;
  HYSTERESIS_Q_HIGH?: string;
  LIGHTSPEED_SUBMIT_INGRESS_TOKEN?: string;
  /** "grant_only" refuses the static ingress token; anything else is dual_audit (it is admitted and logged). */
  STATIC_INGRESS_FENCE_MODE?: string;
  /** Service binding to estate-live-state: where a Solomon gateway grant is asked whether it stands. */
  LIVE_STATE_HTTP?: { fetch(r: Request): Promise<Response> };
  LIGHTSPEED_GENESIS_BUS_TOKEN?: string;
  /** Independently provisioned public keys only; never derive these from LightSpeed receipt keys. */
  OPTIMUS_TRUST_JSON?: string;
  /** Distinct pre-provisioned Conscience and Genesis public verification keys. */
  LIGHTSPEED_POLICY_TRUST_JSON?: string;
  GH_DISPATCHER_APP_TOKEN?: string;
  GH_PROMOTER_APP_TOKEN?: string;
  LIGHTSPEED_RECEIPT_ES256_PRIV_JWK?: string;
  FOUNDER_WEBAUTHN_P256_PUB_JWK?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_FOUNDER_CHAT_ID?: string;
  OCI_SECONDARY_CUSTODY_URL?: string;
  // The queue (#9277): which branches it owns, the checks a candidate must pass, and the App it
  // acts as. Unset QUEUE_TARGETS means the queue is off and nothing below runs.
  QUEUE_TARGETS?: string;
  QUEUE_REQUIRED_CHECKS?: string;
  QUEUE_TICK_MS?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  __gh?: Gh;
  __fetch?: typeof fetch;
  __now?: () => number;
}

export type CandidateState =
  | "SUBMITTED"
  | "ADMITTED"
  | "CERTIFIED"
  | "PROMOTED"
  | "DEPLOYED"
  | "LIVE_VERIFIED"
  | "REJECTED_GATE"
  | "ROLLING_BACK"
  | "ROLLED_BACK_VERIFIED"
  | "RECOVERY_FAILED_FROZEN"
  | "EXPIRED_D1_SEAL";

export { D1_GUARDED_PREFIXES, detectD1GuardedPaths } from "./path-fence.mjs";

export const VENDOR_COLONISER_REGEX = /^(claude-|anthropic-|chatgpt-|openai-|gemini-|kimi-)/i;
export const ROLE_NAMESPACES = ["role:architect", "role:coder", "role:verifier", "role:triage", "role:concierge", "role:scout"];
const PROMPT_CHECKPOINT_MS = 300_000;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const fromB64url = (s: string) => fromB64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
const toB64url = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function signEs256Receipt(privJwkJson: string | undefined, canonicalPayload: string): Promise<string | null> {
  if (!privJwkJson) return null;
  const key = await crypto.subtle.importKey("jwk", JSON.parse(privJwkJson), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(canonicalPayload));
  return b64(new Uint8Array(sig));
}

/** The exact string a seal covers; its SHA-256 is the WebAuthn challenge the founder signs. */
export function d1SealCanonical(repo: string, exactTreeSha: string, guardedManifestHash: string, surface: string): string {
  return `D1_SEAL_V1:${repo}:${exactTreeSha}:${guardedManifestHash}:${surface}`;
}

/** DER ECDSA signature (what a passkey returns) to the raw r||s WebCrypto verifies. */
export function derToRaw(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30) throw new Error("not a DER sequence");
  let i = 2;
  const read = () => {
    if (der[i++] !== 0x02) throw new Error("not a DER integer");
    const len = der[i++];
    let v = der.slice(i, i + len);
    i += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = read();
  const s = read();
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

export interface WebAuthnSeal {
  authenticatorData: string; // base64url
  clientDataJSON: string; // base64url
  signature: string; // base64url, DER
}

/** A real passkey assertion over the exact tree: challenge = base64url(SHA-256(canonical)), UV set. */
export async function verifyFounderWebAuthnD1Seal(
  pubJwkJson: string | undefined,
  canonical: string,
  seal: WebAuthnSeal | null | undefined,
): Promise<boolean> {
  if (!pubJwkJson || !seal?.authenticatorData || !seal.clientDataJSON || !seal.signature) return false;
  try {
    const clientBytes = fromB64url(seal.clientDataJSON);
    const client = JSON.parse(new TextDecoder().decode(clientBytes));
    const expected = toB64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))));
    if (client.type !== "webauthn.get" || client.challenge !== expected) return false;
    const authData = fromB64url(seal.authenticatorData);
    if (authData.length < 37 || (authData[32] & 0x04) === 0) return false; // user verified (Face ID) flag
    const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientBytes));
    const signed = new Uint8Array(authData.length + 32);
    signed.set(authData, 0);
    signed.set(clientHash, authData.length);
    const key = await crypto.subtle.importKey("jwk", JSON.parse(pubJwkJson), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(fromB64url(seal.signature)), signed);
  } catch {
    return false;
  }
}

export function constantTimeBearerMatch(header: string | null, expected: string | undefined): boolean {
  if (!header || !expected || !header.startsWith("Bearer ")) return false;
  const actual = header.slice(7);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}



// A materialisable candidate must be a single, exact, fast-forward commit on the tested base.
// GitHub, not the submitting agent, supplies the complete manifest and tree identity.
export async function readCandidateIdentity(read: (path: string) => Promise<Response>, commit: string, tree: string, base: string) {
  if (![commit,tree,base].every(x=>/^[0-9a-f]{40}$/.test(x))) throw Error("CANDIDATE_IDENTITY_INVALID");
  const c=await read("/git/commits/"+commit);
  if(!c.ok)throw Error("CANDIDATE_COMMIT_UNREADABLE");
  const j=await c.json() as {sha?:string;tree?:{sha?:string};parents?:Array<{sha:string}>};
  if(j.sha!==commit||j.tree?.sha!==tree||j.parents?.length!==1||j.parents[0].sha!==base)throw Error("CANDIDATE_COMMIT_TREE_BASE_MISMATCH");
  const d=await read("/compare/"+base+"..."+commit+"?per_page=100");
  if(!d.ok)throw Error("CANDIDATE_MANIFEST_UNREADABLE");
  const v=await d.json() as {status?:string;ahead_by?:number;behind_by?:number;files?:Array<{filename:string;previous_filename?:string}>};
  // Compare files are limited to 300 by GitHub. At the limit the manifest is unproven.
  if(v.status!=="ahead"||v.ahead_by!==1||v.behind_by!==0||!Array.isArray(v.files)||v.files.length===0||v.files.length>=300||v.files.some(f=>!f||typeof f.filename!=="string"||!f.filename))throw Error("CANDIDATE_MANIFEST_INCOMPLETE");
  return {commit,tree,base,files:v.files};
}

// The execution model admits a bounded plan; it never attests that a planned proof passed.
export function validateOneShotModel(raw: unknown, expected: {instruction:string;promptSha:string;commit:string;tree:string;base:string;requirements:string[];now:number;maxMs:number}): string | null {
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return "EXECUTION_MODEL_REQUIRED";
  const m=raw as Record<string,any>;
  if(m.version!==1||m.instruction!==expected.instruction||m.prompt_sha256!==expected.promptSha||m.commit!==expected.commit||m.tree!==expected.tree||m.base!==expected.base)return "EXECUTION_MODEL_IDENTITY_MISMATCH";
  if(m.incremental_cost_pence!==0||m.paid_inference_calls!==0)return "ZERO_INCREMENTAL_COST_REQUIRED";
  if(!Number.isSafeInteger(m.deadline_ms)||m.deadline_ms<=expected.now||m.deadline_ms-expected.now>expected.maxMs)return "EXECUTION_DEADLINE_INVALID";
  if(!Array.isArray(m.steps)||m.steps.length<3||m.steps.length>256)return "EXECUTION_GRAPH_INVALID";
  const ids=new Map<string,any>(),covered=new Set<string>(),effects=new Set<string>();
  const required=new Set(expected.requirements);
  if(!required.size||required.size!==expected.requirements.length)return "REQUIREMENT_DENOMINATOR_INVALID";
  for(const x of m.steps){
    if(!x||typeof x.id!=="string"||!/^[a-zA-Z0-9_-]{1,96}$/.test(x.id)||ids.has(x.id)||!["prepare","effect","verify"].includes(x.kind)||!Array.isArray(x.depends_on)||new Set(x.depends_on).size!==x.depends_on.length||!Number.isSafeInteger(x.max_ms)||x.max_ms<1)return "EXECUTION_STEP_INVALID";
    ids.set(x.id,x);
    if(x.kind==="effect"){
      if(x.operation!=="promote_exact_commit"||x.resource!==expected.commit||x.compensation!=="verified_rollback_or_freeze"||effects.size)return "UNSUPPORTED_OR_CONFLICTING_EFFECT";
      effects.add(x.id);
    }
    if(x.kind==="verify"){
      if(!Array.isArray(x.requirements)||!x.requirements.length||x.requirements.some((r:unknown)=>typeof r!=="string"||!required.has(r)))return "VERIFICATION_REQUIREMENTS_INVALID";
      for(const r of x.requirements){if(covered.has(r))return "DUPLICATE_REQUIREMENT_ASSIGNMENT";covered.add(r);}
    }
  }
  if(effects.size!==1||covered.size!==required.size)return "EXECUTION_COVERAGE_INCOMPLETE";
  const effect=[...effects][0],visiting=new Set<string>(),done=new Map<string,{ms:number;ancestors:Set<string>}>();
  function walk(id:string):{ms:number;ancestors:Set<string>}{
    if(done.has(id))return done.get(id)!;
    if(visiting.has(id)||!ids.has(id))throw Error("EXECUTION_CYCLE_OR_UNKNOWN_DEPENDENCY");
    visiting.add(id);const x=ids.get(id);let ms=0;const ancestors=new Set<string>();
    for(const d of x.depends_on){if(typeof d!=="string")throw Error("EXECUTION_DEPENDENCY_INVALID");const v=walk(d);ms=Math.max(ms,v.ms);ancestors.add(d);for(const a of v.ancestors)ancestors.add(a);}
    visiting.delete(id);const out={ms:ms+x.max_ms,ancestors};done.set(id,out);return out;
  }
  try{
    for(const [id,x] of ids){
      const v=walk(id);
      if(v.ms>m.deadline_ms-expected.now)return "EXECUTION_CRITICAL_PATH_OVER_BUDGET";
      if(x.kind==="verify"&&!v.ancestors.has(effect))return "VERIFICATION_NOT_AFTER_EFFECT";
      if(x.kind==="prepare"&&v.ancestors.has(effect))return "PREPARATION_AFTER_EFFECT";
      if(x.kind==="effect"&&![...v.ancestors].some(a=>ids.get(a).kind==="prepare"))return "EFFECT_WITHOUT_PREPARATION";
      if(x.kind==="effect"&&[...v.ancestors].some(a=>ids.get(a).kind==="verify"))return "EFFECT_DEPENDS_ON_POST_VERIFICATION";
    }
  }catch(e){return (e as Error).message;}
  return null;
}

const allowedTargets = (env: SovereignEnv) =>
  (env.ALLOWED_TARGETS ?? "chidionyema/idp:main").split(",").map((s) => s.trim()).filter(Boolean);
const telegramReady = (env: SovereignEnv) => !!env.TELEGRAM_BOT_TOKEN && !!env.TELEGRAM_FOUNDER_CHAT_ID;
const coordinator = (env: SovereignEnv, key = "chidionyema/idp:main") =>
  env.LIGHTSPEED_BRANCH_DO.get(env.LIGHTSPEED_BRANCH_DO.idFromName(key));

export function onboardingContract() {
  return {
    ok: true,
    protocol: "GENESIS_SOVEREIGN_ONBOARDING_V1",
    zeroModelSovereignty: true,
    retiredDoors: ["greenlane.yml", "refs/heads/lane/**"],
    soleSubmitDoor: "https://lightspeed.meridianlabs.cloud/v1/submissions",
    verbatimPromptCustodyDoor: "https://lightspeed.meridianlabs.cloud/v1/custody/prompt",
    checkpointIntervalSec: 300,
    defaultPermissionMask: "0x00_NONE",
    allowedRoleNamespaces: ROLE_NAMESPACES,
    d1GuardedPrefixes: D1_GUARDED_PREFIXES,
  };
}


/**
 * One authority layer (#8925, #8302): a Solomon gateway grant (mtg1_) acts on a mutating /v1 door
 * only when live-state's introspection says it stands AND Solomon's default-deny decision for this
 * tool and target allows it. No answer from live-state is no authority; a vendor-named principal, a
 * tool outside the grant, or a repo outside its prefix is refused by the same policy as /v1/mcp.
 */
export async function solomonGrantDecision(
  authorization: string | null,
  env: SovereignEnv,
  tool: string,
  target: string,
): Promise<{ ok: true; principal: string } | { ok: false; status: number; error: string }> {
  const grant = (authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!env.LIVE_STATE_HTTP) return { ok: false, status: 401, error: "SOLOMON_AUTHORITY_UNREACHABLE" };
  let g: { active?: boolean; principal?: string; solomon?: { allow?: boolean; reason?: string } } = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ask = async () => {
      const u = `https://live.meridianlabs.cloud/v1/mcp/grants/introspect?tool=${encodeURIComponent(tool)}&target=${encodeURIComponent(target)}&tier=1`;
      const r = await env.LIVE_STATE_HTTP!.fetch(new Request(u, { method: "POST", headers: { authorization: `Bearer ${grant}` } }));
      if (!r.ok) throw new Error("authority refused introspection");
      return (await r.json()) as typeof g;
    };
    g = await Promise.race([ask(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("authority timeout")), 5000); })]);
  } catch {
    return { ok: false, status: 401, error: "SOLOMON_AUTHORITY_UNREACHABLE" };
  } finally { if (timer) clearTimeout(timer); }
  if (!g || g.active !== true || typeof g.principal !== "string" || !g.principal.trim()) return { ok: false, status: 401, error: "SOLOMON_GRANT_NOT_ACTIVE" };
  if (g.solomon?.allow !== true) return { ok: false, status: 403, error: `SOLOMON_DENIED: ${String(g.solomon?.reason ?? "no decision").slice(0, 200)}` };
  return { ok: true, principal: g.principal };
}

/** The static ingress token path of a mutating door: admitted and logged in dual_audit, refused in grant_only. */
function staticIngress(request: Request, env: SovereignEnv, door: string): { ok: true } | { ok: false; status: number; error: string } {
  const bearer = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const v = evaluateStaticTokenFallback({
    bearerToken: bearer,
    fenceMode: staticFenceMode(env),
    staticTokenMatches: constantTimeBearerMatch(request.headers.get("Authorization"), env.LIGHTSPEED_SUBMIT_INGRESS_TOKEN),
  });
  if (v.kind === "STATIC_ALLOWED_AUDIT") {
    console.warn(JSON.stringify({ event: "static_ingress_token_used", door, reason: v.reason }));
    return { ok: true };
  }
  if (v.reason === "ERR_STATIC_INGRESS_TOKEN_FENCED_USE_MTG1_GRANT") return { ok: false, status: 401, error: v.reason };
  return { ok: false, status: 401, error: door === "custody" ? "UNAUTHORIZED_CUSTODY_INGRESS" : "UNAUTHORIZED_SUBMIT_INGRESS" };
}

const isGrant = (a: string | null) => /^Bearer\s+mtg1_/i.test(a ?? "");

/** The /v1 doors. Returns null for any other path so the existing promoter keeps its routes. */
export async function handleSovereign(request: Request, env: SovereignEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/")) return null;

  if (request.method === "GET" && url.pathname === "/v1/onboarding/bootstrap") return json(200, onboardingContract());

  if (request.method === "POST" && url.pathname === "/v1/grants/introspect") {
    const auth = request.headers.get("Authorization");
    if (!isGrant(auth)) return json(401, { ok: false, error: "UNAUTHORIZED_GRANT" });
    if (!env.LIVE_STATE_HTTP) return json(503, { ok: false, error: "SOLOMON_AUTHORITY_UNBOUND" });
    const tool = url.searchParams.get("tool") ?? "lightspeed.submit";
    const target = url.searchParams.get("target") ?? "";
    const tier = url.searchParams.get("tier") ?? "1";
    const upstream = `https://live.meridianlabs.cloud/v1/mcp/grants/introspect?tool=${encodeURIComponent(tool)}&target=${encodeURIComponent(target)}&tier=${encodeURIComponent(tier)}`;
    try {
      const r = await env.LIVE_STATE_HTTP.fetch(new Request(upstream, { method: "POST", headers: { authorization: auth! } }));
      const body = await r.text();
      return new Response(body, { status: r.status, headers: { "content-type": "application/json; charset=utf-8" } });
    } catch {
      return json(503, { ok: false, error: "SOLOMON_AUTHORITY_UNREACHABLE" });
    }
  }

  const mutating = ["/v1/custody/prompt", "/v1/submissions", "/v1/reconciler/reap-zombie-claims"];
  if (mutating.includes(url.pathname) && !telegramReady(env)) {
    return json(503, { ok: false, error: "CRITICAL_READINESS_FAIL_TELEGRAM_3327_UNBOUND" });
  }

  if (request.method === "POST" && url.pathname === "/v1/custody/prompt") {
    const body = await request.text();
    if (isGrant(request.headers.get("Authorization"))) {
      let repo = "";
      try { repo = String((JSON.parse(body) as { repo?: unknown }).repo ?? ""); } catch { /* the target stays empty and Solomon denies it */ }
      const d = await solomonGrantDecision(request.headers.get("Authorization"), env, "lightspeed.custody", repo);
      if (!d.ok) return json(d.status, { ok: false, error: d.error });
    } else {
      const s = staticIngress(request, env, "custody");
      if (!s.ok) return json(s.status, { ok: false, error: s.error });
    }
    return coordinator(env).fetch(new Request("https://do.internal/custody", { method: "POST", body }));
  }

  if (request.method === "POST" && url.pathname === "/v1/submissions") {
    const viaGrant = isGrant(request.headers.get("Authorization"));
    if (!viaGrant) {
      const s = staticIngress(request, env, "submissions");
      if (!s.ok) return json(s.status, { ok: false, error: s.error });
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(await request.text());
    } catch {
      return json(400, { ok: false, error: "BODY_MUST_BE_JSON" });
    }
    if (viaGrant) {
      const d = await solomonGrantDecision(request.headers.get("Authorization"), env, "lightspeed.submit", String(payload.repo ?? ""));
      if (!d.ok) return json(d.status, { ok: false, error: d.error });
    }
    const targetKey = `${payload.repo}:${payload.target_branch || "main"}`;
    if (!allowedTargets(env).includes(targetKey)) return json(403, { ok: false, error: "TARGET_NOT_ALLOWLISTED", targetKey });
    if (VENDOR_COLONISER_REGEX.test(String(payload.actor_role || ""))) {
      return json(422, { ok: false, error: "FC_VENDOR_COLONISATION_NAMING_REJECTED", actor: payload.actor_role });
    }
    return coordinator(env, targetKey).fetch(new Request("https://do.internal/submit", { method: "POST", body: JSON.stringify(payload) }));
  }

  if (request.method === "POST" && url.pathname === "/v1/reconciler/reap-zombie-claims") {
    if (!constantTimeBearerMatch(request.headers.get("Authorization"), env.LIGHTSPEED_GENESIS_BUS_TOKEN)) {
      return json(401, { ok: false, error: "UNAUTHORIZED_GENESIS_BUS" });
    }
    return coordinator(env).fetch(new Request("https://do.internal/reap-zombie-claims", { method: "POST", body: await request.text() }));
  }

  if (request.method==="POST"&&url.pathname==="/v1/queue/causal-evidence") {
    if(!constantTimeBearerMatch(request.headers.get("Authorization"),env.LIGHTSPEED_GENESIS_BUS_TOKEN))return json(401,{ok:false,error:"UNAUTHORIZED_GENESIS_BUS"});
    const target=url.searchParams.get("target")??"";
    if(!parseQueueTargets(env.QUEUE_TARGETS,env.QUEUE_REQUIRED_CHECKS).some(t=>t.repo+":"+t.branch===target))return json(422,{ok:false,error:"QUEUE_TARGET_NOT_CONFIGURED"});
    const raw=await request.text();
    if(raw.length>510000)return json(413,{ok:false,error:"CAUSAL_EVIDENCE_TOO_LARGE"});
    let body:any;try{body=JSON.parse(raw)}catch{return json(400,{ok:false,error:"BODY_MUST_BE_JSON"});}
    if(body?.evidence?.target!==target)return json(422,{ok:false,error:"CAUSAL_TARGET_MISMATCH"});
    return coordinator(env,target).fetch(new Request("https://do.internal/queue/causal-evidence",{method:"POST",body:raw}));
  }
  if (request.method === "POST" && url.pathname === "/v1/queue/policy") {
    if (!constantTimeBearerMatch(request.headers.get("Authorization"), env.LIGHTSPEED_GENESIS_BUS_TOKEN)) return json(401,{ok:false,error:"UNAUTHORIZED_GENESIS_BUS"});
    const target=url.searchParams.get("target")??"";
    if (!parseQueueTargets(env.QUEUE_TARGETS,env.QUEUE_REQUIRED_CHECKS).some(t=>t.repo+":"+t.branch===target))return json(422,{ok:false,error:"QUEUE_TARGET_NOT_CONFIGURED"});
    const body=await request.json().catch(()=>null) as {policy?:{target?:string}}|null;
    if(body?.policy?.target!==target)return json(422,{ok:false,error:"POLICY_TARGET_MISMATCH"});
    return coordinator(env,target).fetch(new Request("https://do.internal/queue/policy",{method:"POST",body:JSON.stringify(body)}));
  }

  if (url.pathname === "/v1/queue/tick" || url.pathname === "/v1/queue/state") {
    if (!constantTimeBearerMatch(request.headers.get("Authorization"), env.LIGHTSPEED_GENESIS_BUS_TOKEN)) {
      return json(401, { ok: false, error: "UNAUTHORIZED_GENESIS_BUS" });
    }
    let targets: QueueTarget[];
    try {
      targets = parseQueueTargets(env.QUEUE_TARGETS, env.QUEUE_REQUIRED_CHECKS);
    } catch (e) {
      return json(500, { ok: false, error: "QUEUE_TARGETS_INVALID", detail: (e as Error).message });
    }
    if (!targets.length) return json(503, { ok: false, error: "QUEUE_OFF_NO_TARGETS" });
    const op = url.pathname.endsWith("/tick") ? "tick" : "state";
    const out: Record<string, unknown> = {};
    for (const t of targets) {
      const key = `${t.repo}:${t.branch}`;
      const r = await coordinator(env, key).fetch(
        new Request(`https://do.internal/queue/${op}`, { method: "POST", body: JSON.stringify({ target: key }) }),
      );
      out[key] = await r.json();
    }
    return json(200, { ok: true, queues: out });
  }

  if (request.method === "POST" && url.pathname === "/v1/certifications") {
    if (!constantTimeBearerMatch(request.headers.get("Authorization"), env.LIGHTSPEED_GENESIS_BUS_TOKEN)) {
      return json(401, { ok: false, error: "UNAUTHORIZED_GENESIS_BUS" });
    }
    const targetKey = url.searchParams.get("target") || "chidionyema/idp:main";
    if (!allowedTargets(env).includes(targetKey)) return json(403, { ok: false, error: "FORBIDDEN_TARGET" });
    return coordinator(env, targetKey).fetch(new Request("https://do.internal/certifications", { method: "POST", body: await request.text() }));
  }

  if (url.pathname === "/v1/receipts/ws") {
    if (!constantTimeBearerMatch(request.headers.get("Authorization"), env.LIGHTSPEED_GENESIS_BUS_TOKEN)) {
      return new Response("UNAUTHORIZED_BUS_STREAM", { status: 401 });
    }
    const targetKey = url.searchParams.get("target") || "chidionyema/idp:main";
    if (!allowedTargets(env).includes(targetKey)) return new Response("FORBIDDEN_TARGET", { status: 403 });
    return coordinator(env, targetKey).fetch(request);
  }

  return json(404, { ok: false, error: "NOT_FOUND" });
}

interface SqlCursor {
  toArray(): Array<Record<string, unknown>>;
}
interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}
interface DoStateLike {
  storage: { sql: SqlStorageLike; setAlarm(ms: number): Promise<void> | void; transactionSync?<T>(fn:()=>T):T };
}

export class LightspeedBranchDO {
  private sql: SqlStorageLike;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly ctx: DoStateLike;
  private readonly env: SovereignEnv;
  // Durable Objects can interleave requests across external I/O awaits.
  private readonly queueFlights = new Map<string, Promise<Record<string, unknown>>>();

  constructor(ctx: DoStateLike, env: SovereignEnv) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.fetchImpl = env.__fetch ?? fetch;
    this.now = env.__now ?? Date.now;
    for (const stmt of [
      `CREATE TABLE IF NOT EXISTS candidates (candidate_id TEXT PRIMARY KEY, instruction_id TEXT NOT NULL, repo TEXT NOT NULL,
         tested_base_oid TEXT NOT NULL, exact_tree_sha TEXT NOT NULL, actor_role TEXT NOT NULL, state TEXT NOT NULL,
         deadline_ms INTEGER NOT NULL, d1_guarded_hash TEXT, created_at_ms INTEGER NOT NULL)`,
      "CREATE INDEX IF NOT EXISTS idx_candidates_deadline ON candidates(deadline_ms)",
      "CREATE TABLE IF NOT EXISTS candidate_identity (candidate_id TEXT PRIMARY KEY, commit_sha TEXT NOT NULL, tree_sha TEXT NOT NULL, base_sha TEXT NOT NULL, manifest_sha TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS candidate_execution_model (candidate_id TEXT PRIMARY KEY, model_sha TEXT NOT NULL, model_json TEXT NOT NULL, deadline_ms INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS candidate_effect (candidate_id TEXT PRIMARY KEY, commit_sha TEXT NOT NULL, base_sha TEXT NOT NULL, model_sha TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, updated_ms INTEGER NOT NULL)",
      `CREATE TABLE IF NOT EXISTS receipt_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, candidate_id TEXT NOT NULL,
         instruction_id TEXT NOT NULL, outcome TEXT NOT NULL, es256_sig TEXT NOT NULL, payload_json TEXT NOT NULL, acked_at_ms INTEGER)`,
      `CREATE TABLE IF NOT EXISTS custody_checkpoints (instruction_id TEXT PRIMARY KEY, deadline_ms INTEGER NOT NULL,
         checkpoint_count INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS instruction_custody_ledger (instruction_id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
         surface TEXT NOT NULL, prompt_verbatim TEXT NOT NULL, prompt_sha256 TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
         next_checkpoint_ms INTEGER NOT NULL, status TEXT NOT NULL)`,
      "CREATE TABLE IF NOT EXISTS queue_policy_pin (target TEXT PRIMARY KEY, epoch INTEGER NOT NULL, policy_sha TEXT NOT NULL, policy_json TEXT NOT NULL, trust_json TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS queue_causal_evidence (target TEXT NOT NULL, batch_id TEXT NOT NULL, epoch INTEGER NOT NULL, evidence_sha TEXT NOT NULL, evidence_json TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(target,batch_id))",
      `CREATE TABLE IF NOT EXISTS queue_state (target TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_ms INTEGER NOT NULL,
         last_log TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '')`,
    ]) {
      this.sql.exec(stmt);
    }
  }

  private one(query: string, ...b: unknown[]): Record<string, unknown> | undefined {
    return this.sql.exec(query, ...b).toArray()[0];
  }

  private async scheduleEarliestDeadline(): Promise<void> {
    const c = this.one("SELECT MIN(deadline_ms) AS m FROM candidates WHERE state IN ('SUBMITTED', 'ADMITTED')")?.m;
    const k = this.one("SELECT MIN(deadline_ms) AS m FROM custody_checkpoints")?.m;
    const ds = [c, k].filter((x): x is number => typeof x === "number");
    // The queue ticks on its own clock once a target is registered: no cron, no Actions tick.
    if (this.one("SELECT COUNT(*) AS n FROM queue_state")?.n) ds.push(this.now() + this.queueTickMs());
    if(Number(this.one("SELECT COUNT(*) AS n FROM candidate_effect WHERE state='ATTEMPTED'")?.n??0)>0)ds.push(this.now()+this.queueTickMs());
    if (ds.length) await this.ctx.storage.setAlarm(Math.min(...ds));
  }

  private queueTickMs(): number {
    return Math.max(15_000, Number(this.env.QUEUE_TICK_MS ?? 60_000));
  }

  private queueGh(repo: string): Gh | null {
    if (this.env.__gh) return this.env.__gh;
    if (this.env.GITHUB_APP_ID && this.env.GITHUB_APP_PRIVATE_KEY) {
      return githubAppClient({
        repo,
        appId: this.env.GITHUB_APP_ID,
        privateKeyPem: this.env.GITHUB_APP_PRIVATE_KEY,
        permissions: QUEUE_PERMISSIONS,
        fetchImpl: this.fetchImpl,
      });
    }
    if (this.env.GH_PROMOTER_APP_TOKEN) return githubClient({ repo, token: this.env.GH_PROMOTER_APP_TOKEN, fetchImpl: this.fetchImpl });
    return null;
  }

  /** One queue tick for `key` (owner/repo:branch). State is written only after a whole tick. */
  private queueTick(key: string): Promise<Record<string, unknown>> {
    const existing = this.queueFlights.get(key);
    if (existing) return existing;
    // Install the flight before the first external read. Alarm and HTTP wakes share
    // the same result rather than reading and mutating the same persisted state twice.
    const flight = Promise.resolve().then(() => this.runQueueTick(key)).finally(() => {
      if (this.queueFlights.get(key) === flight) this.queueFlights.delete(key);
    });
    this.queueFlights.set(key, flight);
    return flight;
  }

  private async runQueueTick(key: string): Promise<Record<string, unknown>> {
    const target = parseQueueTargets(this.env.QUEUE_TARGETS, this.env.QUEUE_REQUIRED_CHECKS).find((t) => `${t.repo}:${t.branch}` === key);
    if (!target) return { ok: false, error: "QUEUE_TARGET_NOT_CONFIGURED", key };
    const gh = this.queueGh(target.repo);
    if (!gh) return { ok: false, error: "QUEUE_GITHUB_AUTH_UNPROVISIONED", key };
    const row = this.one("SELECT state_json FROM queue_state WHERE target = ?", key);
    const state: QueueState = row ? JSON.parse(String(row.state_json)) : emptyState();
    const backend = new GithubQueueBackend(gh, target, this.now);
    // No verified active policy snapshot yet: SERIAL fallback for new batches.
    const engine = new QueueEngine(backend, state, { batchSize: 1 });
    try {
      await engine.tick();
    } catch (e) {
      const err = (e as Error).message.slice(0, 500);
      this.sql.exec(
        `INSERT INTO queue_state (target, state_json, updated_ms, last_error) VALUES (?, ?, ?, ?)
         ON CONFLICT(target) DO UPDATE SET last_error = excluded.last_error, updated_ms = excluded.updated_ms`,
        key, JSON.stringify(state), this.now(), err,
      );
      return { ok: false, error: "QUEUE_TICK_FAILED", key, detail: err };
    }
    const log = [...engine.log, ...backend.log].join("\n").slice(-4000);
    this.sql.exec(
      `INSERT INTO queue_state (target, state_json, updated_ms, last_log, last_error) VALUES (?, ?, ?, ?, '')
       ON CONFLICT(target) DO UPDATE SET state_json = excluded.state_json, updated_ms = excluded.updated_ms,
         last_log = excluded.last_log, last_error = ''`,
      key, JSON.stringify(engine.s), this.now(), log,
    );
    await this.scheduleEarliestDeadline();
    return { ok: true, key, ...this.queueSummary(engine.s,key), log: engine.log };
  }

  // Only a receipt-backed pinned policy may be considered. Until path disjointness
  // and emergency capacity are independently enforced, the hard admission clamp is SERIAL.
  private activePolicy(key:string) {
    const row=this.one("SELECT * FROM queue_policy_pin WHERE target = ?",key);
    if(!row||row.trust_json!==this.env.LIGHTSPEED_POLICY_TRUST_JSON)return null;
    try{
      const p=JSON.parse(String(row.policy_json));
      if(!validPolicy(p,key,this.now()))return null;
      return {sha:String(row.policy_sha),epoch:Number(row.epoch),requestedBatchCeiling:p.batch_ceiling,expiresAt:p.expires_at_ms};
    }catch{return null;}
  }

  private async admitQueuePolicy(raw:unknown):Promise<Response>{
    if(!raw||typeof raw!=="object"||Array.isArray(raw))return json(422,{ok:false,error:"POLICY_REQUIRED"});
    const p=raw as any,key=p.target;
    if(!parseQueueTargets(this.env.QUEUE_TARGETS,this.env.QUEUE_REQUIRED_CHECKS).some(t=>t.repo+":"+t.branch===key))return json(422,{ok:false,error:"QUEUE_TARGET_NOT_CONFIGURED"});
    const trustJson=this.env.LIGHTSPEED_POLICY_TRUST_JSON;
    let trust:any,own:any;
    try{trust=JSON.parse(trustJson??"");own=JSON.parse(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK??"");}catch{return json(503,{ok:false,error:"POLICY_TRUST_UNPROVISIONED"});}
    if(!await verifyPolicy(p,key,this.now(),trust,own))return json(422,{ok:false,error:"POLICY_UNVERIFIED"});
    const policySha=await sha256Hex(policyPayload(p));
    const canonical=JSON.stringify({schema:"meridian.lightspeed.policy-pin.v1",target:key,epoch:p.epoch,policySha,previousSha:p.previous_sha,evidenceSha:p.evidence_sha,shadowReceiptSha:p.shadow_receipt_sha,requestedBatchCeiling:p.batch_ceiling,enforcedBatchCeiling:1,expiresAt:p.expires_at_ms,operationalYield:0});
    const sig=await signEs256Receipt(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK,canonical);
    const atomic=this.ctx.storage.transactionSync?.bind(this.ctx.storage);
    if(!sig||!atomic)return json(503,{ok:false,error:"POLICY_ATOMIC_RECEIPT_UNAVAILABLE"});
    return atomic(()=>{
      if(!validPolicy(p,key,this.now())||trustJson!==this.env.LIGHTSPEED_POLICY_TRUST_JSON)return json(409,{ok:false,error:"POLICY_EXPIRED_OR_TRUST_CHANGED"});
      const prior=this.one("SELECT epoch, policy_sha FROM queue_policy_pin WHERE target = ?",key);
      if(prior?.policy_sha===policySha)return json(200,{ok:true,policySha,replayed:true,enforcedBatchCeiling:1,operationalYield:0});
      if(!nextPolicyEpoch(prior?{epoch:Number(prior.epoch),policy_sha:prior.policy_sha}:null,p.epoch,p.previous_sha))return json(409,{ok:false,error:"POLICY_EPOCH_CAS_REFUSED"});
      const queue=this.one("SELECT state_json FROM queue_state WHERE target = ?",key);
      if(this.queueFlights.has(key))return json(409,{ok:false,error:"POLICY_QUEUE_BUSY"});
      if(queue){const q=JSON.parse(String(queue.state_json));if(q.batch||q.queued?.length)return json(409,{ok:false,error:"POLICY_QUEUE_BUSY"});}
      this.sql.exec("INSERT INTO queue_policy_pin (target,epoch,policy_sha,policy_json,trust_json) VALUES (?,?,?,?,?) ON CONFLICT(target) DO UPDATE SET epoch=excluded.epoch,policy_sha=excluded.policy_sha,policy_json=excluded.policy_json,trust_json=excluded.trust_json",key,p.epoch,policySha,JSON.stringify(p),trustJson);
      this.sql.exec("INSERT INTO receipt_outbox (candidate_id,instruction_id,outcome,es256_sig,payload_json) VALUES (?,?,?,?,?)","policy-"+policySha,p.instruction_id,"POLICY_PINNED_SERIAL_CLAMP",sig,canonical);
      return json(201,{ok:true,policySha,enforcedBatchCeiling:1,operationalYield:0});
    });
  }

  private async admitIsolation(raw:unknown):Promise<Response>{
    if(!raw||typeof raw!=="object"||Array.isArray(raw))return json(422,{ok:false,error:"CAUSAL_EVIDENCE_REQUIRED"});
    const p=raw as any,key=p.target;
    const target=parseQueueTargets(this.env.QUEUE_TARGETS,this.env.QUEUE_REQUIRED_CHECKS).find(t=>t.repo+":"+t.branch===key);
    if(!target)return json(422,{ok:false,error:"QUEUE_TARGET_NOT_CONFIGURED"});
    const readBatch=()=>{
      const row=this.one("SELECT state_json FROM queue_state WHERE target = ?",key);
      const state=row?JSON.parse(String(row.state_json)) as QueueState:null;
      return typeof p.batch_id==="string"&&Object.hasOwn(state?.isolation??{},p.batch_id)?state!.isolation![p.batch_id].batch:null;
    };
    const batch=readBatch();
    if(!batch||!evidenceMatches(p,key,batch,this.now()))return json(422,{ok:false,error:"CAUSAL_BATCH_IDENTITY_UNVERIFIED"});
    const trustJson=this.env.LIGHTSPEED_POLICY_TRUST_JSON;
    let trust:any,own:any;
    try{trust=JSON.parse(trustJson??"");own=JSON.parse(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK??"");}catch{return json(503,{ok:false,error:"CAUSAL_TRUST_UNPROVISIONED"});}
    const gh=this.queueGh(target.repo);
    if(!gh)return json(503,{ok:false,error:"CAUSAL_TREE_READBACK_UNAVAILABLE"});
    let trees:{base:string;tip:string};
    try{const [a,b]=await Promise.all([gh.getCommit(batch.base),gh.getCommit(batch.tip)]);trees={base:a.tree,tip:b.tree};}
    catch{return json(503,{ok:false,error:"CAUSAL_TREE_READBACK_UNAVAILABLE"});}
    const admitted=await admitCausalEvidence(p,key,batch,this.now(),trust,own,trees);
    if(!admitted)return json(422,{ok:false,error:"CAUSAL_EVIDENCE_UNVERIFIED"});
    const digest=await sha256Hex(admitted.canonical);
    const canonical=JSON.stringify({schema:"meridian.lightspeed.causal-evidence.v1",target:key,batchId:p.batch_id,epoch:p.epoch,evidenceSha:digest,result:admitted.result,operationalYield:0,authority:"EVIDENCE_ONLY"});
    const sig=await signEs256Receipt(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK,canonical);
    const atomic=this.ctx.storage.transactionSync?.bind(this.ctx.storage);
    if(!sig||!atomic)return json(503,{ok:false,error:"CAUSAL_ATOMIC_RECEIPT_UNAVAILABLE"});
    return atomic(()=>{
      const current=readBatch();
      if(!current||JSON.stringify(current)!==JSON.stringify(batch)||!evidenceMatches(p,key,current,this.now())||trustJson!==this.env.LIGHTSPEED_POLICY_TRUST_JSON)return json(409,{ok:false,error:"CAUSAL_CUSTODY_CHANGED"});
      const prior=this.one("SELECT * FROM queue_causal_evidence WHERE target = ? AND batch_id = ?",key,p.batch_id);
      if(prior?.evidence_sha===digest)return json(200,{ok:true,evidenceSha:digest,replayed:true,result:admitted.result,operationalYield:0});
      if(!appendOnlyEvidence(prior?{epoch:Number(prior.epoch),sha:prior.evidence_sha,evidence:JSON.parse(String(prior.evidence_json))}:null,p))return json(409,{ok:false,error:"CAUSAL_EVIDENCE_CHAIN_REFUSED"});
      this.sql.exec("INSERT INTO queue_causal_evidence (target,batch_id,epoch,evidence_sha,evidence_json,result_json) VALUES (?,?,?,?,?,?) ON CONFLICT(target,batch_id) DO UPDATE SET epoch=excluded.epoch,evidence_sha=excluded.evidence_sha,evidence_json=excluded.evidence_json,result_json=excluded.result_json",key,p.batch_id,p.epoch,digest,JSON.stringify(p),JSON.stringify(admitted.result));
      this.sql.exec("INSERT INTO receipt_outbox (candidate_id,instruction_id,outcome,es256_sig,payload_json) VALUES (?,?,?,?,?)","isolation-"+digest,p.instruction_id,admitted.result.state,sig,canonical);
      return json(201,{ok:true,evidenceSha:digest,result:admitted.result,operationalYield:0});
    });
  }

  private queueSummary(s: QueueState,key:string) {
    const by: Record<string, number> = {};
    for (const l of Object.values(s.lanes)) by[l.status] = (by[l.status] ?? 0) + 1;
    const policy=this.activePolicy(key);
    return { lanes: by, batch: s.batch ? { id: s.batch.id, size: s.batch.members.length, tip: s.batch.tip } : null, landed: s.landed, candidates: s.candidates,
      learning: { state:"OFFLINE_ANALYSIS_REQUIRED", observations:s.history.length, pressureObservations:s.pressureHistory?.length??0, activePolicySha:policy?.sha??null, policyEpoch:policy?.epoch??null, requestedBatchCeiling:policy?.requestedBatchCeiling??null, policyExpiresAt:policy?.expiresAt??null, newBatchCeiling:1, authority:"observation_only" } };
  }

  private queueState(key: string): Record<string, unknown> {
    const row = this.one("SELECT state_json, updated_ms, last_log, last_error FROM queue_state WHERE target = ?", key);
    if (!row) return { ok: true, key, registered: false };
    const s = JSON.parse(String(row.state_json)) as QueueState;
    return {
      ok: true,
      key,
      registered: true,
      updatedMs: row.updated_ms,
      lastError: row.last_error || null,
      ...this.queueSummary(s,key),
      causal_isolation_obligations:Object.values(s.isolation??{}),
      causal_evidence:this.sql.exec("SELECT batch_id,epoch,evidence_sha,result_json FROM queue_causal_evidence WHERE target = ?",key).toArray().map(row=>({batchId:row.batch_id,epoch:row.epoch,evidenceSha:row.evidence_sha,result:JSON.parse(String(row.result_json))})),
      learning_observations: {schema:"meridian.lightspeed.queue-observations.v1",target:key,clock_minutes:this.now()/60000,history:s.history.slice(-200),pressure:s.pressureHistory?.slice(-60)??[],active:s.batch},
      lanes_detail: Object.values(s.lanes).map((l) => ({ name: l.name, head: l.head, status: l.status, reason: l.reason })),
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/v1/receipts/ws") return this.receiptStream(request, url);
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse((await request.text()) || "{}");
    } catch {
      return json(400, { ok: false, error: "BODY_MUST_BE_JSON" });
    }
    if (url.pathname === "/custody") return this.custody(body);
    if (url.pathname === "/submit") return this.submit(body);
    if (url.pathname === "/verify-and-promote") return this.verifyAndPromote(String(body.candidateId ?? ""));
    if (url.pathname === "/certifications" && request.method === "POST") return this.admitIndependentProof(body.certificate);
    if (url.pathname === "/reap-zombie-claims") return this.reap(body);
    if (url.pathname === "/queue/policy" && request.method==="POST") return this.admitQueuePolicy(body.policy);
    if (url.pathname === "/queue/causal-evidence" && request.method==="POST") return this.admitIsolation(body.evidence);
    if (url.pathname === "/queue/tick") return json(200, await this.queueTick(String(body.target ?? "")));
    if (url.pathname === "/queue/state") return json(200, this.queueState(String(body.target ?? "")));
    return json(404, { ok: false, error: "UNKNOWN_DO_ROUTE" });
  }

  private async custody(body: Record<string, unknown>): Promise<Response> {
    const verbatim = String(body.prompt_verbatim ?? "");
    if (!verbatim) return json(400, { ok: false, error: "EMPTY_PROMPT_REJECTED" });
    const surface = String(body.surface ?? "unknown");
    const sessionId = String(body.session_id ?? "unscoped");
    const promptSha256 = await sha256Hex(verbatim);
    const nowMs = this.now();
    const instructionId = String(body.instruction_id || `I-${nowMs}-${promptSha256.slice(0, 8)}`);
    const sig = await signEs256Receipt(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK, `CUSTODY:${instructionId}:${promptSha256}:${nowMs}`);
    if (!sig) return json(503, { ok: false, error: "RECEIPT_KEY_UNPROVISIONED" });
    const existing = this.one("SELECT prompt_sha256 FROM instruction_custody_ledger WHERE instruction_id = ?", instructionId);
    if (existing && existing.prompt_sha256 !== promptSha256) {
      return json(409, { ok: false, error: "INSTRUCTION_ID_HOLDS_A_DIFFERENT_PROMPT", instructionId });
    }
    if (!existing) {
      this.sql.exec(
        `INSERT INTO instruction_custody_ledger (instruction_id, session_id, surface, prompt_verbatim, prompt_sha256,
           created_at_ms, next_checkpoint_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'CUSTODY_SEALED')`,
        instructionId, sessionId, surface, verbatim, promptSha256, nowMs, nowMs + PROMPT_CHECKPOINT_MS,
      );
      this.sql.exec(
        "INSERT OR REPLACE INTO custody_checkpoints (instruction_id, deadline_ms, checkpoint_count) VALUES (?, ?, 0)",
        instructionId, nowMs + PROMPT_CHECKPOINT_MS,
      );
    }
    let secondHome = "not_configured";
    if (this.env.OCI_SECONDARY_CUSTODY_URL) {
      try {
        const r = await this.fetchImpl(`${this.env.OCI_SECONDARY_CUSTODY_URL}/api/realtime/publish`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            topic: "custody.verbatim_prompt",
            source_node: `edge-custody:${surface}`,
            payload: { instructionId, sessionId, surface, promptVerbatim: verbatim, promptSha256 },
          }),
        });
        secondHome = r.ok ? "mirrored" : `http_${r.status}`;
      } catch {
        secondHome = "unreachable";
      }
    }
    await this.scheduleEarliestDeadline();
    return json(201, {
      ok: true,
      instructionId,
      promptSha256,
      checkpointIntervalSec: 300,
      nextCheckpointAtMs: nowMs + PROMPT_CHECKPOINT_MS,
      secondHome,
      es256CustodySig: sig,
    });
  }

  private async submit(body: Record<string, unknown>): Promise<Response> {
    const nowMs = this.now();
    const tree = String(body.exact_tree_sha || "");
    if (!/^[0-9a-f]{40}$/.test(tree) || !/^[0-9a-f]{40}$/.test(String(body.tested_base_oid || "")) || !body.instruction_id) {
      return json(422, { ok: false, error: "SUBMISSION_NEEDS_INSTRUCTION_TREE_AND_BASE" });
    }
    const custody = this.one("SELECT prompt_sha256,prompt_verbatim FROM instruction_custody_ledger WHERE instruction_id = ?", String(body.instruction_id));
    if (!custody) return json(409, { ok: false, error: "INSTRUCTION_CUSTODY_REQUIRED" });
    if (!ROLE_NAMESPACES.includes(String(body.actor_role))) return json(422, { ok: false, error: "ROLE_NAMESPACE_REQUIRED" });
    // A stable semantic candidate identity, not a timestamp or a caller-chosen retry key.
    const candidateId = "cand-" + await sha256Hex(JSON.stringify([
      String(body.repo), String(body.target_branch || "main"), String(body.instruction_id),
      String(custody.prompt_sha256), String(body.tested_base_oid), tree,
    ]));
    const candidateCommit=String(body.candidate_commit_sha??"");
    let manifest=(body.changed_files as Array<{filename:string;previous_filename?:string}>)||[];
    let manifestSha="";
    if(candidateCommit){
      if(String(body.target_branch||"main")!=="main")return json(422,{ok:false,error:"SOVEREIGN_PROMOTION_TARGET_UNSUPPORTED"});
      if(!this.env.GH_DISPATCHER_APP_TOKEN)return json(503,{ok:false,error:"CANDIDATE_IDENTITY_AUTHORITY_UNAVAILABLE"});
      try{
        const read=(path:string)=>this.fetchImpl("https://api.github.com/repos/"+String(body.repo)+path,{headers:{Authorization:"Bearer "+this.env.GH_DISPATCHER_APP_TOKEN,Accept:"application/vnd.github+json","User-Agent":"lightspeed-ring1"}});
        const identity=await readCandidateIdentity(read,candidateCommit,tree,String(body.tested_base_oid));
        const base=await read("/git/ref/heads/main");
        if(!base.ok||(await base.json() as {object?:{sha:string}}).object?.sha!==identity.base)return json(409,{ok:false,error:"CANDIDATE_BASE_MOVED"});
        manifest=identity.files;
        manifestSha=await sha256Hex(JSON.stringify(manifest.map(f=>[f.filename,f.previous_filename??""]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))));
      }catch(e){return json(422,{ok:false,error:String((e as Error).message)});}
    }
    const guardedHits = detectD1GuardedPaths(manifest);
    let guardedHash: string | null = null;
    if (guardedHits.length > 0) {
      guardedHash = await sha256Hex(guardedHits.join("\n"));
      const surface = body.seal_surface === "telegram_3327" ? "telegram_3327" : "web";
      const ok = await verifyFounderWebAuthnD1Seal(
        this.env.FOUNDER_WEBAUTHN_P256_PUB_JWK,
        d1SealCanonical(String(body.repo), tree, guardedHash, surface),
        body.founder_d1_seal as WebAuthnSeal,
      );
      if (!ok) {
        return json(403, {
          ok: false,
          state: "EXPIRED_D1_SEAL" as CandidateState,
          guardedHits,
          guardedManifestHash: guardedHash,
          sealChallenge: d1SealCanonical(String(body.repo), tree, guardedHash, surface),
          error: "D1_CORE_SECURITY_SEAL_REQUIRED",
        });
      }
    }
    let modelJson="",modelSha="",modelDeadline=0;
    if(candidateCommit){
      const prompt=String(custody.prompt_verbatim??"");
      if(!prompt||await sha256Hex(prompt)!==custody.prompt_sha256)return json(409,{ok:false,error:"CUSTODY_PROMPT_INTEGRITY_FAILURE"});
      const requirements=[...compilePromptToScenarios(prompt),...compileAdversarialScenarios(prompt)].map(x=>x.id);
      const maxMs=Math.min(900000,Number(this.env.VERIFY_DEADLINE_MS||"600000"));
      if(!Number.isSafeInteger(maxMs)||maxMs<1)return json(503,{ok:false,error:"EXECUTION_BUDGET_UNAVAILABLE"});
      const problem=validateOneShotModel(body.execution_model,{instruction:String(body.instruction_id),promptSha:String(custody.prompt_sha256),commit:candidateCommit,tree,base:String(body.tested_base_oid),requirements,now:this.now(),maxMs});
      if(problem)return json(422,{ok:false,error:problem,required_scenarios:requirements});
      modelJson=JSON.stringify(body.execution_model);modelSha=await sha256Hex(modelJson);modelDeadline=Number((body.execution_model as Record<string,unknown>).deadline_ms);
    }
    const prior = this.one("SELECT candidate_id, state FROM candidates WHERE instruction_id = ? AND repo = ? AND tested_base_oid = ? AND exact_tree_sha = ?", String(body.instruction_id), String(body.repo), String(body.tested_base_oid), tree);
    if (prior) {
      const saved=this.one("SELECT model_sha FROM candidate_execution_model WHERE candidate_id = ?",prior.candidate_id);
      if(candidateCommit&&saved?.model_sha!==modelSha)return json(409,{ok:false,error:"EXECUTION_MODEL_REPLAY_MISMATCH"});
      return json(409, { ok: false, error: "CANDIDATE_ALREADY_RESERVED", candidateId: prior.candidate_id, state: prior.state });
    }
    const active = Number(this.one("SELECT COUNT(*) AS c FROM candidates WHERE state = 'ADMITTED'")?.c ?? 0);
    const state: CandidateState = active >= Number(this.env.HYSTERESIS_Q_HIGH || "6") ? "SUBMITTED" : "ADMITTED";
    const deadlineMs = Math.min(nowMs + Number((state === "ADMITTED" ? this.env.VERIFY_DEADLINE_MS : this.env.CUSTODY_QUEUE_TTL_MS) || "600000"),modelDeadline||Infinity);
    const canonical = `SUBMISSION_CUSTODY:${candidateId}:${body.instruction_id}:${tree}:${state}`;
    const sig = await signEs256Receipt(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK, canonical);
    if (!sig) return json(503, { ok: false, error: "RECEIPT_KEY_UNPROVISIONED" });
    // The receipt signature awaited above; repeat the reservation check at the write boundary.
    // No await between this lookup and insert. The DO serialises the synchronous SQL operations.
    const competing = this.one("SELECT candidate_id, state FROM candidates WHERE instruction_id = ? AND repo = ? AND tested_base_oid = ? AND exact_tree_sha = ?", String(body.instruction_id), String(body.repo), String(body.tested_base_oid), tree);
    if (competing) return json(409, { ok: false, error: "CANDIDATE_ALREADY_RESERVED", candidateId: competing.candidate_id, state: competing.state });
    // For a consequential candidate, all intent, model and signed custody records
    // commit together. Legacy non-materialisable submissions remain recoverable.
    if(candidateCommit&&!this.ctx.storage.transactionSync)return json(503,{ok:false,error:"ATOMIC_RESERVATION_UNAVAILABLE"});
    const reserve=()=>{
      this.sql.exec(
        `INSERT INTO candidates (candidate_id, instruction_id, repo, tested_base_oid, exact_tree_sha, actor_role, state,
           deadline_ms, d1_guarded_hash, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        candidateId, String(body.instruction_id), String(body.repo), String(body.tested_base_oid), tree,
        String(body.actor_role || "role:unknown"), state, deadlineMs, guardedHash, nowMs,
      );
      if(candidateCommit){
        this.sql.exec("INSERT INTO candidate_identity (candidate_id,commit_sha,tree_sha,base_sha,manifest_sha) VALUES (?,?,?,?,?)",candidateId,candidateCommit,tree,String(body.tested_base_oid),manifestSha);
        this.sql.exec("INSERT INTO candidate_execution_model (candidate_id,model_sha,model_json,deadline_ms) VALUES (?,?,?,?)",candidateId,modelSha,modelJson,modelDeadline);
      }
        if(candidateCommit)this.sql.exec("INSERT INTO candidate_effect (candidate_id,commit_sha,base_sha,model_sha,state,reason,updated_ms) VALUES (?,?,?,?,'READY','',?)",candidateId,candidateCommit,String(body.tested_base_oid),modelSha,this.now());
      this.sql.exec("INSERT INTO receipt_outbox (candidate_id, instruction_id, outcome, es256_sig, payload_json) VALUES (?, ?, ?, ?, ?)",candidateId,String(body.instruction_id),state,sig,JSON.stringify({candidateId,state,exactTreeSha:tree,modelSha,operationalYield:0}));
    };
    if(this.ctx.storage.transactionSync)this.ctx.storage.transactionSync(reserve);else reserve();
    await this.scheduleEarliestDeadline();
    // Existing checks/queue own candidate CI. Do not create another branch or trigger
    // a second workflow from this submission; the alarm consumes existing evidence.
    return json(201, { ok: true, receiptType: "SubmissionCustodyReceipt", candidateId, state, exactTreeSha: tree, candidateRef: "existing_evidence_only", es256Signature: sig, operationalYield:0 });
  }

  private automaticTarget(repo:string):boolean{
    return parseQueueTargets(this.env.QUEUE_TARGETS,this.env.QUEUE_REQUIRED_CHECKS).some(t=>t.repo===repo&&t.branch==="main");
  }

  private async verifyAndPromote(candidateId: string): Promise<Response> {
    const cand=this.one("SELECT * FROM candidates WHERE candidate_id = ?",candidateId);
    if(!cand)return json(404,{ok:false,error:"UNKNOWN_CANDIDATE"});
    const effect=this.one("SELECT * FROM candidate_effect WHERE candidate_id = ?",candidateId);
    if(!effect)return json(409,{ok:false,error:"ATOMIC_EFFECT_RESERVATION_REQUIRED"});
    const commit=String(effect.commit_sha),base=String(effect.base_sha),repo=String(cand.repo);
    if(effect.state==="OBSERVED")return json(200,{ok:true,candidateId,state:"PROMOTED",operationalYield:0,replayed:true});
    if(effect.state==="FROZEN")return json(409,{ok:false,error:"EFFECT_FROZEN",reason:effect.reason});
    const gh=this.queueGh(repo);
    if(!gh?.request||!gh.contains)return json(503,{ok:false,error:"PROMOTER_APP_UNPROVISIONED"});
    const atomic=this.ctx.storage.transactionSync?.bind(this.ctx.storage);
    if(!atomic)return json(503,{ok:false,error:"ATOMIC_RESERVATION_UNAVAILABLE"});
    const finish=async()=>{
      const canonical=JSON.stringify({candidateId,commit,base,exactTreeSha:cand.exact_tree_sha,instructionId:cand.instruction_id,modelSha:effect.model_sha,state:"PROMOTED",verificationState:"AWAITING_INDEPENDENT_PRODUCTION_PROOFS",operationalYield:0});
      const sig=await signEs256Receipt(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK,canonical);
      if(!sig)return json(503,{ok:false,error:"RECEIPT_KEY_UNPROVISIONED"});
      atomic(()=>{
        if(this.one("SELECT state FROM candidate_effect WHERE candidate_id = ?",candidateId)?.state==="OBSERVED")return;
        this.sql.exec("UPDATE candidate_effect SET state='OBSERVED',reason='',updated_ms=? WHERE candidate_id=?",this.now(),candidateId);
        this.sql.exec("UPDATE candidates SET state='PROMOTED' WHERE candidate_id=?",candidateId);
        this.sql.exec("INSERT INTO receipt_outbox (candidate_id,instruction_id,outcome,es256_sig,payload_json) VALUES (?,?,?,?,?)",candidateId,String(cand.instruction_id),"PROMOTED",sig,canonical);
      });
      return json(200,{ok:true,candidateId,state:"PROMOTED",operationalYield:0});
    };
    // A crash or ambiguous write never causes another mutation. First reconcile
    // against the exact immutable candidate; a descendant also proves containment.
    if(effect.state==="ATTEMPTED"){
      const main=await gh.getRef("main");
      if(main===commit||await gh.contains(commit,main))return finish();
      if(Number(cand.deadline_ms)<=this.now()||main!==base){
        atomic(()=>{if(this.one("SELECT state FROM candidate_effect WHERE candidate_id = ?",candidateId)?.state!=="ATTEMPTED")return;this.sql.exec("UPDATE candidate_effect SET state='FROZEN',reason='UNPROVEN_EFFECT',updated_ms=? WHERE candidate_id=?",this.now(),candidateId);this.sql.exec("UPDATE candidates SET state='RECOVERY_FAILED_FROZEN' WHERE candidate_id=?",candidateId);});
      }
      return json(409,{ok:false,error:"PROMOTION_RECONCILIATION_REQUIRED"});
    }
    if(!this.automaticTarget(repo))return json(409,{ok:false,error:"MAIN_QUEUE_AUTHORITY_NOT_ENABLED"});
    if(cand.state!=="ADMITTED"||Number(cand.deadline_ms)<=this.now())return json(409,{ok:false,error:"CANDIDATE_NOT_ACTIVE"});
    const identity=this.one("SELECT * FROM candidate_identity WHERE candidate_id = ?",candidateId);
    const model=this.one("SELECT * FROM candidate_execution_model WHERE candidate_id = ?",candidateId);
    if(!identity||identity.commit_sha!==commit||identity.tree_sha!==cand.exact_tree_sha||identity.base_sha!==base||base!==cand.tested_base_oid||!model||model.model_sha!==effect.model_sha||Number(model.deadline_ms)<=this.now()||await sha256Hex(String(model.model_json))!==model.model_sha)return json(409,{ok:false,error:"EXECUTION_CUSTODY_INVALID"});
    const required=(this.env.QUEUE_REQUIRED_CHECKS??"ci-success").split(",").map(x=>x.trim()).filter(Boolean);
    const [verdict,reason]=await readRequiredChecks(async page=>{
      const r=await gh.request!(`/commits/${commit}/check-runs?filter=all&per_page=100&page=${page}`);
      if(!r.ok)throw Error("CHECK_CENSUS_UNREADABLE");
      return await r.json() as Awaited<ReturnType<Parameters<typeof readRequiredChecks>[0]>>;
    },required);
    if(verdict!=="green")return json(verdict==="red"?422:409,{ok:false,error:"REQUIRED_CHECKS_NOT_GREEN",reason});
    if(await gh.getRef("main")!==base)return json(409,{ok:false,error:"CAS_BASE_MOVED_RETRY_REQUIRED"});
    // Check again after every awaited read; reserve the external attempt exactly once.
    const reserved=atomic(()=>{
      if(Number(model.deadline_ms)<=this.now()||this.one("SELECT state FROM candidates WHERE candidate_id = ?",candidateId)?.state!=="ADMITTED"||this.one("SELECT state FROM candidate_effect WHERE candidate_id = ?",candidateId)?.state!=="READY")return false;
      this.sql.exec("UPDATE candidate_effect SET state='ATTEMPTED',reason='',updated_ms=? WHERE candidate_id=?",this.now(),candidateId);return true;
    });
    if(!reserved)return json(409,{ok:false,error:"EFFECT_ALREADY_RESERVED_OR_EXPIRED"});
    try{
      await gh.advance("main",commit);
      const main=await gh.getRef("main");
      if(main===commit||await gh.contains(commit,main))return finish();
    }catch{/* the durable ATTEMPTED record survives every transport failure */}
    return json(409,{ok:false,error:"PROMOTION_RECONCILIATION_REQUIRED"});
  }

  /**
   * Admit an independently signed service proof to the existing durable outbox.
   * This is evidence intake, not universal certification: service inventory,
   * scenario coverage and acknowledged Chronos fitness remain separate obligations.
   * A caller's certificate never grants authority to close a candidate.
   */
  private async admitIndependentProof(raw: unknown): Promise<Response> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(422,{ok:false,error:"CERTIFICATE_REQUIRED"});
    const cert = raw as OptimusFitnessCertificate;
    if (typeof cert.candidateId !== "string" || !cert.candidateId || typeof cert.certificateId !== "string" ||
        !cert.certificateId || cert.certificateId.length > 256 || typeof cert.verifierAuthorityId !== "string") {
      return json(422,{ok:false,error:"CERTIFICATE_IDENTITY_REQUIRED"});
    }
    const cand = this.one("SELECT * FROM candidates WHERE candidate_id = ?",cert.candidateId);
    const effect = this.one("SELECT * FROM candidate_effect WHERE candidate_id = ?",cert.candidateId);
    if (!cand || !effect) return json(404,{ok:false,error:"UNKNOWN_CANDIDATE"});
    if (cand.state !== "PROMOTED" || effect.state !== "OBSERVED") return json(409,{ok:false,error:"PROMOTION_NOT_OBSERVED"});
    let trust: OptimusTrust;
    try {
      trust = JSON.parse(this.env.OPTIMUS_TRUST_JSON || "{}") as OptimusTrust;
      if (!trust || typeof trust !== "object" || Array.isArray(trust) || !Object.keys(trust).length) throw Error("missing trust");
      // Reject the LightSpeed receipt key even if accidentally provisioned as an Optimus key.
      const own = JSON.parse(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK || "{}");
      if (!own.x || !own.y) throw Error("missing own identity");
      for (const authority of Object.values(trust)) {
        const k = authority.publicJwk;
        if (!k || k.d !== undefined || (k.x === own.x && k.y === own.y)) throw Error("non-independent trust");
      }
    } catch { return json(503,{ok:false,error:"INDEPENDENT_VERIFIER_TRUST_UNAVAILABLE"}); }
    // The independent signer attests deployment identity; promotion time is a
    // conservative lower bound for evidence. This does not attest full service coverage.
    const tx: DeliveryTransaction = {
      candidateId:String(cand.candidate_id), instructionId:String(cand.instruction_id),
      exactTreeSha:String(cand.exact_tree_sha), testedBaseOid:String(cand.tested_base_oid),
      lastKnownGoodSha:String(cand.tested_base_oid), affectedServices:[cert.serviceClass],
      stage:"05_DEPLOYED", deploymentId:cert.deploymentId, deployedAtMs:Number(effect.updated_ms),
      certificates:{}, sustainClocks:[],
    };
    if (!(await verifyOptimusCertificate(cert,tx,trust,this.now()))) return json(422,{ok:false,error:"INDEPENDENT_CERTIFICATE_UNVERIFIED"});
    const certificateDigest = await sha256Hex(JSON.stringify([certificatePayload(cert),cert.es256Signature]));
    const canonical = JSON.stringify({candidateId:tx.candidateId,instructionId:tx.instructionId,commit:effect.commit_sha,
      exactTreeSha:tx.exactTreeSha,modelSha:effect.model_sha,certificateId:cert.certificateId,certificateDigest,
      certificate:cert,verificationState:"INDEPENDENT_SERVICE_PROOF_ACCEPTED",operationalYield:0});
    const sig = await signEs256Receipt(this.env.LIGHTSPEED_RECEIPT_ES256_PRIV_JWK,canonical);
    if (!sig) return json(503,{ok:false,error:"RECEIPT_KEY_UNPROVISIONED"});
    const atomic = this.ctx.storage.transactionSync?.bind(this.ctx.storage);
    if (!atomic) return json(503,{ok:false,error:"ATOMIC_RESERVATION_UNAVAILABLE"});
    return atomic(()=>{
      const current=this.one("SELECT * FROM candidate_effect WHERE candidate_id = ?",tx.candidateId);
      if (!current || current.state!=="OBSERVED" || current.commit_sha!==effect.commit_sha ||
          current.model_sha!==effect.model_sha || current.updated_ms!==effect.updated_ms ||
          this.one("SELECT state FROM candidates WHERE candidate_id = ?",tx.candidateId)?.state!=="PROMOTED")
        return json(409,{ok:false,error:"PROMOTION_CHANGED"});
      const prior=this.one("SELECT payload_json FROM receipt_outbox WHERE candidate_id = ? AND outcome = 'INDEPENDENT_SERVICE_PROOF_ACCEPTED' AND json_extract(payload_json, '$.certificateId') = ?",tx.candidateId,cert.certificateId);
      if(prior) {
        if(JSON.parse(String(prior.payload_json)).certificateDigest!==certificateDigest)
          return json(409,{ok:false,error:"CERTIFICATE_ID_REUSED"});
        return json(200,{ok:true,state:"INDEPENDENT_SERVICE_PROOF_ACCEPTED",certificateDigest,operationalYield:0,replayed:true});
      }
      this.sql.exec("INSERT INTO receipt_outbox (candidate_id,instruction_id,outcome,es256_sig,payload_json) VALUES (?,?,?,?,?)",
        tx.candidateId,tx.instructionId,"INDEPENDENT_SERVICE_PROOF_ACCEPTED",sig,canonical);
      return json(201,{ok:true,state:"INDEPENDENT_SERVICE_PROOF_ACCEPTED",certificateDigest,operationalYield:0});
    });
  }

  private reap(body: Record<string, unknown>): Response {
    const issues = (body.issues as Array<{ number: number; claimed_by: string; last_active_sec_ago: number; merged_unproven: boolean }>) ?? [];
    const reaped = issues
      .filter((i) => VENDOR_COLONISER_REGEX.test(i.claimed_by) || i.last_active_sec_ago > 300)
      .map((i) => ({
        issue: i.number,
        previousOwner: i.claimed_by,
        newRoute: i.merged_unproven ? "role:verifier -> bin/verify_three_proofs.py" : "role:coder -> Lightspeed Worktree Pool (TTL=300s)",
      }));
    return json(200, { ok: true, reapedCount: reaped.length, reaped });
  }

  private receiptStream(request: Request, url: URL): Response {
    const since = Number(url.searchParams.get("since_seq") || 0);
    const rows = this.sql.exec("SELECT * FROM receipt_outbox WHERE seq > ? ORDER BY seq", since).toArray();
    const Pair = (globalThis as unknown as { WebSocketPair?: new () => Record<number, any> }).WebSocketPair;
    if (!Pair || request.headers.get("Upgrade") !== "websocket") return json(200, { ok: true, receipts: rows });
    const pair = new Pair();
    const server = pair[1];
    server.accept();
    for (const r of rows) server.send(JSON.stringify(r));
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  async alarm(): Promise<void> {
    for (const r of this.sql.exec("SELECT target FROM queue_state").toArray()) {
      await this.queueTick(String(r.target)).catch(() => null); // a failed tick is recorded in last_error
    }
    const pending=this.sql.exec("SELECT e.candidate_id FROM candidate_effect e JOIN candidates c ON c.candidate_id=e.candidate_id WHERE e.state='ATTEMPTED' OR (e.state='READY' AND c.state='ADMITTED') ORDER BY c.created_at_ms LIMIT 4").toArray();
    for(const row of pending)await this.verifyAndPromote(String(row.candidate_id)).catch(()=>null);
    const nowMs = this.now();
    const due = this.sql.exec("SELECT instruction_id, checkpoint_count FROM custody_checkpoints WHERE deadline_ms <= ?", nowMs).toArray();
    for (const cp of due) {
      const next = Number(cp.checkpoint_count) + 1;
      this.sql.exec(
        "UPDATE instruction_custody_ledger SET next_checkpoint_ms = ?, status = ? WHERE instruction_id = ?",
        nowMs + PROMPT_CHECKPOINT_MS, `CHECKPOINT_${next}_VERIFIED`, cp.instruction_id,
      );
      this.sql.exec(
        "UPDATE custody_checkpoints SET deadline_ms = ?, checkpoint_count = ? WHERE instruction_id = ?",
        nowMs + PROMPT_CHECKPOINT_MS, next, cp.instruction_id,
      );
    }
    const expired = this.sql
      .exec("SELECT candidate_id, instruction_id, state FROM candidates WHERE deadline_ms <= ? AND state IN ('SUBMITTED', 'ADMITTED')", nowMs)
      .toArray();
    for (const e of expired) {
      // An ambiguous external effect is never converted to a harmless expiry.
      if(this.one("SELECT state FROM candidate_effect WHERE candidate_id=?",e.candidate_id)?.state==="ATTEMPTED")continue;
      this.sql.exec("UPDATE candidates SET state = 'REJECTED_GATE' WHERE candidate_id = ?", e.candidate_id);
      if (telegramReady(this.env)) {
        await this.fetchImpl(telegramMethodUrl(String(this.env.TELEGRAM_BOT_TOKEN), "sendMessage"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: this.env.TELEGRAM_FOUNDER_CHAT_ID,
            reply_to_message_id: 3327,
            text: `LIGHTSPEED DEADLINE REAPED: ${e.candidate_id} (${e.instruction_id}) timed out in ${e.state}`,
          }),
        }).catch(() => null);
      }
    }
    await this.scheduleEarliestDeadline();
  }
}
