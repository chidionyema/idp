import { NextRequest, NextResponse } from "next/server";
import { collectPublicHeartbeat } from "@/lib/public-heartbeat.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const payload = await collectPublicHeartbeat({
    env: process.env,
    requestUrl: req.url,
  });
  return NextResponse.json(payload, {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=15, stale-while-revalidate=60",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}
