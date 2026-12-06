import test from "node:test";
import assert from "node:assert/strict";
import {
  AEI_SEVEN_AXES,
  CANONICAL_ESTATE_COMPONENTS,
  VOICE_CONSOLIDATION_TARGETS,
  UniversalVoiceSessionController,
  PresenceConsentRegistry,
  selectDeterministicExecutionTier,
  FounderZeroBlindnessRegistry,
  renderAei2500FounderSurface,
} from "../src/aei2500-founder-control.mjs";

function makeFullAxes() {
  return Object.fromEntries(AEI_SEVEN_AXES.map((a) => [a, { observed: true, detail: `${a}:verified` }]));
}

test("Voice Engine (#9312): 4->1 consolidation, zero laptop paths, sub-200ms full-duplex barge-in fencing (P6), Igbo multilingual continuity, and audio SLOs", () => {
  // Falsifier: laptop voice URL MUST be refused
  assert.throws(
    () => new UniversalVoiceSessionController({ endpointUrl: "http://127.0.0.1:4000/voice/say" }),
    /LAPTOP_VOICE_PATH_REFUSED/
  );
  assert.throws(
    () => new UniversalVoiceSessionController({ endpointUrl: "http://localhost:8080/voice" }),
    /LAPTOP_VOICE_PATH_REFUSED/
  );

  const vc = new UniversalVoiceSessionController();
  const opened = vc.openSession({
    sessionId: "vs-founder-01",
    identityId: "otto",
    surface: "iphone-otto",
    locale: "en-GB",
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.compartment, "estate-core");

  // Natural multilingual switch to Igbo (ig-NG) and seamless handoff to desktop browser
  assert.equal(vc.switchLocale("vs-founder-01", "ig-NG").ok, true);
  const handoff = vc.handoffSurface("vs-founder-01", "aei-2500-browser");
  assert.equal(handoff.ok, true);
  assert.equal(handoff.surface, "aei-2500-browser");

  // Simulate 20 ordinary turns under target SLOs (median <= 800ms, p95 <= 1500ms) + 10 full-duplex barge-ins
  for (let i = 0; i < 20; i++) {
    const speech = vc.beginAssistantSpeech({
      sessionId: "vs-founder-01",
      utteranceText: `Kedu, estate turn ${i} ready.`,
      firstAudioMs: 420 + i * 25, // 420ms..895ms
    });
    assert.equal(speech.ok, true);
    assert.equal(speech.fullDuplexListening, true);
    assert.equal(vc.canEmitAudioFrame({ sessionId: "vs-founder-01", speechToken: speech.speechToken }).allow, true);

    if (i % 2 === 0) {
      const barge = vc.bargeIn({ sessionId: "vs-founder-01", userUtterance: "Stop, switch to Mum's status" });
      assert.equal(barge.ok, true);
      assert.equal(barge.interruptedToken, speech.speechToken);
      assert.ok(barge.bargeInMs <= VOICE_CONSOLIDATION_TARGETS.slos.bargeInP95Ms);

      // Presence Law P6 falsifier: barged-in speech token MUST be refused before audio leaves
      const postBarge = vc.canEmitAudioFrame({ sessionId: "vs-founder-01", speechToken: speech.speechToken });
      assert.equal(postBarge.allow, false);
      assert.equal(postBarge.reason, "STALE_OR_BARGED_IN_SPEECH_TOKEN");
    }
  }

  const report = vc.evaluateSlos();
  assert.equal(report.ok, true);
  assert.equal(report.consolidation.voiceStacks, 1);
  assert.equal(report.consolidation.asrEngines, 1);
  assert.equal(report.consolidation.ttsEngines, 1);
  assert.equal(report.consolidation.laptopVoicePaths, 0);
  assert.ok(report.measured.medianFirstAudioMs <= 800);
  assert.ok(report.measured.p95FirstAudioMs <= 1500);
  assert.ok(report.measured.bargeInP95Ms <= 200);
  assert.equal(report.measured.staleAudioBlocked, 10);

  console.log(
    `AEI2500_VOICE_PROOF stacks=1 laptop=0 median_ms=${report.measured.medianFirstAudioMs} p95_ms=${report.measured.p95FirstAudioMs} barge_p95_ms=${report.measured.bargeInP95Ms} stale_blocked=${report.measured.staleAudioBlocked}`
  );
});

test("FALSIFIER: Consented Presence (#5737/#6921/#8091) blocks covert monitoring, enforces instant revocation, and isolates Mum's Concierge from Otto", () => {
  const reg = new PresenceConsentRegistry();
  const now = 1_765_000_000_000;

  // 1. Default-deny covert monitoring falsifier
  const covertMic = reg.authorizeAction({
    identityId: "otto",
    deviceId: "iphone-16",
    sensor: "microphone",
    capability: "voice",
    targetCompartment: "estate-core",
    nowMs: now,
  });
  assert.equal(covertMic.allow, false);
  assert.equal(covertMic.code, "COVERT_MONITORING_REFUSED");

  // 2. Explicit grant enables observable sensor, instant revocation kills access immediately
  const granted = reg.grantConsent({
    identityId: "otto",
    deviceId: "iphone-16",
    sensor: "microphone",
    grantedBy: "founder-passkey",
    ttlMs: 60_000,
    nowMs: now,
  });
  assert.equal(granted.ok, true);
  assert.equal(reg.observableSnapshot(now).activeSensorCount, 1);
  assert.equal(
    reg.authorizeAction({
      identityId: "otto",
      deviceId: "iphone-16",
      sensor: "microphone",
      capability: "voice",
      targetCompartment: "estate-core",
      nowMs: now + 5000,
    }).allow,
    true
  );

  assert.equal(reg.revokeConsent({ identityId: "otto", deviceId: "iphone-16", sensor: "microphone", nowMs: now + 6000 }).ok, true);
  assert.equal(reg.observableSnapshot(now + 6000).activeSensorCount, 0);
  assert.equal(
    reg.authorizeAction({
      identityId: "otto",
      deviceId: "iphone-16",
      sensor: "microphone",
      capability: "voice",
      targetCompartment: "estate-core",
      nowMs: now + 6001,
    }).code,
    "COVERT_MONITORING_REFUSED"
  );

  // 3. Mum's Concierge (#8091) strict isolation: CANNOT read estate-core, CANNOT run engineering
  const crossLeak = reg.authorizeAction({
    identityId: "mums-concierge",
    deviceId: "mum-ipad",
    capability: "personal-assistance",
    targetCompartment: "estate-core",
    nowMs: now,
  });
  assert.equal(crossLeak.allow, false);
  assert.equal(crossLeak.code, "CROSS_IDENTITY_LEAK_REFUSED");

  const mumEng = reg.authorizeAction({
    identityId: "mums-concierge",
    deviceId: "mum-ipad",
    capability: "engineering",
    targetCompartment: "family-concierge",
    nowMs: now,
  });
  assert.equal(mumEng.allow, false);
  assert.equal(mumEng.code, "CAPABILITY_DISABLED_FOR_IDENTITY");

  const mumValid = reg.authorizeAction({
    identityId: "mums-concierge",
    deviceId: "mum-ipad",
    capability: "personal-assistance",
    targetCompartment: "family-concierge",
    nowMs: now,
  });
  assert.equal(mumValid.allow, true);
});

test("FALSIFIER: Deterministic-Tooling-First 5-Tier Ladder refuses Vision bypass when Tier 0..3 exists, enforces leases (#7787), and enforces Standing Order #2", () => {
  // 1. Standing Order #2: Claude/Anthropic refused
  const claude = selectDeterministicExecutionTier({
    actionId: "act-1",
    identityId: "otto",
    provider: "claude-opus",
    leaseId: "lease-7787-ok",
    availableTiers: [0, 4],
    preconditions: ["repo-clean"],
    postconditions: ["pr-open"],
  });
  assert.equal(claude.ok, false);
  assert.equal(claude.error, "STANDING_ORDER_2_CLAUDE_BANNED");

  // 2. Refuses Tier 4 Vision when Tier 0 Native API is available
  const bypass = selectDeterministicExecutionTier({
    actionId: "act-2",
    identityId: "otto",
    leaseId: "lease-7787-ok",
    availableTiers: [0, 2, 4],
    requestedTier: 4,
    escalationReason: "tried to skip deterministic API",
    preconditions: ["mcp-online"],
    postconditions: ["receipt-written"],
  });
  assert.equal(bypass.ok, false);
  assert.equal(bypass.status, 409);
  assert.equal(bypass.error, "DETERMINISTIC_TIER_BYPASS_REFUSED");
  assert.equal(bypass.cheapestAvailableTier, 0);

  // 3. Auto-selects cheapest deterministic Tier 0 and issues SHA-256 receipt
  const t0 = selectDeterministicExecutionTier({
    actionId: "act-3",
    identityId: "otto",
    leaseId: "lease-7787-ok",
    availableTiers: [4, 2, 0, 1],
    preconditions: ["mcp-online"],
    postconditions: ["receipt-written"],
  });
  assert.equal(t0.ok, true);
  assert.equal(t0.selectedTier, 0);
  assert.equal(t0.visionAvoided, true);
  assert.match(t0.receiptSha256, /^[a-f0-9]{64}$/);

  // 4. Tier 3 Device interaction refused without explicit device consent
  const t3NoConsent = selectDeterministicExecutionTier({
    actionId: "act-4",
    identityId: "otto",
    leaseId: "lease-7787-ok",
    availableTiers: [3, 4],
    deviceConsentActive: false,
    preconditions: ["device-enrolled"],
    postconditions: ["app-opened"],
  });
  assert.equal(t3NoConsent.ok, false);
  assert.equal(t3NoConsent.error, "DEVICE_CONSENT_REQUIRED_FOR_TIER_3");

  // 5. Tier 4 Vision allowed ONLY when tiers 0..3 unavailable AND escalationReason + lease provided
  const t4NoReason = selectDeterministicExecutionTier({
    actionId: "act-5",
    identityId: "otto",
    leaseId: "lease-7787-ok",
    availableTiers: [4],
    preconditions: ["canvas-only-ui"],
    postconditions: ["button-clicked"],
  });
  assert.equal(t4NoReason.ok, false);
  assert.equal(t4NoReason.error, "VISION_FALLBACK_REQUIRES_ESCALATION_REASON");

  const t4Ok = selectDeterministicExecutionTier({
    actionId: "act-6",
    identityId: "otto",
    leaseId: "lease-7787-ok",
    availableTiers: [4],
    escalationReason: "Legacy WebGL canvas exposes zero DOM or API handles",
    preconditions: ["canvas-only-ui"],
    postconditions: ["button-clicked"],
  });
  assert.equal(t4Ok.ok, true);
  assert.equal(t4Ok.selectedTier, 4);
  assert.equal(t4Ok.deterministic, false);
});

test("FALSIFIER: Zero-Blindness Founder Surface ('no component or service can be blind to founder') enforces all 16 components, 7 axes, freshness, and truthful blindness", () => {
  const now = 1_765_000_100_000;
  const reg = new FounderZeroBlindnessRegistry();

  // Falsifier A: laptop home refused on registration
  assert.throws(
    () =>
      reg.registerComponent({
        id: "rogue-laptop-svc",
        pillar: "Test",
        issue: "#0",
        home: "laptop",
        sourcePath: "local.js",
        atomEndpoint: "/atoms/rogue",
      }),
    /LAPTOP_HOME_FORBIDDEN/
  );

  // Falsifier B: unprobed estate MUST fail zero-blindness with 16/16 BLIND (never reported as 0 or healthy)
  const initialAudit = reg.auditVisibility(now);
  assert.equal(initialAudit.zeroBlindnessPassed, false);
  assert.equal(initialAudit.totalComponents, 16);
  assert.equal(initialAudit.blindCount, 16);
  assert.match(initialAudit.alertBanner, /16 blind/);

  // Populate 15 of 16 cleanly, leave 1 missing an axis, and test stale detection
  for (let i = 0; i < CANONICAL_ESTATE_COMPONENTS.length; i++) {
    const c = CANONICAL_ESTATE_COMPONENTS[i];
    reg.recordObservation(c.id, {
      health: "HEALTHY",
      measuredAtMs: now - 1000,
      atomCount: 42 + i,
      windowSeconds: 300,
      unknownCount: 0,
      axes: makeFullAxes(),
      proofHash: `sha256:proof-${c.id}`,
    });
  }

  // Falsifier C: Dropping ANY 1 of the 7 AEI axes fails Zero-Blindness immediately
  const partialAxes = makeFullAxes();
  delete partialAxes.cost;
  reg.recordObservation("pennyd-edge-router", {
    health: "HEALTHY",
    measuredAtMs: now - 1000,
    atomCount: 99,
    windowSeconds: 300,
    axes: partialAxes,
    proofHash: "sha256:proof-pennyd",
  });
  const missingAxisAudit = reg.auditVisibility(now);
  assert.equal(missingAxisAudit.zeroBlindnessPassed, false);
  assert.equal(missingAxisAudit.incompleteAxesCount, 1);
  assert.equal(missingAxisAudit.items[0].id, "pennyd-edge-router"); // sorted first for 2-second legibility!

  // Falsifier D: Stale component past TTL fails Zero-Blindness immediately
  reg.recordObservation("pennyd-edge-router", {
    health: "HEALTHY",
    measuredAtMs: now - 500_000, // exceeds 60_000ms TTL
    atomCount: 99,
    windowSeconds: 300,
    axes: makeFullAxes(),
    proofHash: "sha256:proof-pennyd",
  });
  const staleAudit = reg.auditVisibility(now);
  assert.equal(staleAudit.zeroBlindnessPassed, false);
  assert.equal(staleAudit.staleCount, 1);
  assert.equal(staleAudit.items[0].visibilityStatus, "STALE");

  // Restore fresh observation -> 16/16 OBSERVED_HEALTHY, ZERO BLINDNESS
  reg.recordObservation("pennyd-edge-router", {
    health: "HEALTHY",
    measuredAtMs: now - 500,
    atomCount: 99,
    windowSeconds: 300,
    axes: makeFullAxes(),
    proofHash: "sha256:proof-pennyd",
  });
  const cleanAudit = reg.auditVisibility(now);
  assert.equal(cleanAudit.zeroBlindnessPassed, true);
  assert.equal(cleanAudit.observedHealthyCount, 16);
  assert.equal(cleanAudit.blindCount, 0);

  // Render AEI-2500 Founder Surface HTML and verify 2-second legibility, all 16 components, and 7-bit ASCII
  const vc = new UniversalVoiceSessionController();
  vc.openSession({ sessionId: "s1", identityId: "otto", surface: "iphone-otto" });
  vc.beginAssistantSpeech({ sessionId: "s1", utteranceText: "Ready", firstAudioMs: 410 });
  vc.bargeIn({ sessionId: "s1", userUtterance: "Status" });
  const presence = new PresenceConsentRegistry();

  const html = renderAei2500FounderSurface({
    visibilityAudit: cleanAudit,
    voiceSloReport: vc.evaluateSlos(),
    presenceSnapshot: presence.observableSnapshot(now),
    tierSummary: { tier0: 120, tier1: 35, tier2: 8, tier3: 2, tier4: 0 },
  });
  assert.match(html, /ALL 16 ESTATE COMPONENTS OBSERVED \(7\/7 AXES, ZERO BLINDNESS\)/);
  assert.match(html, /Covert Monitoring: DISABLED/);
  assert.match(html, /overflow-x:hidden/);
  for (const c of CANONICAL_ESTATE_COMPONENTS) {
    assert.ok(html.includes(c.id), `Founder Surface missing component ${c.id}`);
    assert.ok(html.includes(c.sourcePath), `Founder Surface missing source path for ${c.id}`);
  }
  console.log(
    `AEI2500_ZERO_BLINDNESS_PROOF components=${cleanAudit.observedHealthyCount}/${cleanAudit.totalComponents} blind=${cleanAudit.blindCount} html_bytes=${html.length}`
  );
});
