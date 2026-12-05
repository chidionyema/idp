// The compiled-task door for web agents (idp#8430 contract, wired): a web agent that can only read a page
// and paste text (Z.ai, DeepSeek, Gemini Web, ChatGPT) gets a MERIDIAN-TASK-V1 packet and returns a
// MERIDIAN-PATCH-V1 proposal; neither needs MCP, a laptop or a browser extension.
//
//   POST /v1/web-task            body: the hydrateTask() fields   -> { ok, packet }
//   POST /v1/web-task/validate   body: { packet, proposal }       -> { ok, result } (always PROPOSED_UNTRUSTED)
//   GET  /v1/web-task/openapi.json  the same two calls as an OpenAPI 3.1 document, for agents that take Actions
//                                   (Custom GPT Actions, Vertex, Dify, Coze); public, it holds no secret.
//
// Read-only and pure: no GitHub write, no lease, no deploy. A proposal that validates is still only a proposal;
// the submit door and the merge plane are what can promote it. It is behind LIFEBOAT_KEY, the key every
// non-capture route of this worker already uses and the deploy already wires (tests/test_lifeboat_secrets_are_wired.py),
// so no new secret exists to mint or sync. The caller is the estate (it holds the fetched, digest-pinned source and
// hands the packet to the web agent); the web agent itself never holds the key. Absent key => 503, never open.
import { hydrateTask, validateProposal, PacketError } from "./task-packet.js";
import { keyMatches } from "./homes.js";

export const WEB_TASK_PATH = "/v1/web-task";
export const WEB_TASK_VALIDATE_PATH = "/v1/web-task/validate";
export const WEB_TASK_OPENAPI_PATH = "/v1/web-task/openapi.json";
const MAX_BODY_BYTES = 65536;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const bearer = (request) => { const h = request.headers.get("authorization") || ""; return h.startsWith("Bearer ") ? h.slice(7) : ""; };

/** The two calls as OpenAPI 3.1, so an Action-taking agent needs no MCP: it reads this once and calls the door. */
export function openApiDocument(origin) {
  const err = { description: "Refused with the packet's own code, e.g. SOURCE_SHA_UNKNOWN", content: { "application/json": { schema: { type: "object", properties: { ok: { const: false }, error: { type: "string" } } } } } };
  const post = (operationId, summary, schema, ok) => ({ post: { operationId, summary, security: [{ bearerAuth: [] }], requestBody: { required: true, content: { "application/json": { schema } } }, responses: { 200: { description: ok }, 401: { description: "UNAUTHORIZED" }, 413: { description: "BODY_TOO_LARGE" }, 422: err, 503: { description: "LIFEBOAT_KEY_ABSENT: the door is not armed" } } } });
  return {
    openapi: "3.1.0",
    info: { title: "Meridian web-agent task door", version: "1.0.0", description: "Read-only. A proposal that validates is PROPOSED_UNTRUSTED; only the submit door and the merge plane can promote it." },
    servers: [{ url: origin }],
    paths: {
      [WEB_TASK_PATH]: post("compileTask", "Compile a bounded MERIDIAN-TASK-V1 packet from already-fetched, digest-pinned source files", { type: "object", required: ["taskId", "instructionId", "issue", "sourceSha", "files", "acceptance", "owner"] }, "{ ok: true, packet }"),
      [WEB_TASK_VALIDATE_PATH]: post("validateProposal", "Check a MERIDIAN-PATCH-V1 proposal against its packet", { type: "object", required: ["packet", "proposal"] }, "{ ok: true, result: { status: PROPOSED_UNTRUSTED } }"),
    },
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
  };
}

export async function handleWebTask(request, env = {}) {
  if (request.method === "GET" && new URL(request.url).pathname === WEB_TASK_OPENAPI_PATH) {
    return new Response(JSON.stringify(openApiDocument(new URL(request.url).origin)), { status: 200, headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" } });
  }
  if (request.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
  const secret = env.LIFEBOAT_KEY || "";
  if (!secret) return json({ ok: false, error: "LIFEBOAT_KEY_ABSENT" }, 503);
  if (!keyMatches(bearer(request), secret)) return json({ ok: false, error: "UNAUTHORIZED" }, 401);

  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json({ ok: false, error: "BODY_TOO_LARGE" }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, error: "BAD_JSON" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, error: "BAD_JSON" }, 400);

  const validate = new URL(request.url).pathname === WEB_TASK_VALIDATE_PATH;
  try {
    if (validate) return json({ ok: true, result: await validateProposal(body.packet, body.proposal) });
    return json({ ok: true, packet: await hydrateTask(body) });
  } catch (err) {
    if (err instanceof PacketError) return json({ ok: false, error: err.code }, 422);
    return json({ ok: false, error: "WEB_TASK_INTERNAL" }, 500);
  }
}
