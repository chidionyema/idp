import { sha256Hex, signReceiptEs256 } from "./webauthn.ts";

export interface SandboxRunner {
  execIsolated(cmd: string[], ttlSec: number): Promise<{ exitCode: number; stdout: string; artifactBytes?: Uint8Array }>;
}

export interface ComputerEnv {
  DB: {
    prepare(q: string): {
      bind(...v: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>;
        run(): Promise<{ meta: { changes: number } }>;
      };
    };
  };
  SANDBOX_RUNNER: SandboxRunner;
  RECEIPT_SIGNING_PRIVATE_JWK: string;
  MAX_LEASE_TTL_SEC?: string;
}

const DARWIN_ZONE_A_FORBIDDEN_RE = /(~\/\.estate|\/var\/lib\/estate|launchctl|LaunchAgents|LaunchDaemons|--remote-debugging-port|trycloudflare\.com)/i;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

export function createComputerPlaneWorker(nowFn: () => number = () => Date.now()) {
  return {
    async fetch(request: Request, env: ComputerEnv): Promise<Response> {
      const url = new URL(request.url);
      const nowMs = nowFn();

      if (request.method === "GET" && url.pathname === "/healthz") {
        const row = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM computer_sandbox_leases`).bind().first<{ cnt: number }>();
        return jsonRes({ status: row !== null && Boolean(env.SANDBOX_RUNNER) ? "ok" : "degraded", service: "meridian-computer-plane" }, row !== null ? 200 : 503);
      }

      if (request.method === "POST" && url.pathname === "/v1/exec") {
        const b = await request.json() as { instructionId: string; argv: string[]; ttlSec?: number };
        const joined = b.argv.join(" ");
        if (DARWIN_ZONE_A_FORBIDDEN_RE.test(joined)) {
          return jsonRes({ error: "FC_ZONE_A_DARWIN_REGRESSION", message: "Local macOS / Zone A / browser-profile flags forbidden by DARWIN_THIN_CLIENT" }, 403);
        }
        const maxTtl = Number(env.MAX_LEASE_TTL_SEC ?? "300");
        const ttlSec = Math.min(Math.max(5, b.ttlSec ?? 120), maxTtl);
        if ((b.ttlSec ?? 120) > maxTtl) {
          return jsonRes({ error: "FC_COMPUTER_LEASE_TTL_EXCEEDED" }, 422);
        }
        const leaseId = `cmp_${crypto.randomUUID()}`;
        const run = await env.SANDBOX_RUNNER.execIsolated(b.argv, ttlSec);
        const stdoutSha = await sha256Hex(run.stdout);
        const artifactSha = run.artifactBytes ? await sha256Hex(run.artifactBytes) : stdoutSha;
        const sig = await signReceiptEs256(env.RECEIPT_SIGNING_PRIVATE_JWK, `${leaseId}:${b.instructionId}:${run.exitCode}:${stdoutSha}:${artifactSha}`);

        await env.DB.prepare(
          `INSERT INTO computer_sandbox_leases (lease_id, instruction_id, command_json, ttl_sec, stdout_sha256, artifact_sha256, es256_receipt_sig, status, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(leaseId, b.instructionId, JSON.stringify(b.argv), ttlSec, stdoutSha, artifactSha, sig.signatureB64Url, run.exitCode === 0 ? "VERIFIED" : "FAILED", nowMs).run();

        return jsonRes({
          status: run.exitCode === 0 ? "COMPLETED" : "FAILED",
          leaseId,
          exitCode: run.exitCode,
          stdoutSha256: stdoutSha,
          artifactSha256: artifactSha,
          es256SignatureB64Url: sig.signatureB64Url,
        }, run.exitCode === 0 ? 200 : 502);
      }

      return jsonRes({ error: "NOT_FOUND" }, 404);
    },
  };
}

export default createComputerPlaneWorker();
