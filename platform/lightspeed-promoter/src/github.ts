// GitHub Git Data API client for the promoter. Injected fetch so tests never touch the network.
// The only write it can make is advancing one ref with force:false: GitHub answers 422 when the
// new commit is not a fast-forward of the ref, which is the compare-and-swap.
//
// Supports both direct token auth (tests/overrides) and durable GitHub App RS256 installation
// token minting (production Cloudflare Edge — never expires, zero laptop dependency).

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface PullObservation {
  head: string;
  baseRef: string;
  state: "open" | "closed";
  merged: boolean;
  mergeSha: string | null;
}

export interface Gh {
  getPull?(pr: number): Promise<PullObservation>;
  getRef(branch: string): Promise<string>;
  getCommit(sha: string): Promise<{ tree: string; parents: string[] }>;
  advance(branch: string, sha: string): Promise<{ ok: true } | { ok: false; status: number; body: string }>;
  /** True when `base` is `head` or one of its ancestors (compare API: identical or ahead). */
  contains?(base: string, head: string): Promise<boolean>;
  /** Merge pull request `pr` only if its head is still `head` (GitHub's own sha guard). */
  mergePull?(pr: number, head: string): Promise<{ ok: true; sha: string } | { ok: false; status: number; body: string }>;
  /** Any repository API call with the same authentication (the queue backend's door). `path` is
   * relative to /repos/<repo>, e.g. "/git/matching-refs/heads/lane/". */
  request?(path: string, init?: RequestInit): Promise<Response>;
}

const b64u = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const b64uJson = (obj: unknown): string => b64u(new TextEncoder().encode(JSON.stringify(obj)));

function derLength(len: number): Uint8Array {
  if (len < 0x80) return new Uint8Array([len]);
  if (len < 0x100) return new Uint8Array([0x81, len]);
  return new Uint8Array([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
  const len = derLength(content.length);
  const out = new Uint8Array(1 + len.length + content.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
}

/**
 * Wrap a PKCS#1 RSAPrivateKey DER buffer (`-----BEGIN RSA PRIVATE KEY-----`, GitHub App default)
 * into a PKCS#8 PrivateKeyInfo DER buffer accepted by WebCrypto `importKey("pkcs8", ...)`.
 */
export function wrapPkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  // version INTEGER 0
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  // AlgorithmIdentifier: SEQUENCE { OID 1.2.840.113549.1.1.1 (rsaEncryption), NULL }
  const algId = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const privOctet = derWrap(0x04, pkcs1);
  const body = new Uint8Array(version.length + algId.length + privOctet.length);
  body.set(version, 0);
  body.set(algId, version.length);
  body.set(privOctet, version.length + algId.length);
  return derWrap(0x30, body);
}

function pemToPkcs8(pem: string): Uint8Array {
  const trimmed = pem.trim();
  const isPkcs1 = trimmed.includes("BEGIN RSA PRIVATE KEY");
  const isPkcs8 = trimmed.includes("BEGIN PRIVATE KEY");
  if (!isPkcs1 && !isPkcs8) {
    throw new Error("GITHUB_APP_PRIVATE_KEY must be PEM PKCS#1 or PKCS#8");
  }
  const b64 = trimmed.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return isPkcs1 ? wrapPkcs1ToPkcs8(der) : der;
}

/** Mint a short-lived RS256 GitHub App JWT (valid 9 minutes) using WebCrypto. */
export async function signGithubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const cleanId = String(appId ?? "").trim();
  if (!cleanId) throw new Error("GITHUB_APP_ID is empty");
  const pkcs8 = pemToPkcs8(privateKeyPem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signingInput = `${b64uJson({ alg: "RS256", typ: "JWT" })}.${b64uJson({
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss: cleanId,
  })}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)),
  );
  return `${signingInput}.${b64u(sig)}`;
}

function clientWithTokenProvider(opts: {
  repo: string;
  getToken: () => Promise<string>;
  fetchImpl?: FetchLike;
}): Gh {
  const f: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const base = `https://api.github.com/repos/${opts.repo}`;
  const authHeaders = async () => ({
    Authorization: `Bearer ${await opts.getToken()}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "lightspeed-promoter",
  });
  return {
    async request(path, init = {}) {
      return f(`${base}${path}`, {
        ...init,
        headers: { ...(await authHeaders()), ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers ?? {}) },
      });
    },
    async getRef(branch) {
      const r = await f(`${base}/git/ref/heads/${branch}`, { headers: await authHeaders() });
      if (!r.ok) throw new Error(`getRef ${branch}: HTTP ${r.status}`);
      const j = (await r.json()) as { object?: { sha?: string } };
      const sha = j.object?.sha;
      if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`getRef ${branch}: no sha`);
      return sha;
    },
    async getCommit(sha) {
      const r = await f(`${base}/git/commits/${sha}`, { headers: await authHeaders() });
      if (!r.ok) throw new Error(`getCommit ${sha}: HTTP ${r.status}`);
      const j = (await r.json()) as { tree?: { sha?: string }; parents?: { sha: string }[] };
      if (!j.tree?.sha) throw new Error(`getCommit ${sha}: no tree`);
      return { tree: j.tree.sha, parents: (j.parents ?? []).map((p) => p.sha) };
    },
    async getPull(pr) {
      const r = await f(`${base}/pulls/${pr}`, { headers: await authHeaders() });
      if (!r.ok) throw new Error(`getPull ${pr}: HTTP ${r.status}`);
      const j = (await r.json()) as {
        number?: number; state?: string; merged?: boolean; merge_commit_sha?: string | null;
        head?: { sha?: string }; base?: { ref?: string; repo?: { full_name?: string } };
      };
      if (j.number !== pr || (j.state !== "open" && j.state !== "closed") ||
          typeof j.merged !== "boolean" || !j.head?.sha || !/^[0-9a-f]{40}$/.test(j.head.sha) ||
          !j.base?.ref || j.base.repo?.full_name?.toLowerCase() !== opts.repo.toLowerCase()) {
        throw new Error("BLIND: incomplete or mismatched PR identity");
      }
      const mergeSha = j.merge_commit_sha ?? null;
      if (mergeSha !== null && !/^[0-9a-f]{40}$/.test(mergeSha)) throw new Error("BLIND: invalid PR merge SHA");
      return { head: j.head.sha, baseRef: j.base.ref, state: j.state, merged: j.merged, mergeSha };
    },
    async contains(baseSha, headSha) {
      const r = await f(`${base}/compare/${baseSha}...${headSha}`, { headers: await authHeaders() });
      if (!r.ok) throw new Error(`compare ${baseSha.slice(0, 12)}...${headSha.slice(0, 12)}: HTTP ${r.status}`);
      const j = (await r.json()) as { status?: string; behind_by?: number };
      return (j.status === "ahead" || j.status === "identical") && j.behind_by === 0;
    },
    async mergePull(pr, head) {
      const r = await f(`${base}/pulls/${pr}/merge`, {
        method: "PUT",
        headers: { ...(await authHeaders()), "Content-Type": "application/json" },
        body: JSON.stringify({ sha: head, merge_method: "squash" }),
      });
      const text = await r.text();
      if (!r.ok) return { ok: false, status: r.status, body: text.slice(0, 300) };
      // A 2xx transport response does not prove the write occurred. An invalid receipt is
      // ambiguous, not a safe rejection: the caller must reconcile before retrying.
      const receipt = JSON.parse(text || "{}") as { sha?: string; merged?: boolean };
      if (receipt.merged !== true || typeof receipt.sha !== "string" || !/^[0-9a-f]{40}$/.test(receipt.sha)) {
        throw new Error("BLIND: GitHub merge response lacks affirmative merge receipt");
      }
      return { ok: true, sha: receipt.sha };
    },
    async advance(branch, sha) {
      const r = await f(`${base}/git/refs/heads/${branch}`, {
        method: "PATCH",
        headers: { ...(await authHeaders()), "Content-Type": "application/json" },
        body: JSON.stringify({ sha, force: false }),
      });
      if (r.ok) return { ok: true };
      return { ok: false, status: r.status, body: (await r.text()).slice(0, 300) };
    },
  };
}

export function githubClient(opts: { repo: string; token: string; fetchImpl?: FetchLike }): Gh {
  return clientWithTokenProvider({
    repo: opts.repo,
    getToken: async () => opts.token,
    fetchImpl: opts.fetchImpl,
  });
}

/**
 * Durable GitHub App client for Cloudflare Edge: mints and caches scoped installation tokens
 * on demand using RS256 JWTs, refreshing automatically 5 minutes before expiry.
 */
export function githubAppClient(opts: {
  repo: string;
  appId: string;
  privateKeyPem: string;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  /** Installation-token scope. The promoter needs contents:write only; the queue also grades
   * check runs and closes hand-raised pull requests (I3). */
  permissions?: Record<string, string>;
}): Gh {
  const f: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i));
  const clock = opts.nowMs ?? Date.now;
  let cached: { token: string; expiresAtMs: number } | null = null;
  let installationId: number | null = null;

  const getToken = async (): Promise<string> => {
    const now = clock();
    if (cached && cached.expiresAtMs - now > 5 * 60 * 1000) return cached.token;
    const jwt = await signGithubAppJwt(opts.appId, opts.privateKeyPem, Math.floor(now / 1000));
    const appHeaders = {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "lightspeed-promoter",
    };
    if (installationId === null) {
      const instRes = await f(`https://api.github.com/repos/${opts.repo}/installation`, {
        headers: appHeaders,
      });
      if (!instRes.ok) throw new Error(`githubApp installation lookup: HTTP ${instRes.status}`);
      const inst = (await instRes.json()) as { id?: number };
      if (typeof inst.id !== "number") throw new Error("githubApp installation id missing");
      installationId = inst.id;
    }
    const repoName = opts.repo.includes("/") ? opts.repo.split("/")[1] : opts.repo;
    const mint = (permissions?: Record<string, string>) =>
      f(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
        method: "POST",
        headers: { ...appHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(permissions ? { repositories: [repoName], permissions } : { repositories: [repoName] }),
      });
    let tokRes = await mint(opts.permissions ?? { contents: "write" });
    // 422: the App was not granted one of the asked scopes. A queue token then takes the App's own
    // installation scope (never more than the App holds) instead of failing every tick.
    if (tokRes.status === 422 && opts.permissions) tokRes = await mint();
    if (!tokRes.ok) throw new Error(`githubApp token mint: HTTP ${tokRes.status}`);
    const data = (await tokRes.json()) as { token?: string; expires_at?: string };
    if (!data.token) throw new Error("githubApp access token missing");
    const expMs = data.expires_at ? Date.parse(data.expires_at) : now + 50 * 60 * 1000;
    cached = { token: data.token, expiresAtMs: Number.isFinite(expMs) ? expMs : now + 50 * 60 * 1000 };
    return cached.token;
  };

  return clientWithTokenProvider({ repo: opts.repo, getToken, fetchImpl: f });
}
