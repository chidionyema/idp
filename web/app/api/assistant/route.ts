import { NextRequest, NextResponse } from "next/server";
import { RateLimiter, clientKey } from "@/lib/contact";
import { collectPublicHeartbeat } from "@/lib/public-heartbeat.mjs";
import { answerPublicQuestion, validateAssistantRequest } from "@/lib/public-assistant.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4096;
const limiter = new RateLimiter(20, 10 * 60 * 1000);
let lastPrune = 0;

export async function POST(req: NextRequest) {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return NextResponse.json({ ok: false, error: "expected_application_json" }, { status: 415 });
  }

  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) {
    return NextResponse.json({ ok: false, error: "payload_too_large" }, { status: 413 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
  }

  const now = Date.now();
  if (now - lastPrune > 60_000) {
    limiter.prune();
    lastPrune = now;
  }

  const gate = limiter.check(clientKey(req.headers));
  if (!gate.allowed) {
    return NextResponse.json(
      { ok: false, error: "rate_limited" },
      { status: 429, headers: { "Retry-After": String(gate.retryAfterSeconds) } },
    );
  }

  const check = validateAssistantRequest(parsed);
  if (!check.ok || !check.message) {
    return NextResponse.json({ ok: false, error: check.error }, { status: 400 });
  }

  const needsLive = /(live|heartbeat|tempo|status|uptime|health|activity|telemetry|estate|plane|latency|pulse|flow|now)/i.test(
    check.message,
  );
  const heartbeat = needsLive
    ? await collectPublicHeartbeat({ env: process.env, requestUrl: req.url })
    : null;

  const answer = answerPublicQuestion({ message: check.message, heartbeat });
  return NextResponse.json(
    { ok: true, ...answer },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      },
    },
  );
}
