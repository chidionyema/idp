// GitHub Actions OIDC verification at the edge (idp#7481 E1-E3).
//
// A fleet identity that needs no shared secret: a GitHub Actions job asks GitHub for a JWT whose
// audience is this worker, and the worker checks GitHub's RS256 signature against GitHub's
// published keys. The identity is the workflow file on main that the job ran
// (`job_workflow_ref`), so two workflows are two identities, and a branch copy of a workflow is
// neither of them. Nothing here trusts a header the caller wrote.

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
export const OIDC_AUDIENCE = "https://live.meridianlabs.cloud";
const JWKS_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_S = 60;

const b64uToBytes = (s) => {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const b64uJson = (s) => JSON.parse(new TextDecoder().decode(b64uToBytes(s)));

/** A JWKS cache shared by every request in one isolate; a key id it has not seen forces one refetch. */
export function jwksCache({ fetchImpl = (u, i) => fetch(u, i), now = Date.now, url = GITHUB_OIDC_JWKS } = {}) {
  let keys = null;
  let fetchedAt = 0;
  async function refresh() {
    const res = await fetchImpl(url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`jwks fetch: HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body?.keys)) throw new Error("jwks: no keys");
    keys = body.keys;
    fetchedAt = now();
  }
  return {
    async key(kid) {
      if (!keys || now() - fetchedAt > JWKS_TTL_MS) await refresh();
      let jwk = keys.find((k) => k.kid === kid);
      if (!jwk) {
        await refresh();
        jwk = keys.find((k) => k.kid === kid);
      }
      if (!jwk) throw new Error(`jwks: unknown kid ${kid}`);
      return jwk;
    },
  };
}

/**
 * Verify a GitHub Actions OIDC token. Returns { ok: true, identity, claims } or { ok: false, error }.
 * identity is `gha:<repo>/<workflow path>`, derived only from signed claims.
 */
export async function verifyGithubOidc(token, { jwks, repository, audience = OIDC_AUDIENCE, now = Date.now } = {}) {
  if (typeof token !== "string" || token.split(".").length !== 3) return { ok: false, error: "OIDC_MALFORMED" };
  const [h, p, s] = token.split(".");
  let header;
  let claims;
  try {
    header = b64uJson(h);
    claims = b64uJson(p);
  } catch {
    return { ok: false, error: "OIDC_MALFORMED" };
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return { ok: false, error: "OIDC_ALG" };
  let jwk;
  try {
    jwk = await jwks.key(header.kid);
  } catch (e) {
    return { ok: false, error: `OIDC_JWKS: ${e.message}` };
  }
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, error: "OIDC_SIGNATURE" };
  const t = Math.floor(now() / 1000);
  if (claims.iss !== GITHUB_OIDC_ISSUER) return { ok: false, error: "OIDC_ISSUER" };
  // Exact equality on each audience entry: never a substring test of a URL (CodeQL js/incomplete-url-substring-sanitization).
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.some((a) => typeof a === "string" && a === audience)) return { ok: false, error: "OIDC_AUDIENCE" };
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < t) return { ok: false, error: "OIDC_EXPIRED" };
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > t) return { ok: false, error: "OIDC_NOT_YET_VALID" };
  if (claims.repository !== repository) return { ok: false, error: "OIDC_REPOSITORY" };
  const ref = String(claims.job_workflow_ref ?? "");
  const m = ref.match(/^([^/]+\/[^/]+)\/(\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml)@refs\/heads\/main$/);
  if (!m || m[1] !== repository) return { ok: false, error: "OIDC_WORKFLOW_NOT_ON_MAIN" };
  return {
    ok: true,
    identity: `gha:${m[1]}/${m[2]}`,
    claims: { run_id: String(claims.run_id ?? ""), sha: String(claims.sha ?? ""), workflow: m[2], actor: String(claims.actor ?? ""), event_name: String(claims.event_name ?? ""), run_attempt: String(claims.run_attempt ?? "") },
  };
}
