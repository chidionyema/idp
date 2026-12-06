// The founder's seal: one Face ID tap approves one exact change (idp#9141).
//
// A seal is a WebAuthn assertion, made by the founder's enrolled passkey, over the challenge
//   SHA-256(canonicalApprovalPayload(manifest))
// where the manifest is the estate's idp-founder-approval-v1 shape (bin/idp-passkey-verify.mjs,
// platform/founder-passkey/batch-grant-do.mjs): base, content digest, the change in words, and the
// exact {pr, head} targets. Only that assertion mints a batch grant. Before this, a grant was minted
// by any caller holding a CI token -- the "founder" approval needed no founder.
//
// The link the founder taps carries the manifest in the URL FRAGMENT (never sent to a server, never
// logged). The page shows exactly what will be approved, Face ID signs it, and the worker verifies
// the signature against the enrolled credential before the grant exists. A forged or altered
// manifest changes the challenge, so the founder's signature cannot be moved to another change.

import { canonicalApprovalPayload } from "../../founder-passkey/batch-grant-do.mjs";
import { b64uEncode, resolveSharedRpId, verifyPasskeyAssertion } from "./passkey-auth.mjs";

export async function sealChallenge(manifest) {
  const payload = canonicalApprovalPayload(manifest);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return b64uEncode(new Uint8Array(digest));
}

/** The founder's assertion over this manifest, checked against every enrolled credential. */
export async function verifyFounderSeal({ manifest, assertion, credentials, url }) {
  let challenge;
  try {
    challenge = await sealChallenge(manifest);
  } catch (err) {
    return { ok: false, status: 422, error: String(err.message || err) };
  }
  if (!assertion || typeof assertion !== "object") {
    return { ok: false, status: 403, error: "FOUNDER_SEAL_REQUIRED: a grant is minted only by the founder's Face ID" };
  }
  if (assertion.challenge !== challenge) {
    return { ok: false, status: 403, error: "SEAL_CHALLENGE_MISMATCH: the assertion is not over this manifest" };
  }
  if (!Array.isArray(credentials) || credentials.length === 0) {
    return { ok: false, status: 404, error: "no passkey enrolled" };
  }
  const matched = credentials.find((c) => c.credentialId === assertion.credentialId);
  if (!matched) return { ok: false, status: 403, error: "credential not enrolled" };
  const verified = await verifyPasskeyAssertion({
    credential: matched,
    assertion,
    expectedChallenge: challenge,
    expectedRpId: matched.rpId || resolveSharedRpId(url.hostname),
    expectedOrigin: url.origin,
  });
  if (!verified.ok) return { ok: false, status: 403, error: verified.error };
  return { ok: true, challenge, credentialId: matched.credentialId, signCount: verified.signCount };
}

export const SEAL_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Founder seal</title>
<style>
:root{color-scheme:dark}
body{margin:0;font:16px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;background:#0b0b0d;color:#f2f2f2;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:30rem;width:100%;padding:2rem 1.5rem}
h1{font-size:1.1rem;font-weight:600;letter-spacing:.02em;color:#c9a96e;margin:0 0 1.25rem}
.change{font-size:1.25rem;font-weight:600;margin:0 0 1rem}
ul{list-style:none;padding:0;margin:0 0 1.5rem}
li{font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#a8a8ad}
button{width:100%;padding:1rem;border:0;border-radius:14px;background:#c9a96e;color:#0b0b0d;font-size:1.05rem;font-weight:600}
button:disabled{opacity:.45}
#say{margin-top:1rem;min-height:1.5rem;color:#a8a8ad}
#say.ok{color:#7fd18b}#say.bad{color:#ff7a7a}
.hidden{display:none}
a.btn{display:block;box-sizing:border-box;width:100%;padding:1rem;border-radius:14px;background:#c9a96e;color:#0b0b0d;font-size:1.05rem;font-weight:600;text-align:center;text-decoration:none}
.hint{color:#a8a8ad;font-size:.9rem;margin-top:.75rem}
</style></head><body><main>
<h1>Approve with Face ID</h1>
<p class="change" id="change">Loading…</p>
<ul id="targets"></ul>
<button id="go" disabled>Approve</button>
<a class="btn hidden" id="safari" href="/seal">Open in Safari to approve</a>
<p class="hint hidden" id="safariHint">Telegram's browser cannot use Face ID. Safari opens this same approval; nothing is lost. If Safari does not open, tap the menu (three dots) and choose Open in Safari.</p>
<p id="say"></p>
</main><script>
const $ = (id) => document.getElementById(id);
const say = (t, c) => { $("say").textContent = t; $("say").className = c || ""; };
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};
let request = null;
// idp#9156, founder 2026-12-04 12:20 "not allowed by the user agent or platform": Telegram's in-app
// browser is a WKWebView that refuses WebAuthn with NotAllowedError. /login already hands off to
// Safari; the seal page now does the same, carrying the exact approval in the fragment.
const LINK_HASH = location.hash;
const UA = navigator.userAgent || "";
const IOS = /iPhone|iPad|iPod/.test(UA) || (UA.indexOf("Macintosh") !== -1 && navigator.maxTouchPoints > 1);
const IN_APP_MARKERS = ["Telegram", "FBAN", "FBAV", "Instagram", "LinkedInApp", "Line/", "GSA/"];
const EMBEDDED = Boolean(window.TelegramWebviewProxy || window.TelegramWebview) ||
  IN_APP_MARKERS.some((m) => UA.indexOf(m) !== -1) ||
  (IOS && UA.indexOf("Safari/") === -1);
function showOpenInSafari() {
  const full = location.origin + location.pathname + LINK_HASH;
  $("safari").setAttribute("href", IOS ? "x-safari-" + full : full);
  $("go").classList.add("hidden");
  $("safari").classList.remove("hidden");
  $("safariHint").classList.remove("hidden");
  say("", "");
}
try {
  request = JSON.parse(new TextDecoder().decode(b64u.dec(location.hash.slice(1))));
  history.replaceState(null, "", location.pathname);
} catch (e) { request = null; }
function canonical(m) {
  return ["idp-founder-approval-v1", m.requestedAt, m.baseSha, m.contentSha256, m.change]
    .concat(m.targets.map((t) => "PR #" + t.pr + " @ " + t.head)).join("\\n");
}
async function challengeOf(m) {
  return b64u.enc(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(m))));
}
(async () => {
  if (!request || !request.manifest) { $("change").textContent = "This link carries no change to approve."; return; }
  const m = request.manifest;
  $("change").textContent = m.change;
  for (const t of m.targets) {
    const li = document.createElement("li");
    li.textContent = "PR #" + t.pr + " at " + t.head.slice(0, 12);
    $("targets").appendChild(li);
  }
  // In an embedded webview (Telegram WKWebView, etc.) WebAuthn is refused regardless of passkey
  // status. Hand off to Safari immediately before any network roundtrips so the tap is never
  // raced or blocked by status/challenge fetches (idp#9156).
  if (EMBEDDED) { showOpenInSafari(); return; }
  // 2026-12-04: a failed or early check used to read as "not set up" forever on that tab. Ask the
  // estate up to 3 times, say what actually happened, and re-check when the tab comes back.
  let status = null;
  for (let i = 0; i < 3 && !status; i++) {
    status = await fetch("/auth/passkey/status", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!status) await new Promise((res) => setTimeout(res, 800));
  }
  if (!status) { say("Couldn't reach the estate. Pull down to retry.", "bad"); return; }
  if (!status.enrolled) {
    say("Face ID is not set up on this estate yet.", "bad");
    document.addEventListener("visibilitychange", () => { if (!document.hidden) location.reload(); }, { once: true });
    return;
  }
  // Ask for the passkey exactly as /login does (the founder's working path): the relying party the
  // enrolled passkeys belong to and their ids. Without allowCredentials and with the wrong rpId iOS
  // has no passkey to offer and refuses with the same NotAllowedError (2026-12-04 12:42).
  const opts = await fetch("/auth/passkey/challenge", { method: "POST", cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  request.rp_id = (opts && opts.rp_id) || status.rp_id;
  request.allow = (opts && Array.isArray(opts.allow_credentials)) ? opts.allow_credentials : [];
  // The challenge is ready before the tap, so the tap goes straight to Face ID: Safari grants
  // WebAuthn only while the tap's activation is fresh.
  request.challenge = await challengeOf(request.manifest);
  $("go").disabled = false;
})();
$("go").addEventListener("click", async () => {
  $("go").disabled = true;
  say("Confirm with Face ID…");
  try {
    const challenge = request.challenge || (await challengeOf(request.manifest));
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: b64u.dec(challenge),
        rpId: request.rp_id || location.hostname,
        userVerification: "required",
        allowCredentials: (request.allow || []).map((id) => ({ type: "public-key", id: b64u.dec(id), transports: ["internal", "hybrid"] })),
      },
    });
    const res = await fetch("/seal/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        manifest: request.manifest,
        enrollment_commit: request.enrollment_commit,
        ttl_seconds: request.ttl_seconds,
        founder_assertion: {
          challenge,
          credentialId: b64u.enc(cred.rawId),
          authenticatorData: b64u.enc(cred.response.authenticatorData),
          clientDataJSON: b64u.enc(cred.response.clientDataJSON),
          signature: b64u.enc(cred.response.signature),
        },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "HTTP " + res.status);
    say("Approved for exactly these commits.", "ok");
  } catch (e) {
    const name = e && e.name ? e.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") {
      if (EMBEDDED) { showOpenInSafari(); return; }
      say("Face ID was cancelled or timed out. Tap Approve to try again.", "bad");
    } else {
      say("Not approved: " + (e && e.message ? e.message : String(e)), "bad");
    }
    $("go").disabled = false;
  }
});
</script></body></html>`;
