// founder-passkey -- the founder approves a guarded change with Face ID / Touch ID, from any device.
//
// WHY (2026-11-12, idp#8022). The founder's approval key was a file on one MacBook, readable by every
// agent running as the founder there and lost with the laptop. A passkey's private key never leaves
// the device's secure hardware, needs a biometric to sign, and syncs through iCloud Keychain.
//
// Unified RP ID (2026-12-03): all *.meridianlabs.cloud founder surfaces share rpId="meridianlabs.cloud"
// so a single Face ID passkey in iCloud Keychain covers live.meridianlabs.cloud, passkey.meridianlabs.cloud,
// and every future Meridian founder surface.
//
// This Worker holds NO authority. It serves the page that asks the founder's device to sign, and it
// relays the signed assertion back to the agent that asked. Every decision is made by
// bin/idp-passkey-verify against the public key committed on main; anything posted here that the
// founder's passkey did not sign simply fails verification. Registration is bound to a one-time
// nonce that only the founder's own bootstrap run knows, so nobody else can register a key.
//
// Routes:
//   GET  /                       the page (register: #register=<nonce>, approve: #p=<payload>)
//   GET  /healthz                "ok"
//   POST /registration/<nonce>   the new passkey's public key (SPKI, base64url) + credential id
//   GET  /registration/<nonce>   read it back (the bootstrap run polls this)
//   POST /approve/<challenge>    a signed assertion for that challenge (kept, up to 5, 1 day)
//   GET  /approve/<challenge>    every assertion posted for it; the verifier picks the valid one

const B64U = /^[A-Za-z0-9_-]{16,128}$/;
const TTL = 86400;
const SHARED_DOMAIN = 'meridianlabs.cloud';
const resolveRpId = (host) => {
  const h = String(host || '').toLowerCase();
  return h === SHARED_DOMAIN || h.endsWith('.' + SHARED_DOMAIN) ? SHARED_DOMAIN : h;
};

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="application-name" content="Meridian — Estate approval">
<title>Meridian — Approval</title>
<style>
:root{color-scheme:dark;--bg:#07080a;--bg2:#0e1014;--card:rgba(20,22,27,0.88);--fg:#f5f7fa;--mute:#949ba8;--ac:#f5f7fa;--ac-tx:#090a0c;--ok:#3ecf8e;--bad:#ff6b6b;--line:rgba(255,255,255,0.10);--glow:rgba(62,207,142,0.14)}
@media(prefers-color-scheme:light){:root{color-scheme:light;--bg:#f5f6f8;--bg2:#eef0f4;--card:rgba(255,255,255,0.92);--fg:#0b0d12;--mute:#5b6472;--ac:#0b0d12;--ac-tx:#ffffff;--ok:#0e8a52;--bad:#c62828;--line:rgba(15,23,42,0.10);--glow:rgba(14,138,82,0.10)}}
*{box-sizing:border-box}
body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:radial-gradient(640px 420px at 50% 0%,var(--glow),transparent 70%),linear-gradient(180deg,var(--bg),var(--bg2));color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:440px;background:var(--card);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border:1px solid var(--line);border-radius:24px;padding:32px 26px 26px;box-shadow:0 24px 64px rgba(0,0,0,0.34)}
.mark{display:flex;align-items:center;gap:10px;margin-bottom:14px}
.orb{width:10px;height:10px;border-radius:999px;background:var(--ok);box-shadow:0 0 0 4px var(--glow)}
.wm{font-size:12px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--mute)}
h1{font-size:24px;font-weight:650;letter-spacing:-0.025em;margin:0 0 10px}
dl{border:1px solid var(--line);border-radius:14px;padding:12px 16px;margin:14px 0}
dt{color:var(--mute);font-size:12px;margin-top:8px}dt:first-child{margin-top:0}dd{margin:2px 0 0;font-size:14px;word-break:break-all}
button{font:600 16px/1 inherit;width:100%;min-height:54px;border:0;border-radius:14px;background:var(--ac);color:var(--ac-tx);margin-top:16px;cursor:pointer}
button:disabled{opacity:.48}#s{margin:10px 0 0;color:var(--mute);font-size:14px}.ok{color:var(--ok);font-weight:600}.bad{color:var(--bad);font-weight:600}
</style></head><body><main id="m"><div class="mark"><span class="orb"></span><span class="wm">Meridian</span></div><h1>Founder Approval</h1><p id="s">Preparing Face ID…</p></main>
<script>
const $=s=>document.querySelector(s), s=$('#s');
const rpIdOf=h=>(h==='meridianlabs.cloud'||h.endsWith('.meridianlabs.cloud'))?'meridianlabs.cloud':h;
const RP_ID=rpIdOf(location.hostname);
const b64u={enc:b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,''),
 dec:t=>Uint8Array.from(atob(t.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((t.length+3)%4)),c=>c.charCodeAt(0))};
const say=(t,c)=>{s.textContent=t;s.className=c||''};
const h=new URLSearchParams(location.hash.slice(1));
function btn(label,fn){const b=document.createElement('button');b.textContent=label;b.onclick=async()=>{b.disabled=true;say('Confirm with Face ID…');try{await fn();b.remove()}catch(e){say('Not completed: '+e.message+'. Tap again to retry.','bad');b.disabled=false}};$('#m').appendChild(b)}
if(h.get('register')){
 const n=h.get('register');
 say('Enable one Face ID passkey across all Meridian surfaces. Syncs via iCloud Keychain.');
 btn('Enable Face ID',async()=>{
  const c=await navigator.credentials.create({publicKey:{rp:{name:'Meridian',id:RP_ID},
   user:{id:crypto.getRandomValues(new Uint8Array(16)),name:'founder@meridianlabs.cloud',displayName:'Founder'},
   challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],
   authenticatorSelection:{residentKey:'required',userVerification:'required'},attestation:'none'}});
  const spki=c.response.getPublicKey(); if(!spki) throw new Error('this browser did not return the public key');
  const r=await fetch('/registration/'+n,{method:'POST',body:JSON.stringify({credentialId:b64u.enc(c.rawId),publicKeySpki:b64u.enc(spki)})});
  if(!r.ok) throw new Error('relay answered '+r.status);
  say('Face ID enabled. Your estate finishes the rest.','ok')});
}else if(h.get('p')){
 const raw=b64u.dec(h.get('p')), lines=new TextDecoder().decode(raw).split('\\n');
 if(lines[0]!=='idp-founder-approval-v1'){say('This link is not a valid Meridian approval.','bad')}else{
  const dl=document.createElement('dl');[['Change',lines[4]],['Files',lines.slice(5).join(', ')],['Requested',lines[1]],['Base',lines[2].slice(0,12)],['Content',lines[3].slice(0,12)]]
   .forEach(([k,v])=>{const t=document.createElement('dt');t.textContent=k;const d=document.createElement('dd');d.textContent=v;dl.append(t,d)});
  $('#m').insertBefore(dl,s); say('Approving signs this exact change. Any edit voids it.');
  // idp#8025: Safari on iPhone requires credentials.get() synchronously inside the tap gesture.
  let ch=null;const ready=crypto.subtle.digest('SHA-256',raw).then(d=>{ch=d});
  btn('Approve with Face ID',async()=>{
   if(!ch){await ready;throw new Error('still preparing request — tap again')}
   const a=await navigator.credentials.get({publicKey:{challenge:ch,rpId:RP_ID,userVerification:'required',allowCredentials:[]}});
   const body={credentialId:b64u.enc(a.rawId),authenticatorData:b64u.enc(a.response.authenticatorData),clientDataJSON:b64u.enc(a.response.clientDataJSON),signature:b64u.enc(a.response.signature)};
   const r=await fetch('/approve/'+b64u.enc(ch),{method:'POST',body:JSON.stringify(body)});
   if(!r.ok) throw new Error('relay answered '+r.status);
   say('Approved. Meridian lands it from here.','ok')});
 }
}else{say('Nothing pending. Open an approval link from Meridian.')}
</script></body></html>`;

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function readBody(req, max = 8192) {
  const t = await req.text();
  if (t.length > max) throw new Error('too large');
  return JSON.parse(t);
}

const okB64u = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const [, head, arg] = url.pathname.split('/');
    if (req.method === 'GET' && url.pathname === '/') {
      return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
        'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' } });
    }
    if (url.pathname === '/healthz') return new Response('ok');
    if (!arg || !B64U.test(arg)) return json({ error: 'not found' }, 404);
    try {
      if (head === 'registration') {
        const k = 'reg:' + arg;
        if (req.method === 'GET') {
          const v = await env.APPROVALS.get(k);
          return v ? json({ ...JSON.parse(v), rp_id: resolveRpId(url.hostname), origin: url.origin }) : json({ pending: true }, 404);
        }
        if (req.method === 'POST') {
          if (await env.APPROVALS.get(k)) return json({ error: 'already registered' }, 409);
          const b = await readBody(req);
          if (!okB64u(b.credentialId, 512) || !okB64u(b.publicKeySpki, 512)) return json({ error: 'bad registration' }, 400);
          await env.APPROVALS.put(k, JSON.stringify({ credentialId: b.credentialId, publicKeySpki: b.publicKeySpki,
            at: new Date().toISOString() }), { expirationTtl: TTL });
          return json({ ok: true });
        }
      }
      if (head === 'approve') {
        const k = 'ap:' + arg;
        const list = JSON.parse((await env.APPROVALS.get(k)) || '[]');
        if (req.method === 'GET') return list.length ? json(list) : json({ pending: true }, 404);
        if (req.method === 'POST') {
          if (list.length >= 5) return json({ error: 'full' }, 429);
          const b = await readBody(req);
          if (!okB64u(b.authenticatorData, 2048) || !okB64u(b.clientDataJSON, 4096) || !okB64u(b.signature, 512))
            return json({ error: 'bad assertion' }, 400);
          const entry = { authenticatorData: b.authenticatorData, clientDataJSON: b.clientDataJSON, signature: b.signature };
          if (okB64u(b.credentialId, 512)) entry.credentialId = b.credentialId;
          list.push(entry);
          await env.APPROVALS.put(k, JSON.stringify(list), { expirationTtl: TTL });
          return json({ ok: true });
        }
      }
    } catch (e) {
      return json({ error: 'bad request' }, 400);
    }
    return json({ error: 'not found' }, 404);
  },
};
