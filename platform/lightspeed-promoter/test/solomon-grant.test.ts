// idp#8925, #8302: LightSpeed's mutating /v1 doors take a Solomon gateway grant, decided by the same
// default-deny policy as /v1/mcp. No answer from live-state is no authority.
import assert from "node:assert/strict";
import test from "node:test";

import { handleSovereign, type SovereignEnv } from "../src/sovereign.ts";

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
type Answer = { status?: number; body?: unknown; throws?: boolean };

function env(answer: Answer, asked: string[] = []): SovereignEnv {
  return {
    ALLOWED_TARGETS: "chidionyema/idp:main",
    LIGHTSPEED_SUBMIT_INGRESS_TOKEN: "static-token",
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_FOUNDER_CHAT_ID: "c",
    LIVE_STATE_HTTP: {
      fetch: async (r: Request) => {
        asked.push(`${r.url} ${r.headers.get("authorization")}`);
        if (answer.throws) throw new Error("live-state down");
        return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
      },
    },
    LIGHTSPEED_BRANCH_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async () => ok() }) },
  } as unknown as SovereignEnv;
}

const post = (e: SovereignEnv, path: string, bearer: string, body: unknown) =>
  handleSovereign(
    new Request(`https://lightspeed.meridianlabs.cloud${path}`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
    e,
  ) as Promise<Response>;

const submit = { repo: "chidionyema/idp", target_branch: "main", actor_role: "coder" };
const allow = { active: true, principal: "grant:otto-browser", solomon: { allow: true, rule: "default" } };

test("a grant Solomon allows lands a submission, and the decision is asked for this tool and repo", async () => {
  const asked: string[] = [];
  const r = await post(env({ body: allow }, asked), "/v1/submissions", "mtg1_abc", submit);
  assert.equal(r.status, 200);
  assert.match(asked[0], /tool=lightspeed\.submit&target=chidionyema%2Fidp/);
  assert.match(asked[0], /Bearer mtg1_abc$/);
});

test("a grant Solomon denies is refused with the reason: a vendor-named principal, a foreign repo, a missing tool", async () => {
  const denied = { active: true, principal: "grant:vendor-x", solomon: { allow: false, reason: "solomon default: principal is vendor-named" } };
  const r = await post(env({ body: denied }), "/v1/submissions", "mtg1_abc", submit);
  assert.equal(r.status, 403);
  assert.match(((await r.json()) as { error: string }).error, /^SOLOMON_DENIED: .*vendor-named/);
  const c = await post(env({ body: denied }), "/v1/custody/prompt", "mtg1_abc", { repo: "evil/idp" });
  assert.equal(c.status, 403);
});

test("an inactive, unreachable or silent authority is no authority", async () => {
  assert.equal((await post(env({ status: 401, body: { active: false } }), "/v1/submissions", "mtg1_abc", submit)).status, 401);
  assert.equal((await post(env({ throws: true }), "/v1/submissions", "mtg1_abc", submit)).status, 401);
  assert.equal((await post(env({ body: { active: true, principal: "grant:x" } }), "/v1/submissions", "mtg1_abc", submit)).status, 403, "no solomon decision denies");
  const noBinding = { ...env({}), LIVE_STATE_HTTP: undefined } as SovereignEnv;
  assert.equal((await post(noBinding, "/v1/submissions", "mtg1_abc", submit)).status, 401);
});

test("the estate's static ingress token still works and never asks live-state", async () => {
  const asked: string[] = [];
  const r = await post(env({ body: allow }, asked), "/v1/submissions", "static-token", submit);
  assert.equal(r.status, 200);
  assert.equal(asked.length, 0);
  assert.equal((await post(env({ body: allow }), "/v1/submissions", "wrong-token", submit)).status, 401);
});
