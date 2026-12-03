// Falsifiers for the AEI-2400 Cloud Edge Voice-First Spatial Face (platform/estate-live-state/src/aei-page.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { AEI_PAGE } from "../src/aei-page.mjs";

test("AEI-2400 Face ships full-bleed 3D spatial universe, voice neural orb, 5D lenses, 9-subsystem fold, and 0-overlap solver", () => {
  for (const marker of [
    'id="universe"',
    'id="voiceOrb"',
    'id="voiceBtn"',
    'data-lens="universe"',
    'data-lens="flow5d"',
    'data-lens="capabilities"',
    'id="view-work5d"',
    'id="view-sessions"',
    'id="view-commerce"',
    'id="view-systems"',
    "resolveLabelOverlaps",
    "__AEI_LABEL_OVERLAPS__",
    "MERIDIAN ESTATE PULSE",
    "Start Live Session",
    "Steer agent mid-flight",
    'id="faceIdBtn"',
    "prefetchPasskeyChallenge",
    "/auth/passkey/challenge",
    "/auth/passkey/verify",
    "ch.rp_id",
    "ch.allow_credentials",
    "credentialId: bufToB64u(cred.rawId)",
    'href="/login"',
  ]) {
    assert.ok(AEI_PAGE.includes(marker), `missing AEI-2400 marker: ${marker}`);
  }
});

test("AEI-2400 Face enforces pure 7-bit ASCII, zero polling, zero loopback, and zero inline rgba/px-font-size", () => {
  const nonAscii = [...AEI_PAGE].findIndex((ch) => ch.charCodeAt(0) > 127);
  assert.equal(nonAscii, -1, `non-ASCII byte at index ${nonAscii}`);
  assert.doesNotMatch(AEI_PAGE, /setInterval\s*\(/);
  assert.doesNotMatch(AEI_PAGE, /127\.0\.0\.1|localhost|8799/);
  assert.doesNotMatch(AEI_PAGE, /rgba?\(/);
  assert.doesNotMatch(AEI_PAGE, /font-size\s*:\s*\d+px/);
});
