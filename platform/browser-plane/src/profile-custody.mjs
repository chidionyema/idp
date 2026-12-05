// Encrypted browser profile custody; transport and storage authority are server-owned.
const id = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(v);
const ns = v => typeof v === "string" && /^(spine|venture|sanctum):[A-Za-z0-9_-]{1,96}$/.test(v);
function requireThat(ok,code) { if (!ok) throw new Error(code); }
const enc = new TextEncoder(), dec = new TextDecoder("utf-8",{fatal:true});
const MAX_PROFILE_BYTES = 256*1024;
function scopeOf(a, p) {
  requireThat(a && id(a.principalId) && id(a.tenantId) && ns(a.namespace) && id(p), "PROFILE_SCOPE_INVALID");
  return JSON.stringify(["browser-profile-v1",a.tenantId,a.namespace,a.principalId,p]);
}
function toHex(bytes) { return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join(""); }
function fromHex(s) {
  requireThat(typeof s === "string" && s.length%2===0 && /^[0-9a-f]+$/.test(s), "PROFILE_ENCODING_INVALID");
  return Uint8Array.from(s.match(/../g),h=>parseInt(h,16));
}
function validateState(s,allowedOrigins) {
  requireThat(s && Array.isArray(s.cookies) && s.cookies.length<=128 && Array.isArray(s.origins) && s.origins.length<=16, "PROFILE_SCHEMA_INVALID");
  requireThat(Array.isArray(allowedOrigins) && allowedOrigins.every(x=>{try{const u=new URL(x); return u.protocol==="https:" && u.origin===x && !u.port && !u.username && !u.password && /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(u.hostname) && !/(?:^|\.)(?:local|internal|localhost|tinyfish\.ai)$/.test(u.hostname);}catch{return false;}}), "PROFILE_ORIGIN_POLICY_INVALID");
  const allowedHosts = new Set(allowedOrigins.map(o=>new URL(o).hostname));
  for (const c of s.cookies) {
    requireThat(c && typeof c.name==="string" && typeof c.value==="string" && typeof c.domain==="string" && typeof c.path==="string" && c.secure===true && c.path.startsWith("/"), "PROFILE_COOKIE_INVALID");
    // Host-only import via URL is required; this module does not actuate a browser.
    requireThat(!c.domain.startsWith(".") && allowedHosts.has(c.domain.toLowerCase()), "PROFILE_COOKIE_DOMAIN_DENIED");
  }
  for (const o of s.origins) {
    requireThat(o && allowedOrigins.includes(o.origin) && Array.isArray(o.localStorage) && o.localStorage.length<=256, "PROFILE_STORAGE_ORIGIN_DENIED");
    for(const v of o.localStorage) requireThat(typeof v.name==="string" && typeof v.value==="string","PROFILE_STORAGE_INVALID");
  }
}
async function keyFor(master,salt,aad) {
  requireThat(master instanceof Uint8Array && master.byteLength===32,"PROFILE_KEK_INVALID");
  const k=await crypto.subtle.importKey("raw",master,"HKDF",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt,info:enc.encode(aad)},k,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
export async function encryptProfile(master,authority,profileId,state,allowedOrigins,revision=0) {
  requireThat(Number.isSafeInteger(revision)&&revision>=0,"PROFILE_REVISION_INVALID");
  const aad=JSON.stringify([scopeOf(authority,profileId),revision]); validateState(state,allowedOrigins);
  const bytes=enc.encode(JSON.stringify(state));
  requireThat(bytes.byteLength<=MAX_PROFILE_BYTES,"PROFILE_TOO_LARGE");
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
  const key=await keyFor(master,salt,aad);
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode(aad)},key,bytes);
  return {version:1,salt:toHex(salt),iv:toHex(iv),ciphertext:toHex(new Uint8Array(ciphertext))};
}
export async function decryptProfile(master,authority,profileId,blob,allowedOrigins,revision=0) {
  requireThat(Number.isSafeInteger(revision)&&revision>=0,"PROFILE_REVISION_INVALID");
  const aad=JSON.stringify([scopeOf(authority,profileId),revision]);
  requireThat(blob?.version===1 && blob.salt?.length===32 && blob.iv?.length===24
    && typeof blob.ciphertext==="string" && blob.ciphertext.length<=(MAX_PROFILE_BYTES+16)*2,"PROFILE_ENVELOPE_INVALID");
  const salt=fromHex(blob.salt),iv=fromHex(blob.iv),ct=fromHex(blob.ciphertext);
  const key=await keyFor(master,salt,aad);
  let state;
  try { state=JSON.parse(dec.decode(await crypto.subtle.decrypt({name:"AES-GCM",iv,additionalData:enc.encode(aad)},key,ct))); }
  catch { throw new Error("PROFILE_AUTHENTICATION_FAILED"); }
  validateState(state,allowedOrigins); return state;
}

// D1 is the Browser Plane's existing store. No additional service or database.
// Call only after fresh Solomon authority and origin-policy resolution. Restore
// must recheck revocation at the effect boundary; decrypted state never goes to models.
export function profileRepository(db, master) {
  const table = "browser_profiles_v1";
  return {
    async save(a, profileId, expectedRevision, state, allowedOrigins) {
      const scope=scopeOf(a,profileId);
      requireThat(Number.isSafeInteger(expectedRevision)&&expectedRevision>=0&&expectedRevision<Number.MAX_SAFE_INTEGER,"PROFILE_REVISION_INVALID");
      const revision=expectedRevision+1;
      const sealed=await encryptProfile(master,a,profileId,state,allowedOrigins,revision);
      const json=JSON.stringify(sealed);
      const result=expectedRevision===0
        ? await db.prepare(`INSERT OR IGNORE INTO ${table} (scope_key,revision,status,envelope_json) VALUES (?,1,'ACTIVE',?)`).bind(scope,json).run()
        : await db.prepare(`UPDATE ${table} SET revision=?,envelope_json=? WHERE scope_key=? AND revision=? AND status='ACTIVE'`).bind(revision,json,scope,expectedRevision).run();
      requireThat(result.meta.changes===1,"PROFILE_CAS_OR_REVOKED");
      return {revision};
    },
    async load(a,profileId,allowedOrigins) {
      const scope=scopeOf(a,profileId);
      const row=await db.prepare(`SELECT revision,status,envelope_json FROM ${table} WHERE scope_key=?`).bind(scope).first();
      requireThat(row?.status==="ACTIVE" && row.envelope_json,"PROFILE_UNAVAILABLE");
      const state=await decryptProfile(master,a,profileId,JSON.parse(row.envelope_json),allowedOrigins,row.revision);
      return {revision:row.revision,state};
    },
    async revoke(a,profileId,expectedRevision) {
      const scope=scopeOf(a,profileId);
      requireThat(Number.isSafeInteger(expectedRevision)&&expectedRevision>0&&expectedRevision<Number.MAX_SAFE_INTEGER,"PROFILE_REVISION_INVALID");
      const result=await db.prepare(`UPDATE ${table} SET revision=revision+1,status='REVOKED',envelope_json=NULL WHERE scope_key=? AND revision=? AND status='ACTIVE'`).bind(scope,expectedRevision).run();
      requireThat(result.meta.changes===1,"PROFILE_CAS_OR_REVOKED");
      return {revision:expectedRevision+1};
    },
  };
}
