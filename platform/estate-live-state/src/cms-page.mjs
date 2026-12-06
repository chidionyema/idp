// Founder Zero-Deploy Public Website CMS Studio (/cms).
// Token-bound via packages/estate-ui-kit/tokens.json, zero innerHTML, zero setInterval,
// deterministic code only (CodeQL #832), zero loopback references, responsive 390x844/dark zero overflow.
import { FOUNDER_TOKENS } from "./founder-ui.mjs";

export const CMS_PAGE = `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Meridian CMS &#x2014; Zero-Deploy Public Content Studio</title>
<style>
${FOUNDER_TOKENS}
*{box-sizing:border-box}
html,body{margin:0;max-width:100%;overflow-x:hidden;background:var(--ui-canvas,#0b0c0e);color:var(--ui-text,#f2f4f7);font:14px/1.5 -apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif}
main{max-width:1240px;margin:0 auto;padding:18px 14px 48px}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px}
h1{font-size:20px;margin:0;letter-spacing:-.02em}
.sub{color:var(--ui-text-2,#a8afba);margin:0 0 16px;font-size:13px}
.nav,.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:6px;min-height:38px;padding:7px 12px;border-radius:6px;border:1px solid var(--ui-border,#2e3238);background:var(--ui-surface-2,#17191d);color:var(--ui-text,#f2f4f7);font:500 13px/1 inherit;text-decoration:none;cursor:pointer}
.btn:hover{border-color:var(--ui-accent,#4c8dff)}
.btn.primary{background:var(--ui-accent,#4c8dff);border-color:var(--ui-accent,#4c8dff);color:#06101e;font-weight:700}
.btn.active{border-color:var(--ui-accent,#4c8dff);color:var(--ui-accent,#4c8dff)}
.btn:disabled{opacity:.45;cursor:not-allowed}
.grid{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(0,.85fr);gap:14px;align-items:start}
.card{background:var(--ui-surface-1,#121316);border:1px solid var(--ui-border-subtle,#232629);border-radius:10px;padding:14px;min-width:0}
.card h2{margin:0 0 10px;font-size:15px}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:14px}
.tile{background:var(--ui-surface-1,#121316);border:1px solid var(--ui-border-subtle,#232629);border-radius:8px;padding:10px;min-width:0}
.tile b{display:block;font-size:16px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.tile span{color:var(--ui-text-2,#a8afba);font-size:11px;text-transform:uppercase;letter-spacing:.06em}
.slot{margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid var(--ui-border-subtle,#232629)}
.slot:last-child{border-bottom:0;margin-bottom:0;padding-bottom:0}
.slot-head{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:5px;font-size:12px}
.slot-head strong{color:var(--ui-text,#f2f4f7)}
.slot-head span{color:var(--ui-text-2,#a8afba);font-family:ui-monospace,monospace;font-size:11px}
textarea,input[type=text],input[type=password]{width:100%;max-width:100%;padding:9px 10px;border-radius:6px;border:1px solid var(--ui-border,#2e3238);background:var(--ui-surface-2,#17191d);color:var(--ui-text,#f2f4f7);font:13px/1.45 inherit}
textarea{min-height:66px;resize:vertical}
.status{margin:10px 0;padding:10px 12px;border-radius:8px;border:1px solid var(--ui-border,#2e3238);background:var(--ui-surface-2,#17191d);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.status.ok{border-color:var(--ui-ok,#3ecf8e);color:var(--ui-ok,#3ecf8e)}
.status.bad{border-color:var(--ui-danger,#ff5c5c);color:var(--ui-danger,#ff5c5c)}
.rev{padding:10px;border:1px solid var(--ui-border-subtle,#232629);border-radius:8px;margin-bottom:8px;background:var(--ui-surface-2,#17191d)}
.rev-top{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:4px}
.mono{font-family:ui-monospace,monospace;font-size:11px;color:var(--ui-text-2,#a8afba)}
.rev-reason{font-size:13px;margin:4px 0}
@media(max-width:860px){.grid{grid-template-columns:minmax(0,1fr)}}
</style></head><body><main>
<div class="head">
  <h1>Zero-Deploy Public Website CMS</h1>
  <div class="nav">
    <a class="btn" href="/">AEI-2400 Shell</a>
    <a class="btn" href="/registry">AEI-24000 Registry Atlas</a>
    <a class="btn" href="/instructions">Instructions</a>
  </div>
</div>
<p class="sub">Edit public website copy across Meridian Intelligence and Mumchimp without a git deploy. Every publish is XSS-blocked, VOICE.md-checked, SHA-256 hash-chained, and 1-click reversible.</p>
<div class="row" id="siteTabs" style="margin-bottom:12px">
  <button class="btn active" type="button" data-site="meridian">Meridian Intelligence</button>
  <button class="btn" type="button" data-site="mumchimp">Mumchimp Storefront</button>
  <button class="btn" type="button" id="reloadBtn">Reload State</button>
</div>
<div class="meta">
  <div class="tile"><b id="mSite">meridian</b><span>Active Site</span></div>
  <div class="tile"><b id="mRev">-</b><span>Live Revision</span></div>
  <div class="tile"><b id="mSha">-</b><span>Revision SHA-256</span></div>
  <div class="tile"><b id="mUpdated">-</b><span>Last Published</span></div>
</div>
<div id="banner" class="status">Authenticate via Founder session cookie or write token to publish changes.</div>
<div class="grid">
  <section class="card">
    <h2>Governed Content Slots</h2>
    <div id="slots"></div>
    <div class="slot" style="margin-top:12px">
      <div class="slot-head"><strong>Audit Reason (required)</strong><span>stored in SHA-256 chain</span></div>
      <input id="reason" type="text" placeholder="Why this content change is being published">
    </div>
    <div class="slot">
      <div class="slot-head"><strong>Write Authority Token (optional if authenticated)</strong><span>never stored</span></div>
      <input id="writeToken" type="password" autocomplete="off" placeholder="Bearer write token (leave blank to use signed session)">
    </div>
    <div class="row">
      <button class="btn primary" type="button" id="publishBtn">Publish Live (Zero Deploy)</button>
      <button class="btn" type="button" id="resetDefaultsBtn">Rollback to Compiled Defaults (Rev 0)</button>
    </div>
  </section>
  <aside class="card">
    <h2>Immutable Revision Chain</h2>
    <div id="history"></div>
  </aside>
</div>
</main><script>
const $ = (id) => document.getElementById(id);
let activeSite = "meridian";
let currentState = null;

function setBanner(msg, cls) {
  const el = $("banner");
  el.textContent = msg;
  el.className = "status" + (cls ? " " + cls : "");
}

function authHeaders() {
  const h = { "content-type": "application/json" };
  const tok = $("writeToken").value.trim();
  if (tok) h.authorization = "Bearer " + tok;
  return h;
}

function renderSlots(state) {
  const box = $("slots");
  box.replaceChildren();
  const schema = state.slot_schema || {};
  const vals = state.slots || {};
  for (const [key, spec] of Object.entries(schema)) {
    const wrap = document.createElement("div");
    wrap.className = "slot";
    const head = document.createElement("div");
    head.className = "slot-head";
    const title = document.createElement("strong");
    title.textContent = spec.label + " (" + key + ")";
    const counter = document.createElement("span");
    const ta = document.createElement("textarea");
    ta.dataset.slot = key;
    ta.maxLength = spec.maxLength;
    ta.value = vals[key] == null ? "" : String(vals[key]);
    const updateCount = () => { counter.textContent = ta.value.length + " / " + spec.maxLength; };
    updateCount();
    ta.addEventListener("input", updateCount);
    head.appendChild(title);
    head.appendChild(counter);
    wrap.appendChild(head);
    wrap.appendChild(ta);
    box.appendChild(wrap);
  }
}

function renderHistory(state) {
  const box = $("history");
  box.replaceChildren();
  const hist = state.history || [];
  if (!hist.length) {
    const p = document.createElement("p");
    p.className = "mono";
    p.textContent = "No overrides published yet. Compiled defaults active (rev 0).";
    box.appendChild(p);
    return;
  }
  for (const r of hist) {
    const card = document.createElement("div");
    card.className = "rev";
    const top = document.createElement("div");
    top.className = "rev-top";
    const label = document.createElement("strong");
    label.textContent = "rev " + r.rev + " · " + r.action + (r.rolled_back_to != null ? " -> rev " + r.rolled_back_to : "");
    const btn = document.createElement("button");
    btn.className = "btn";
    btn.type = "button";
    btn.textContent = "Restore rev " + r.rev;
    btn.addEventListener("click", () => doRollback(r.rev));
    top.appendChild(label);
    top.appendChild(btn);
    const reason = document.createElement("div");
    reason.className = "rev-reason";
    reason.textContent = r.reason;
    const meta = document.createElement("div");
    meta.className = "mono";
    meta.textContent = String(r.sha256 || "").slice(0, 16) + " · " + r.actor + " · " + new Date(r.ts).toISOString();
    card.appendChild(top);
    card.appendChild(reason);
    card.appendChild(meta);
    box.appendChild(card);
  }
}

async function loadSite(site) {
  activeSite = site;
  for (const b of $("siteTabs").querySelectorAll("button[data-site]")) {
    b.classList.toggle("active", b.dataset.site === site);
  }
  $("mSite").textContent = site;
  try {
    const res = await fetch("/api/cms/state?site=" + encodeURIComponent(site), { cache: "no-store", headers: authHeaders() });
    if (res.status === 401) {
      const pubRes = await fetch("/api/cms/public?site=" + encodeURIComponent(site), { cache: "no-store" });
      const pub = await pubRes.json();
      $("mRev").textContent = "rev " + pub.rev;
      $("mSha").textContent = String(pub.sha256 || "").slice(0, 14);
      $("mUpdated").textContent = pub.updated_at ? new Date(pub.updated_at).toISOString().slice(0, 19) + "Z" : "compiled defaults";
      setBanner("Read-only preview loaded. Sign in on / or supply write token to edit and publish.", "");
      return;
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    const state = await res.json();
    currentState = state;
    $("mRev").textContent = "rev " + state.rev;
    $("mSha").textContent = String(state.sha256 || "").slice(0, 14);
    $("mUpdated").textContent = state.updated_at ? new Date(state.updated_at).toISOString().slice(0, 19) + "Z" : "compiled defaults";
    renderSlots(state);
    renderHistory(state);
    setBanner("Connected to live CMS state for " + state.site_meta.name + " (zero-deploy ready).", "ok");
  } catch (err) {
    setBanner("Failed to load CMS state: " + String(err.message || err), "bad");
  }
}

async function doPublish() {
  const reason = $("reason").value.trim();
  if (reason.length < 3) { setBanner("Audit reason (at least 3 characters) is required.", "bad"); return; }
  const slots = {};
  for (const ta of $("slots").querySelectorAll("textarea[data-slot]")) {
    slots[ta.dataset.slot] = ta.value;
  }
  try {
    const res = await fetch("/api/cms/publish", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ site: activeSite, reason, slots }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner("Publish refused (" + res.status + "): " + (body.errors ? body.errors.join("; ") : body.error), "bad");
      return;
    }
    $("reason").value = "";
    setBanner("Published rev " + body.revision.rev + " live (sha256 " + String(body.revision.sha256).slice(0, 16) + ").", "ok");
    await loadSite(activeSite);
  } catch (err) {
    setBanner("Publish error: " + String(err.message || err), "bad");
  }
}

async function doRollback(targetRev) {
  const reason = $("reason").value.trim() || ("Founder rollback to revision " + targetRev);
  try {
    const res = await fetch("/api/cms/rollback", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ site: activeSite, target_rev: targetRev, reason }),
    });
    const body = await res.json();
    if (!res.ok) {
      setBanner("Rollback refused (" + res.status + "): " + (body.errors ? body.errors.join("; ") : body.error), "bad");
      return;
    }
    setBanner("Rolled back to rev " + targetRev + " as new rev " + body.revision.rev + ".", "ok");
    await loadSite(activeSite);
  } catch (err) {
    setBanner("Rollback error: " + String(err.message || err), "bad");
  }
}

$("siteTabs").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-site]");
  if (b) loadSite(b.dataset.site);
});
$("reloadBtn").addEventListener("click", () => loadSite(activeSite));
$("publishBtn").addEventListener("click", doPublish);
$("resetDefaultsBtn").addEventListener("click", () => doRollback(0));
loadSite("meridian");
</script></body></html>`;
