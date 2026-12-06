// Unified VIP Face ID / Touch ID sign-in and one-tap enrollment surface served at GET /login
// on https://live.meridianlabs.cloud/ (shared across all *.meridianlabs.cloud founder surfaces).
// - Pre-fetches both login and invite-registration WebAuthn challenges on page load (idp#8025
//   Safari iOS requirement: navigator.credentials.{get,create} runs synchronously on tap).
// - Zero token pasting in the VIP path: one-tap Telegram #invite=<nonce> enrolls Face ID,
//   immediately mints a 30-day .meridianlabs.cloud session, and opens the workspace.
// - Zero polling, zero innerHTML, zero localhost references, fail-closed HttpOnly cookie.
export const PASSKEY_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Meridian Intelligence &#x2014; Private VIP Access</title>
<style>
:root{color-scheme:dark;--bg:#07080a;--bg2:#0e1014;--card:rgba(20,22,27,0.88);--card2:#1b1e25;--bd:rgba(255,255,255,0.09);--bd2:rgba(255,255,255,0.16);--tx:#f5f7fa;--mute:#949ba8;--ac:#f5f7fa;--ac-tx:#090a0c;--ac-h:#e4e8ef;--ok:#3ecf8e;--bad:#ff6b6b;--need:#f6b73c;--glow:rgba(62,207,142,0.14)}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f5f6f8;--bg2:#eef0f4;--card:rgba(255,255,255,0.92);--card2:#f2f4f7;--bd:rgba(15,23,42,0.08);--bd2:rgba(15,23,42,0.16);--tx:#0b0d12;--mute:#5b6472;--ac:#0b0d12;--ac-tx:#ffffff;--ac-h:#1e232e;--ok:#0e8a52;--bad:#c62828;--need:#b45309;--glow:rgba(14,138,82,0.10)}}
*{box-sizing:border-box}
body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:radial-gradient(640px 420px at 50% 0%,var(--glow),transparent 70%),linear-gradient(180deg,var(--bg),var(--bg2));color:var(--tx);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:100%;max-width:400px;background:var(--card);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border:1px solid var(--bd);border-radius:24px;padding:34px 28px 26px;display:flex;flex-direction:column;gap:18px;box-shadow:0 24px 64px rgba(0,0,0,0.34)}
.mark{display:flex;align-items:center;gap:10px}
.brand{display:grid;gap:13px;padding-bottom:17px;border-bottom:1px solid var(--bd)}
.mark{--brand-ink:#F5F2E9;--brand-axis:#C5A36B;--brand-summit:#EAC47E;gap:13px}
@media (prefers-color-scheme:light){.mark{--brand-ink:#0B1421;--brand-axis:#80602F;--brand-summit:#80602F}}
@media (forced-colors:active){.mark{--brand-ink:currentColor;--brand-axis:currentColor;--brand-summit:currentColor}}
.axis-mark{width:42px;height:42px;flex-shrink:0}
.wordmark{display:inline-grid;gap:4px;white-space:nowrap;color:var(--brand-ink)}
.brand-name{font-family:Georgia,serif;font-size:21px;font-weight:500;line-height:1;letter-spacing:.075em;text-transform:uppercase}
.brand-descriptor{font-size:10px;font-weight:600;line-height:1.15;letter-spacing:.22em;text-transform:uppercase;color:var(--brand-summit)}
.estate-caption{margin:0;color:var(--tx);font-size:11px;font-weight:500;letter-spacing:.09em;text-transform:uppercase}
.vip-caption{margin:0;font-size:10px;font-weight:600;letter-spacing:.17em;text-transform:uppercase;color:#EAC47E}
@media (prefers-color-scheme:light){.vip-caption{color:#80602F}}
@media (forced-colors:active){.vip-caption{color:currentColor}}
.hero{display:flex;flex-direction:column;gap:6px}
h1{margin:0;font-size:26px;font-weight:650;letter-spacing:-0.025em;line-height:1.15}
.sub{margin:0;color:var(--mute);font-size:15px;line-height:1.45}
.btn{width:100%;min-height:54px;padding:0 18px;border-radius:14px;border:1px solid var(--bd2);background:var(--card2);color:var(--tx);font:600 16px/1 inherit;letter-spacing:-0.01em;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:10px;transition:transform 120ms ease,background 140ms ease,opacity 140ms ease}
.btn:active:not(:disabled){transform:scale(0.985)}
.btn.primary{background:var(--ac);border-color:transparent;color:var(--ac-tx)}
.btn.primary:hover:not(:disabled){background:var(--ac-h)}
.btn:disabled{opacity:.48;cursor:not-allowed}
.icon{width:20px;height:20px;flex-shrink:0}
.status{margin:0;font-size:13px;min-height:20px;color:var(--mute)}
.status.ok{color:var(--ok);font-weight:600}
.status.bad{color:var(--bad);font-weight:600}
.status.need{color:var(--need)}
.meta{font-size:12px;color:var(--mute);display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px}
details{border-top:1px solid var(--bd);padding-top:14px}
summary{cursor:pointer;font-size:13px;color:var(--mute);font-weight:500;list-style:none;display:flex;align-items:center;justify-content:space-between}
summary::-webkit-details-marker{display:none}
.stack{display:flex;flex-direction:column;gap:10px;margin-top:12px}
input{width:100%;min-height:46px;padding:0 14px;border-radius:12px;border:1px solid var(--bd2);background:var(--bg);color:var(--tx);font:14px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif}
input.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.foot{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--mute);border-top:1px solid var(--bd);padding-top:14px}
a{color:var(--tx);opacity:.78;text-decoration:none}a:hover{opacity:1;text-decoration:underline}
.hidden{display:none !important}
</style>
</head>
<body>
<main class="card">
  <header class="brand">
    <div class="mark">
      <svg class="axis-mark" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="8.7" stroke="var(--brand-ink)" stroke-width="1.5"/>
        <ellipse cx="12" cy="12" rx="3.83" ry="8.7" transform="rotate(36 12 12)" stroke="var(--brand-ink)" stroke-width="1.4"/>
        <path d="M12 0.9V23.1" stroke="var(--brand-axis)" stroke-width="1.4" stroke-linecap="round"/>
        <circle cx="12" cy="3.3" r="1.45" fill="var(--brand-summit)"/>
      </svg>
      <span class="wordmark"><span class="brand-name">Meridian</span><span class="brand-descriptor">Intelligence</span></span>
    </div>
    <p class="estate-caption">Autonomous Intelligence Estate</p>
    <p class="vip-caption">Private &#xB7; VIP Access</p>
  </header>

  <div class="hero">
    <h1 id="headline">Welcome back</h1>
    <p class="sub" id="intro">Preparing Face ID&#x2026;</p>
  </div>

  <button class="btn primary hidden" id="faceIdBtn" type="button">
    <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/>
      <path d="M9 10v1M15 10v1M12 10v3h-1M9.5 15.5c1.3 1 3.7 1 5 0"/>
    </svg>
    <span id="faceIdLabel">Continue with Face ID</span>
  </button>

  <button class="btn primary hidden" id="inviteEnrollBtn" type="button">
    <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/>
      <path d="M9 10v1M15 10v1M12 10v3h-1M9.5 15.5c1.3 1 3.7 1 5 0"/>
    </svg>
    <span>Enable Face ID</span>
  </button>

  <a class="btn primary hidden" id="safariBtn" href="/login">
    <span>Open in Safari</span>
  </a>
  <p class="sub hidden" id="safariHint">Face ID only works in Safari. If Safari does not open, tap the menu (three dots) and choose Open in Safari.</p>

  <p class="status" id="status"></p>

  <details id="recoveryDetails">
    <summary id="recoverySummary"><span>Recovery &amp; device setup</span><span>&#x203A;</span></summary>
    <div class="stack">
      <p class="sub" id="recoveryHint">Already signed in on another device? Or use your emergency access key to add this device.</p>
      <input id="labelInput" type="text" autocomplete="off" placeholder="Device name (e.g. iPhone)" aria-label="Device name">
      <input class="mono" id="tokenInput" type="password" autocomplete="off" placeholder="Emergency access key" aria-label="Emergency access key">
      <button class="btn" id="enrollBtn" type="button">Enable Face ID with Recovery Key</button>
      <button class="btn" id="tokenSignInBtn" type="button">Sign in with Recovery Key</button>
    </div>
  </details>

  <div class="foot">
    <span>meridianlabs.cloud</span>
    <a id="returnLink" href="/">Open Workspace &#x2197;</a>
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

function safeNextUrl() {
  try {
    const q = new URLSearchParams(location.search);
    const raw = (q.get("next") || "").trim();
    if (!raw) return "/";
    if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
    const u = new URL(raw);
    if (u.protocol === "https:" && (u.hostname === "meridianlabs.cloud" || u.hostname.endsWith(".meridianlabs.cloud"))) {
      return u.toString();
    }
  } catch (_) {}
  return "/";
}

const nextDest = safeNextUrl();
$("returnLink").setAttribute("href", nextDest);

// Extract single-use #invite=<nonce> from fragment and scrub from URL bar immediately.
let inviteNonce = "";
try {
  const hashParams = new URLSearchParams(location.hash.slice(1));
  inviteNonce = (hashParams.get("invite") || "").trim();
  if (inviteNonce && typeof history.replaceState === "function") {
    history.replaceState(null, "", location.pathname + location.search);
  }
} catch (_) {}

// In-app browsers (Telegram, Instagram, Facebook, LinkedIn, Line) are WKWebViews on iOS: they
// expose PublicKeyCredential but refuse credentials.create/get with NotAllowedError for any
// relying party the host app holds no associated-domains entitlement for (idp#9156).
const UA = navigator.userAgent || "";
const IOS = /iPhone|iPad|iPod/.test(UA) || (UA.indexOf("Macintosh") !== -1 && navigator.maxTouchPoints > 1);
const IN_APP_MARKERS = ["Telegram", "FBAN", "FBAV", "Instagram", "LinkedInApp", "Line/", "GSA/"];
const EMBEDDED = Boolean(window.TelegramWebviewProxy || window.TelegramWebview) ||
  IN_APP_MARKERS.some((m) => UA.indexOf(m) !== -1) ||
  (IOS && UA.indexOf("Safari/") === -1);

function handoffUrl() {
  const base = location.origin + location.pathname + location.search;
  const full = inviteNonce ? base + "#invite=" + encodeURIComponent(inviteNonce) : base;
  return IOS ? "x-safari-" + full : full;
}

function showOpenInSafari(headline, intro) {
  $("headline").textContent = headline;
  $("intro").textContent = intro;
  $("faceIdBtn").classList.add("hidden");
  $("inviteEnrollBtn").classList.add("hidden");
  $("safariBtn").setAttribute("href", handoffUrl());
  $("safariBtn").classList.remove("hidden");
  $("safariHint").classList.remove("hidden");
}

function faceIdFailure(prefix, e) {
  const name = e && e.name ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    if (EMBEDDED) {
      showOpenInSafari("Open in Safari", "Telegram's browser cannot use Face ID. Safari opens this same link, and your invite stays valid.");
      say("", "");
      return;
    }
    say(prefix + ": Face ID was cancelled or timed out. Tap the button to try again.", "bad");
    return;
  }
  if (name === "InvalidStateError") {
    say("Face ID is already set up on this device. Use Continue with Face ID.", "ok");
    return;
  }
  say(prefix + ": " + (e && e.message ? e.message : String(e)), "bad");
}

function guessDeviceLabel() {
  const ua = navigator.userAgent || "";
  if (/iPhone/i.test(ua)) return "Founder iPhone";
  if (/iPad/i.test(ua)) return "Founder iPad";
  if (/Mac/i.test(ua)) return "Founder Mac";
  return "Founder Device";
}

// Pre-fetched WebAuthn challenges (idp#8025 Safari iPhone requirement:
// navigator.credentials.{get,create} MUST execute synchronously inside the tap handler).
let loginChallenge = null;
let registerOptions = null;

// A challenge lives 5 minutes on the server. Safari needs it in hand at the tap, so a page left
// open must renew it before it lapses, or the tap sends a dead challenge (idp#9211: measured in a
// real browser, a page open 6 minutes failed with "registration challenge invalid or expired").
// One timer per challenge, re-armed by each renewal, plus a renewal when the page is shown again.
let renewTimer = null;
// The phone's clock is not the server's: the expiry is the server's time, so the wait is measured
// from the server's own Date header (a phone 2 minutes fast would otherwise renew too late).
function serverSkew(r) {
  const at = Date.parse((r && r.headers && r.headers.get && r.headers.get("date")) || "");
  return Number.isFinite(at) ? Date.now() - at : 0;
}
function armRenewal(expiresAt, renew, skew) {
  if (renewTimer) clearTimeout(renewTimer);
  const due = Number(expiresAt) + (skew || 0) - Date.now() - 30000;
  if (!Number.isFinite(due)) return;
  renewTimer = setTimeout(renew, Math.max(1000, due));
}
function renewChallenges() {
  if (inviteNonce) return prefetchRegisterChallenge(inviteNonce);
  if (loginChallenge !== null || !$("faceIdBtn").classList.contains("hidden")) return prefetchLoginChallenge();
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") renewChallenges();
});

async function prefetchLoginChallenge() {
  try {
    const r = await fetch("/auth/passkey/challenge", { method: "POST", cache: "no-store", credentials: "same-origin" });
    if (!r.ok) { loginChallenge = null; return false; }
    loginChallenge = await r.json();
    armRenewal(loginChallenge.expires_at, prefetchLoginChallenge, serverSkew(r));
    return true;
  } catch (_) {
    loginChallenge = null;
    return false;
  }
}

async function prefetchRegisterChallenge(invite) {
  try {
    const r = await fetch("/auth/passkey/register/options", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite, label: guessDeviceLabel() }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) { registerOptions = null; return { ok: false, error: body.error || ("HTTP " + r.status) }; }
    registerOptions = body;
    armRenewal(body.expires_at, () => prefetchRegisterChallenge(invite), serverSkew(r));
    return { ok: true };
  } catch (e) {
    registerOptions = null;
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

async function init() {
  if (EMBEDDED) {
    showOpenInSafari(
      inviteNonce ? "Enable Face ID in Safari" : "Open in Safari",
      "Telegram's browser cannot use Face ID. One tap opens this same link in Safari" + (inviteNonce ? ", and your invite stays valid." : ".")
    );
    return;
  }
  if (!window.PublicKeyCredential || !navigator.credentials) {
    $("headline").textContent = "Browser unsupported";
    $("intro").textContent = "Face ID is not available in this browser. Open in Safari or use Recovery below.";
    $("recoveryDetails").open = true;
    return;
  }

  // Fast VIP path 1: one-tap Telegram / founder invite link (#invite=<nonce>)
  if (inviteNonce) {
    $("headline").textContent = "Enable Face ID";
    $("intro").textContent = "One tap connects Face ID across every Meridian surface via iCloud Keychain.";
    const prep = await prefetchRegisterChallenge(inviteNonce);
    if (prep.ok) {
      $("inviteEnrollBtn").classList.remove("hidden");
      return;
    }
    $("headline").textContent = "Invite link expired";
    $("intro").textContent = "This one-time Face ID setup link has expired or was already used.";
    // Never a raw server word ("unauthorized", idp#9211: the founder saw exactly that on an old
    // link). The sentence says what happened and what to open.
    say("Open the newest Face ID button in Telegram.", "bad");
    inviteNonce = "";
    // Stay on this page's own truth: falling through used to retitle it "Set up Face ID" over the
    // expiry sentence. Only an already-enrolled device goes on to sign-in.
    const enrolled = await fetch("/auth/passkey/status", { cache: "no-store", credentials: "same-origin" })
      .then((r) => r.json()).then((st) => Boolean(st.enrolled)).catch(() => false);
    if (!enrolled) return;
  }

  // Fast VIP path 2: existing passkey -> one-tap Face ID sign-in
  try {
    const r = await fetch("/auth/passkey/status", { cache: "no-store", credentials: "same-origin" });
    const st = await r.json();
    if (st.enrolled && st.count > 0) {
      const ready = await prefetchLoginChallenge();
      $("headline").textContent = "Welcome back";
      $("intro").textContent = "One passkey unlocks all Meridian surfaces for 30 days.";
      $("faceIdBtn").classList.remove("hidden");
      if (!ready) say("Tap again if Face ID does not appear.", "need");
    } else {
      $("headline").textContent = "Set up Face ID";
      $("intro").textContent = "Open your one-tap setup link from Telegram, or use Recovery below to enroll once via iCloud Keychain.";
      $("recoveryDetails").open = true;
    }
  } catch (e) {
    $("headline").textContent = "Connection issue";
    $("intro").textContent = "Could not reach Meridian sign-in right now.";
    say(String(e), "bad");
  }
}

$("faceIdBtn").addEventListener("click", async () => {
  if (!loginChallenge) {
    say("Refreshing Face ID\\u2026 tap once more.", "need");
    await prefetchLoginChallenge();
    return;
  }
  const ch = loginChallenge;
  loginChallenge = null;
  $("faceIdBtn").disabled = true;
  say("Confirm with Face ID\\u2026");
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
      credentials: "same-origin",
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
    say("Signed in.", "ok");
    location.replace(nextDest);
  } catch (e) {
    faceIdFailure("Not completed", e);
    $("faceIdBtn").disabled = false;
    prefetchLoginChallenge();
  }
});

$("inviteEnrollBtn").addEventListener("click", async () => {
  if (!registerOptions || !inviteNonce) {
    say("Invite link unavailable. Request a fresh one in Telegram.", "bad");
    return;
  }
  const opts = registerOptions;
  registerOptions = null;
  const label = guessDeviceLabel();
  $("inviteEnrollBtn").disabled = true;
  say("Confirm with Face ID\\u2026");
  try {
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
    if (!spki) throw new Error("Browser did not return passkey public key");
    const verRes = await fetch("/auth/passkey/register/verify", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        invite: inviteNonce,
        challenge: opts.challenge,
        credentialId: b64u.enc(cred.rawId),
        publicKeySpki: b64u.enc(spki),
        label,
      }),
    });
    const ver = await verRes.json().catch(() => ({}));
    if (!verRes.ok) throw new Error(ver.error || ("HTTP " + verRes.status));
    inviteNonce = "";
    say("Face ID enabled. Opening Meridian\\u2026", "ok");
    location.replace(nextDest);
  } catch (e) {
    faceIdFailure("Could not enable Face ID", e);
    $("inviteEnrollBtn").disabled = false;
    if (inviteNonce) prefetchRegisterChallenge(inviteNonce);
  }
});

$("enrollBtn").addEventListener("click", async () => {
  const token = ($("tokenInput").value || "").trim();
  const label = ($("labelInput").value || "").trim() || guessDeviceLabel();
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  $("enrollBtn").disabled = true;
  say("Preparing Face ID setup\\u2026");
  try {
    const optRes = await fetch("/auth/passkey/register/options", {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({ label }),
    });
    const opts = await optRes.json().catch(() => ({}));
    if (!optRes.ok) throw new Error(opts.error || ("HTTP " + optRes.status));
    say("Confirm with Face ID\\u2026");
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
    if (!spki) throw new Error("Browser did not return passkey public key");
    const verRes = await fetch("/auth/passkey/register/verify", {
      method: "POST",
      credentials: "same-origin",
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
    say("Face ID enabled. Opening Meridian\\u2026", "ok");
    location.replace(nextDest);
  } catch (e) {
    faceIdFailure("Setup refused", e);
  } finally {
    $("enrollBtn").disabled = false;
  }
});

$("tokenSignInBtn").addEventListener("click", async () => {
  const token = ($("tokenInput").value || "").trim();
  if (!token) { say("Enter your recovery key first.", "bad"); return; }
  $("tokenSignInBtn").disabled = true;
  try {
    const r = await fetch("/auth/session", {
      method: "POST",
      credentials: "same-origin",
      headers: { authorization: "Bearer " + token },
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || ("HTTP " + r.status));
    $("tokenInput").value = "";
    say("Signed in.", "ok");
    location.replace(nextDest);
  } catch (e) {
    say("Sign-in refused: " + (e && e.message ? e.message : String(e)), "bad");
  } finally {
    $("tokenSignInBtn").disabled = false;
  }
});

init();
</script>
</body>
</html>`;
