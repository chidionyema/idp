// Native WebAuthn (Face ID / Touch ID Passkey) cryptographic verification for Cloudflare Edge.
// Pure WebCrypto (zero Node-only imports): runs identically on Cloudflare Workers and Node 20+.
// Matches the estate's canonical ES256 (P-256) passkey protocol from platform/founder-passkey/worker.js
// and bin/idp-passkey-verify.mjs.

const B64U_RE = /^[A-Za-z0-9_-]+$/;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes, single-use
export const MAX_PASSKEYS = 10;

export function b64uEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64uDecode(str, maxBytes = 8192) {
  if (typeof str !== "string" || str.length === 0 || !B64U_RE.test(str) || str.length % 4 === 1) {
    throw new Error("malformed base64url");
  }
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(padded);
  if (bin.length > maxBytes) throw new Error("base64url exceeds max length");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  if (b64uEncode(out) !== str) throw new Error("noncanonical base64url");
  return out;
}

export function equalBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function mintChallenge() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return b64uEncode(buf);
}

/**
 * Convert an ASN.1 DER ECDSA signature (as returned by WebAuthn authenticators) into the
 * 64-byte raw IEEE P1363 (r || s) format required by WebCrypto ECDSA P-256 verification.
 * Strictly rejects trailing bytes, invalid tags, negative integers, or oversized components.
 */
export function derToP1363(der) {
  if (!(der instanceof Uint8Array) || der.length < 8 || der[0] !== 0x30) {
    throw new Error("invalid DER ECDSA sequence");
  }
  let pos = 1;
  let seqLen = der[pos++];
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes !== 1 || pos >= der.length) throw new Error("invalid DER length");
    seqLen = der[pos++];
  }
  if (pos + seqLen !== der.length) throw new Error("DER length mismatch");

  const readInt32 = () => {
    if (pos + 2 > der.length || der[pos++] !== 0x02) throw new Error("expected DER INTEGER");
    let len = der[pos++];
    if (len === 0 || pos + len > der.length) throw new Error("invalid DER INTEGER length");
    if (der[pos] & 0x80) throw new Error("negative DER INTEGER");
    let slice = der.subarray(pos, pos + len);
    pos += len;
    if (slice.length > 1 && slice[0] === 0x00) {
      if ((slice[1] & 0x80) === 0) throw new Error("non-minimal DER INTEGER padding");
      slice = slice.subarray(1);
    }
    if (slice.length > 32) throw new Error("ECDSA component exceeds 32 bytes");
    const padded = new Uint8Array(32);
    padded.set(slice, 32 - slice.length);
    return padded;
  };

  const r = readInt32();
  const s = readInt32();
  if (pos !== der.length) throw new Error("trailing bytes in DER signature");
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s, 32);
  return out;
}

/** Import and validate a base64url-encoded DER SPKI ECDSA P-256 public key. */
export async function importP256Spki(spkiB64u) {
  const der = b64uDecode(spkiB64u, 2048);
  if (der.length < 64) throw new Error("SPKI public key too short");
  return crypto.subtle.importKey(
    "spki",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

/**
 * Cryptographically verify a WebAuthn assertion (Face ID / Touch ID) against an enrolled founder
 * passkey and an atomically consumed single-use challenge. Fails closed on every invariant.
 */
export async function verifyPasskeyAssertion({
  credential,
  assertion,
  expectedChallenge,
  expectedRpId,
  expectedOrigin,
}) {
  try {
    if (!credential || typeof credential !== "object") return { ok: false, error: "credential not enrolled" };
    if (!assertion || typeof assertion !== "object") return { ok: false, error: "missing assertion" };

    const expectedCredId = b64uDecode(credential.credentialId, 512);
    const givenCredId = b64uDecode(assertion.credentialId, 512);
    if (!equalBytes(expectedCredId, givenCredId)) return { ok: false, error: "credential mismatch" };

    const authData = b64uDecode(assertion.authenticatorData, 4096);
    const clientBytes = b64uDecode(assertion.clientDataJSON, 8192);
    const sigDer = b64uDecode(assertion.signature, 512);
    if (authData.length < 37) return { ok: false, error: "short authenticatorData" };

    // 1. RP ID hash check (constant-time)
    const expectedRpHash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(expectedRpId)),
    );
    if (!equalBytes(authData.subarray(0, 32), expectedRpHash)) {
      return { ok: false, error: "RP ID hash mismatch" };
    }

    // 2. Biometric User Presence (UP 0x01) AND User Verification (UV 0x04) mandatory
    const flags = authData[32];
    if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
      return { ok: false, error: "user presence and Face ID / Touch ID verification required" };
    }
    if ((flags & 0x40) !== 0) {
      return { ok: false, error: "unexpected attested credential data in login assertion" };
    }

    // 3. Monotonic signCount check (detect cloned authenticators when non-zero)
    const signCount =
      ((authData[33] << 24) >>> 0) | (authData[34] << 16) | (authData[35] << 8) | authData[36];
    const prevCount = Number(credential.signCount ?? 0);
    if (prevCount > 0 && signCount > 0 && signCount <= prevCount) {
      return { ok: false, error: "authenticator signCount did not advance" };
    }

    // 4. clientDataJSON strict ceremony, challenge, and origin checks
    let client;
    try {
      client = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientBytes));
    } catch {
      return { ok: false, error: "unreadable clientDataJSON" };
    }
    if (!client || typeof client !== "object" || Array.isArray(client)) {
      return { ok: false, error: "invalid clientDataJSON object" };
    }
    if (client.type !== "webauthn.get") return { ok: false, error: "invalid WebAuthn type" };
    if (client.origin !== expectedOrigin || client.crossOrigin === true || client.topOrigin) {
      return { ok: false, error: "origin mismatch" };
    }
    const givenChallenge = b64uDecode(client.challenge, 128);
    const wantedChallenge = b64uDecode(expectedChallenge, 128);
    if (!equalBytes(givenChallenge, wantedChallenge)) {
      return { ok: false, error: "challenge mismatch" };
    }

    // 5. Verify ECDSA P-256 SHA-256 signature over (authenticatorData || SHA-256(clientDataJSON))
    const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientBytes));
    const signedData = new Uint8Array(authData.length + clientHash.length);
    signedData.set(authData, 0);
    signedData.set(clientHash, authData.length);

    const publicKey = await importP256Spki(credential.publicKeySpki);
    const p1363 = derToP1363(sigDer);
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      p1363,
      signedData,
    );
    if (!valid) return { ok: false, error: "invalid WebAuthn signature" };

    return { ok: true, signCount };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "verification failed" };
  }
}
