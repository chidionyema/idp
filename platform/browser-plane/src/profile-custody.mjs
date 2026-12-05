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
  requireThat(Array.isArray(allowedOrigins) && allowedOrigins.every(x=>typeof x==="string" && x.startsWith("https://")), "PROFILE_ORIGIN_POLICY_INVALID");
  const allowedHosts = new Set(allowedOrigins.map(o=>new URL(o).hostname));
  for (const c of s.cookies) {
    requireThat(c && typeof c.name==="string" && typeof c.value==="string" && typeof c.domain==="string" && typeof c.path==="string" && c.secure===true && c.path.startsWith("/"), "PROFILE_COOKIE_INVALID");
    // No parent-domain cookie widening. Cross-origin credentials need separate authorisation.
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
export async function encryptProfile(master,authority,profileId,state,allowedOrigins) {
  const aad=scopeOf(authority,profileId); validateState(state,allowedOrigins);
  const bytes=enc.encode(JSON.stringify(state));
  requireThat(bytes.byteLength<=MAX_PROFILE_BYTES,"PROFILE_TOO_LARGE");
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
  const key=await keyFor(master,salt,aad);
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode(aad)},key,bytes);
  return {version:1,salt:toHex(salt),iv:toHex(iv),ciphertext:toHex(new Uint8Array(ciphertext))};
}
export async function decryptProfile(master,authority,profileId,blob,allowedOrigins) {
  const aad=scopeOf(authority,profileId);
  requireThat(blob?.version===1 && blob.salt?.length===32 && blob.iv?.length===24
    && typeof blob.ciphertext==="string" && blob.ciphertext.length<=(MAX_PROFILE_BYTES+16)*2,"PROFILE_ENVELOPE_INVALID");
  const salt=fromHex(blob.salt),iv=fromHex(blob.iv),ct=fromHex(blob.ciphertext);
  const key=await keyFor(master,salt,aad);
  let state;
  try { state=JSON.parse(dec.decode(await crypto.subtle.decrypt({name:"AES-GCM",iv,additionalData:enc.encode(aad)},key,ct))); }
  catch { throw new Error("PROFILE_AUTHENTICATION_FAILED"); }
  validateState(state,allowedOrigins); return state;
}
