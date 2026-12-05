export interface WebAuthnAssertionPayload {
  credentialId: string;
  authenticatorDataB64Url: string;
  clientDataJsonB64Url: string;
  signatureB64Url: string;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(input: string): Uint8Array {
  if (!/^[A-Za-z0-9\-_]+$/.test(input)) {
    throw new Error("MALFORMED_BASE64URL");
  }
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(buf);
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const raw = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await sha256Bytes(raw);
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function derToP1363(der: Uint8Array): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30) throw new Error("DER_SEQ_INVALID");
  const seqLen = der[1];
  if (seqLen > 0x7f || seqLen + 2 !== der.length) throw new Error("DER_LEN_MISMATCH");
  if (der[2] !== 0x02) throw new Error("DER_R_TAG_MISSING");
  const rLen = der[3];
  if (rLen === 0 || rLen > 33 || 4 + rLen >= der.length) throw new Error("DER_R_LEN_INVALID");
  const rRaw = der.slice(4, 4 + rLen);
  if (rLen === 33 && rRaw[0] !== 0x00) throw new Error("DER_R_PAD_INVALID");
  const sOffset = 4 + rLen;
  if (der[sOffset] !== 0x02) throw new Error("DER_S_TAG_MISSING");
  const sLen = der[sOffset + 1];
  if (sLen === 0 || sLen > 33 || sOffset + 2 + sLen !== der.length) throw new Error("DER_S_LEN_INVALID");
  const sRaw = der.slice(sOffset + 2, sOffset + 2 + sLen);
  if (sLen === 33 && sRaw[0] !== 0x00) throw new Error("DER_S_PAD_INVALID");
  const out = new Uint8Array(64);
  const rClean = rRaw.length === 33 ? rRaw.slice(1) : rRaw;
  const sClean = sRaw.length === 33 ? sRaw.slice(1) : sRaw;
  out.set(rClean, 32 - rClean.length);
  out.set(sClean, 64 - sClean.length);
  return out;
}

export async function verifyWebAuthnPasskeyAssertion(params: {
  assertion: WebAuthnAssertionPayload;
  publicKeyJwkJson: string;
  expectedRpId: string;
  expectedOrigin: string | string[];
  expectedChallengeB64Url: string;
  storedSignCount: number;
  allowZeroCounter?: boolean;
}): Promise<{ verified: true; newSignCount: number }> {
  const authData = fromBase64Url(params.assertion.authenticatorDataB64Url);
  if (authData.length < 37) throw new Error("AUTH_DATA_TOO_SHORT");
  const expectedRpHash = await sha256Bytes(new TextEncoder().encode(params.expectedRpId));
  if (!constantTimeEqual(authData.slice(0, 32), expectedRpHash)) {
    throw new Error("RP_ID_HASH_MISMATCH");
  }
  const flags = authData[32];
  const up = (flags & 0x01) !== 0;
  const uv = (flags & 0x04) !== 0;
  if (!up || !uv) throw new Error("BIOMETRIC_UV_REQUIRED");

  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const newSignCount = view.getUint32(33, false);
  if (newSignCount <= params.storedSignCount && !(params.allowZeroCounter === true && newSignCount === 0 && params.storedSignCount === 0)) throw new Error("SIGN_COUNT_REPLAY");

  const clientDataBytes = fromBase64Url(params.assertion.clientDataJsonB64Url);
  const clientData = JSON.parse(new TextDecoder().decode(clientDataBytes)) as {
    type?: string;
    challenge?: string;
    origin?: string;
  };
  if (clientData.type !== "webauthn.get") throw new Error("CLIENT_DATA_TYPE_INVALID");
  const origins = Array.isArray(params.expectedOrigin) ? params.expectedOrigin : [params.expectedOrigin];
  if (!origins.includes(clientData.origin)) throw new Error("ORIGIN_MISMATCH");
  if (clientData.challenge !== params.expectedChallengeB64Url) throw new Error("CHALLENGE_MISMATCH");

  const publicKey = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(params.publicKeyJwkJson) as JsonWebKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  const clientDataHash = await sha256Bytes(clientDataBytes);
  const signedPayload = new Uint8Array(authData.length + clientDataHash.length);
  signedPayload.set(authData, 0);
  signedPayload.set(clientDataHash, authData.length);

  const p1363 = derToP1363(fromBase64Url(params.assertion.signatureB64Url));
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    p1363,
    signedPayload
  );
  if (!valid) throw new Error("ECDSA_SIGNATURE_INVALID");
  return { verified: true, newSignCount };
}

export async function signReceiptEs256(
  privateJwkJson: string,
  canonicalPayload: string
): Promise<{ receiptHashSha256: string; signatureB64Url: string }> {
  const bytes = new TextEncoder().encode(canonicalPayload);
  const receiptHashSha256 = await sha256Hex(bytes);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(privateJwkJson) as JsonWebKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, bytes);
  return { receiptHashSha256, signatureB64Url: toBase64Url(new Uint8Array(sig)) };
}
