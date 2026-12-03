// A real P-256 founder passkey for tests: enrolled credential + WebAuthn assertions (idp#9141).
import { b64uEncode } from "../src/passkey-auth.mjs";
import { sealChallenge } from "../src/seal-founder.mjs";

function p1363ToDer(sig64) {
  const encodeInt = (bytes) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0x00) i++;
    let slice = bytes.subarray(i);
    if (slice[0] & 0x80) {
      const prefixed = new Uint8Array(slice.length + 1);
      prefixed[0] = 0x00;
      prefixed.set(slice, 1);
      slice = prefixed;
    }
    return new Uint8Array([0x02, slice.length, ...slice]);
  };
  const r = encodeInt(sig64.subarray(0, 32));
  const s = encodeInt(sig64.subarray(32, 64));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

export async function makeFounder({ rpId = "meridianlabs.cloud", origin = "https://live.meridianlabs.cloud" } = {}) {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
  const credentialId = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
  const credential = { credentialId, publicKeySpki: b64uEncode(spki), rpId, signCount: 0 };
  let count = 0;
  async function sign(challenge, { flags = 0x05, tamper = false } = {}) {
    const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)));
    const authData = new Uint8Array(37);
    authData.set(rpHash, 0);
    authData[32] = flags;
    count += 1;
    authData[36] = count;
    const client = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
    const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", client));
    const signed = new Uint8Array(authData.length + clientHash.length);
    signed.set(authData, 0);
    signed.set(clientHash, authData.length);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, signed));
    if (tamper) raw[0] ^= 0xff;
    return {
      challenge,
      credentialId,
      authenticatorData: b64uEncode(authData),
      clientDataJSON: b64uEncode(client),
      signature: b64uEncode(p1363ToDer(raw)),
    };
  }
  return { credential, sign, seal: async (manifest, opts) => sign(await sealChallenge(manifest), opts) };
}

/** A LIVE_STATE stub that knows the enrolled credentials. */
export function liveStateWith(credentials) {
  return {
    idFromName: (n) => n,
    get: () => ({
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/passkey/credentials") return Response.json({ credentials });
        return new Response("{}", { status: 200 });
      },
    }),
  };
}
