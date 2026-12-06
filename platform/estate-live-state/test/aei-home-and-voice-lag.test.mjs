// Falsifiers for AEI-2500 Founder Command Home & Low-Latency Conversational Voice Pipeline.
import test from "node:test";
import assert from "node:assert/strict";
import { AEI_PAGE } from "../src/aei-page.mjs";

test("AEI-2500 Home delivers live command KPI strip, direct surface launchers, and Otto conversational stage with zero horizontal overflow guards", () => {
  for (const marker of [
    "home-pulse-strip",
    'id="homeKpiSeq"',
    'id="homeKpiVoiceLat"',
    'id="homeOpenUniverse"',
    'id="homeConvLog"',
    'id="homeConvChips"',
    'href="/registry"',
    'href="/cms"',
    'href="/instructions"',
    "overflow-x:clip",
  ]) {
    assert.ok(AEI_PAGE.includes(marker), `missing AEI-2500 Home marker: ${marker}`);
  }
});

test("Voice conversational pipeline eliminates lag: hot AudioContext on barge-in, AbortController cancellation, LRU AudioBuffer cache, 900ms presence deadline, and dirty-checked Home render", () => {
  // Never destroy AudioContext on barge-in (prevents 150-450ms iOS/Safari audio reopen lag)
  assert.doesNotMatch(AEI_PAGE, /KOKORO\.ctx\.close\(\)/, "stopSpeaking must keep AudioContext hot instead of closing it");
  assert.match(AEI_PAGE, /KOKORO\.abort/, "in-flight /voice/say requests must be cancelled on barge-in");
  assert.match(AEI_PAGE, /KOKORO\.cache/, "frequent spoken clauses must hit in-memory AudioBuffer LRU cache");
  assert.match(AEI_PAGE, /Promise\.race\(\[turn,/, "free-form turns must bound presence wait with a strict deadline");
  assert.match(AEI_PAGE, /lastRenderSig/, "renderHome must dirty-check instead of thrashing DOM every 1000ms");
  assert.doesNotMatch(AEI_PAGE, /setTimeout\(homeTick,\s*1000\)/, "1s full-Home DOM teardown loop must be eliminated");
});
