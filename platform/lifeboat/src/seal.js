// RETIRED 2026-11-30. This module used to sign the founder's X-Idp-Auth trailer with
// FOUNDER_SEAL_KEY_PEM for any caller holding FOUNDER_SEAL_TOKEN. The token lived in the vault entry
// otto-lifeboat, which every agent on the founder's login can read, so any agent could forge a
// founder seal. Founder, 2026-11-30: "the fact you have ability to is a security issue and should
// be closed now".
//
// It now holds no signer and reads no secret. /seal answers 410 (src/index.js), and every lifeboat
// deploy deletes both secrets from the Worker (bin/idp-otto-homes RETIRED_SECRETS). A founder seal
// is made only by the founder's own hardware: the passkey at passkey.<zone>, verified by
// bin/idp-passkey-verify.mjs (idp#8025). This file is kept, empty of authority, so an old import
// fails loudly instead of quietly re-creating the signer.

export const SEAL_RETIRED = Object.freeze({
  route: "/seal",
  status: 410,
  successor: "founder passkey approval (passkey.<zone>, bin/idp-passkey-verify.mjs, idp#8025)",
});
