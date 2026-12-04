// The edge's one way to wake a fleet workflow: a repository_dispatch made with the estate's GitHub
// App installation token (idp#7481 E1). The App JWT is signed by the same RS256 code the LightSpeed
// promoter uses (one signer in the estate); this file only adds the installation token cache and
// the dispatch call.

import { signGithubAppJwt } from "../../lightspeed-promoter/src/github.ts";

const API = "https://api.github.com";
const headers = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "estate-live-state-fleet-exchange",
});

/**
 * Returns dispatch(eventType, clientPayload) -> {ok} | {ok:false, error}, or null when the App
 * is not provisioned (the exchange then records DELIVERY_FAILED with that reason, never a silent drop).
 */
export function githubDispatcher({ repo, appId, privateKeyPem, fetchImpl = (u, i) => fetch(u, i), now = Date.now }) {
  if (!repo || !appId || !privateKeyPem) return null;
  let cached = null;
  let installationId = null;
  async function token() {
    const t = now();
    if (cached && cached.expiresAt - t > 5 * 60 * 1000) return cached.token;
    const jwt = await signGithubAppJwt(String(appId), privateKeyPem, Math.floor(t / 1000));
    if (installationId === null) {
      const r = await fetchImpl(`${API}/repos/${repo}/installation`, { headers: headers(jwt) });
      if (!r.ok) throw new Error(`installation lookup HTTP ${r.status}`);
      installationId = (await r.json()).id;
      if (typeof installationId !== "number") throw new Error("installation id missing");
    }
    const r = await fetchImpl(`${API}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { ...headers(jwt), "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: { contents: "write" } }),
    });
    if (!r.ok) throw new Error(`token mint HTTP ${r.status}`);
    const d = await r.json();
    if (!d.token) throw new Error("token missing");
    const exp = Date.parse(d.expires_at ?? "");
    cached = { token: d.token, expiresAt: Number.isFinite(exp) ? exp : t + 50 * 60 * 1000 };
    return cached.token;
  }
  return async function dispatch(eventType, clientPayload) {
    const r = await fetchImpl(`${API}/repos/${repo}/dispatches`, {
      method: "POST",
      headers: { ...headers(await token()), "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: eventType, client_payload: clientPayload }),
    });
    return r.status === 204 ? { ok: true } : { ok: false, error: `dispatch HTTP ${r.status}` };
  };
}
