// Standalone Face ID / Touch ID Passkey login & enrollment page served at GET /login on
// live.meridianlabs.cloud.
// - Pre-fetches the WebAuthn login challenge on page load (idp#8025 Safari iPhone fix) so tapping
//   "Sign in with Face ID" calls navigator.credentials.get() synchronously inside the user gesture.
// - Zero polling, zero innerHTML, zero localhost references, fail-closed HttpOnly SameSite=Strict cookie.
export const PASSKEY_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Meridian AEI-2300 &#x2014; Face ID Sign-In</title>
<style>
:root{color-scheme:dark;--bg:#0b0c0e;--card:#121316;--card2:#17191d;--bd:#232629;--bd2:#2e3238;--tx:#f2f4f7;--mute:#8891a0;--ac:#4c8dff;--ac-p:#3b79e6;--ok:#3ecf8e;--bad:#ff5c5c;--need:#ffb020}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f9fafb;--card:#fff;--card2:#f2f4f7;--bd:#e4e7ec;--bd2:#d0d5dd;--tx:#0b0c0e;--mute:#5f6b7a;--ac:#175cd3;--ac-p:#0f4bb5;--ok:#067647;--bad:#b42318;--need:#b54708}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--tx);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,system-ui,sans-serif}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:28px;display:flex;flex-direction:column;gap:16px}
.brand{display:flex;align-items:center;gap:10px}
.dot{width:10px;height:10px;border-radius:999px;background:var(--ok);flex-shrink:0}
h1{margin:0;font-size:21px;letter-spacing:-0.02em}
.sub{margin:0;color:var(--mute);font-size:14px}
.btn{width:100%;min-height:52px;padding:0 16px;border-radius:10px;border:1px solid var(--bd2);background:var(--card2);color:var(--tx);font:600 15px/1 inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px}
.btn.primary{background:var(--ac);border-color:var(--ac);color:#fff}
.btn.primary:hover{background:var(--ac-p)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.status{margin:0;font-size:13px;min-height:20px;color:var(--mute)}
.status.ok{color:var(--ok);font-weight:600}
.status.bad{color:var(--bad);font-weight:600}
.status.need{color:var(--need)}
details{border-top:1px solid var(--bd);padding-top:14px}
summary{cursor:pointer;font-size:13px;color:var(--mute);font-weight:500}
.stack{display:flex;flex-direction:column;gap:10px;margin-top:12px}
input{width:100%;min-height:44px;padding:0 12px;border-radius:8px;border:1px solid var(--bd2);background:var(--bg);color:var(--tx);font:14px ui-monospace,SFMono-Regular,Menlo,monospace}
.foot{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--mute);border-top:1px solid var(--bd);padding-top:12px}
a{color:var(--ac);text-decoration:none}a:hover{text-decoration:underline}
.hidden{display:none !important}
</style>
</head>
<body>
<main class="card">
  <div class="brand">
    <span class="dot"></span>
    <h1>Meridian AEI-2300</h1>
  </div>
  <p class="sub" id="intro">Checking Face ID / Touch ID passkey status on Cloudflare Edge&#x2026;</p>

  <button class="btn primary hidden" id="faceIdBtn" type="button">Sign in with Face ID / Touch ID</button>
  <p class="status" id="status"></p>

  <details id="setupDetails">
    <summary id="setupSummary">First-time setup or enroll a new Apple device</summary>
    <div class="stack">
      <p class="sub">Paste <code>LIVE_STATE_READ_TOKEN</code> once (or use an active session) to enroll a hardware Face ID / Touch ID passkey synced via iCloud Keychain.</p>
      <input id="tokenInput" type="password" autocomplete="off" placeholder="LIVE_STATE_READ_TOKEN&#x2026;" aria-label="LIVE_STATE_READ_TOKEN">
      <input id="labelInput" type="text" autocomplete="off" placeholder="Device label (e.g. iPhone / MacBook)" aria-label="Passkey device label">
      <button class="btn primary" id="enrollBtn" type="button">Enroll Face ID / Touch ID Passkey</button>
      <button class="btn" id="tokenSignInBtn" type="button">Sign in with Read Token (Fallback)</button>
    </div>
  </details>

  <div class="foot">
    <span>live.meridianlabs.cloud</span>
    <a href="/">Return to AEI-2300 &#x2197;</a>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
const b64u = {
  enc: (buf) => {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");
  },
  dec: (t) => Uint8Array.from(
    atob(t.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((t.length + 3) % 4)),
    (c) => c.charCodeAt(0)
  ),
};

function say(msg, cls) {
  const el = $("status");
  el.textContent = msg;
  el.className = "status" + (cls ? " " + cls : "");
}

// Pre-fetched WebAuthn login challenge (idp#8025 Safari iPhone requirement:
// navigator.credentials.get MUST run synchronously inside the tap handler with zero prior await).
let loginChallenge = null;

async function prefetchLoginChallenge() {
  try {
    const r = await fetch("/auth/passkey/challenge", { method: "POST", cache: "no-store" });
    if (!r.ok) { loginChallenge = null; return false; }
    loginChallenge = await r.json();
    return true;
  } catch (_) {
    loginChallenge = null;
    return false;
  }
}

async function init() {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    $("intro").textContent = "This browser does not support WebAuthn passkeys. Use the read token fallback below.";
    $("setupDetails").open = true;
    return;
  }
  try {
    const r = await fetch("/auth/passkey/status", { cache: "no-store" });
    const st = await r.json();
    if (st.enrolled && st.count > 0) {
      const ready = await prefetchLoginChallenge();
      $("intro").textContent = "Hardware Face ID / Touch ID passkey active (" + st.count + " enrolled). Tap once to unlock AEI-2300.";
      $("faceIdBtn").classList.remove("hidden");
      if (!ready) say("Could not pre-fetch challenge; reload to retry.", "bad");
    } else {
      $("intro").textContent = "No Face ID passkey enrolled yet on this Cloudflare Edge worker. Enroll once below — it syncs across iPhone, iPad, and Mac via iCloud Keychain.";
      $("setupDetails").open = true;
    }
  } catch (e) {
    $("intro").textContent = "Unable to reach Cloudflare Edge auth status.";
    say(String(e), "bad");
    $("setupDetails").open = true;
  }
}

$("faceIdBtn").addEventListener("click", async () => {
  if (!loginChallenge) {
    say("Refreshing challenge — tap Sign in with Face ID again.", "need");
    await prefetchLoginChallenge();
    return;
  }
  const ch = loginChallenge;
  loginChallenge = null;
  $("faceIdBtn").disabled = true;
  say("Waiting for Face ID / Touch ID&#x2026;");
  try {
    const allowCredentials = (ch.allow_credentials || []).map((id) => ({
      type: "public-key",
      id: b64u.dec(id),
    }));
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: b64u.dec(ch.challenge),
        rpId: ch.rp_id || location.hostname,
        userVerification: "required",
        allowCredentials,
      },
    });
    const res = await fetch("/auth/passkey/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        challenge: ch.challenge,
        credentialId: b64u.enc(assertion.rawId),
        authenticatorData: b64u.enc(assertion.response.authenticatorData),
        clientDataJSON: b64u.enc(assertion.response.clientDataJSON),
        signature: b64u.enc(assertion.response.signature),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || ("HTTP " + res.status));
    say("Verified with Face ID. Opening AEI-2300&#x2026;", "ok");
    location.replace("/");
  } catch (e) {
    say("Face ID sign-in not completed: " + (e && e.message ? e.message : String(e)), "bad");
    $("faceIdBtn").disabled = false;
    prefetchLoginChallenge();
  }
});

$("enrollBtn").addEventListener("click", async () => {
  const token = ($("tokenInput").value || "").trim();
  const label = ($("labelInput").value || "").trim() || "Founder Apple Passkey";
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  $("enrollBtn").disabled = true;
  say("Requesting passkey registration challenge&#x2026;");
  try {
    const optRes = await fetch("/auth/passkey/register/options", {
      method: "POST",
      headers,
      body: JSON.stringify({ label }),
    });
    const opts = await optRes.json().catch(() => ({}));
    if (!optRes.ok) throw new Error(opts.error || ("HTTP " + optRes.status));
    say("Confirm with Face ID / Touch ID to save passkey to iCloud Keychain&#x2026;");
    const cred = await navigator.credentials.create({
      publicKey: {
        rp: { name: opts.rp.name, id: opts.rp.id },
        user: {
          id: b64u.dec(opts.user.id),
          name: opts.user.name,
          displayName: opts.user.displayName,
        },
        challenge: b64u.dec(opts.challenge),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        attestation: "none",
      },
    });
    const spki = cred.response && typeof cred.response.getPublicKey === "function"
      ? cred.response.getPublicKey()
      : null;
    if (!spki) throw new Error("Browser did not return SPKI public key");
    const verRes = await fetch("/auth/passkey/register/verify", {
      method: "POST",
      headers,
      body: JSON.stringify({
        challenge: opts.challenge,
        credentialId: b64u.enc(cred.rawId),
        publicKeySpki: b64u.enc(spki),
        label,
      }),
    });
    const ver = await verRes.json().catch(() => ({}));
    if (!verRes.ok) throw new Error(ver.error || ("HTTP " + verRes.status));
    $("tokenInput").value = "";
    say("Face ID passkey enrolled (" + ver.count + " total). You can now sign in with one tap.", "ok");
    $("faceIdBtn").classList.remove("hidden");
    $("setupDetails").open = false;
    await prefetchLoginChallenge();
  } catch (e) {
    say("Enrollment refused: " + (e && e.message ? e.message : String(e)), "bad");
  } finally {
    $("enrollBtn").disabled = false;
  }
});

$("tokenSignInBtn").addEventListener("click", async () => {
  const token = ($("tokenInput").value || "").trim();
  if (!token) { say("Paste LIVE_STATE_READ_TOKEN first.", "bad"); return; }
  $("tokenSignInBtn").disabled = true;
  try {
    const r = await fetch("/auth/session", {
      method: "POST",
      headers: { authorization: "Bearer " + token },
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || ("HTTP " + r.status));
    $("tokenInput").value = "";
    say("Session authenticated. Opening AEI-2300&#x2026;", "ok");
    location.replace("/");
  } catch (e) {
    say("Token sign-in refused: " + (e && e.message ? e.message : String(e)), "bad");
  } finally {
    $("tokenSignInBtn").disabled = false;
  }
});

init();
</script>
</body>
</html>`;
