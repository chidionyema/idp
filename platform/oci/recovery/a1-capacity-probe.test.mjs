import test from "node:test";
import assert from "node:assert/strict";
import { buildCapacityReport, validateAlwaysFreeShape } from "./a1-capacity-probe.mjs";

test("validateAlwaysFreeShape refuses paid shapes above 4 OCPU / 24 GB", () => {
  assert.doesNotThrow(() => validateAlwaysFreeShape({ ocpus: 4, memoryGb: 24 }));
  assert.throws(() => validateAlwaysFreeShape({ ocpus: 5, memoryGb: 24 }), /REFUSED_SPEND_CAP/);
  assert.throws(() => validateAlwaysFreeShape({ ocpus: 2, memoryGb: 32 }), /REFUSED_SPEND_CAP/);
  assert.throws(() => validateAlwaysFreeShape({ ocpus: 0, memoryGb: 12 }), /REFUSED_SPEND_CAP/);
});

test("buildCapacityReport returns exit 75 when all ADs report OUT_OF_HOST_CAPACITY", () => {
  const rep = buildCapacityReport({
    region: "uk-london-1",
    compartmentId: "ocid1.compartment.test",
    ocpus: 2,
    memoryGb: 12,
    adResults: [
      { ad: "lPOl:UK-LONDON-1-AD-1", status: "OUT_OF_HOST_CAPACITY", available_count: null, error: null },
      { ad: "lPOl:UK-LONDON-1-AD-2", status: "OUT_OF_HOST_CAPACITY", available_count: null, error: null },
      { ad: "lPOl:UK-LONDON-1-AD-3", status: "OUT_OF_HOST_CAPACITY", available_count: null, error: null },
    ],
    nowMs: 1_796_255_000_000,
  });
  assert.equal(rep.exitCode, 75);
  assert.equal(rep.blind, false);
  assert.equal(rep.availableAd, null);
  assert.equal(rep.events.length, 3);
  assert.equal(rep.events[0].status, "DIRECT");
  assert.equal(rep.events[0].value.availability_status, "OUT_OF_HOST_CAPACITY");
});

test("buildCapacityReport returns exit 0 and prefers AD-1 (surviving volume AD) when tied", () => {
  const rep = buildCapacityReport({
    region: "uk-london-1",
    compartmentId: "ocid1.compartment.test",
    ocpus: 2,
    memoryGb: 12,
    adResults: [
      { ad: "lPOl:UK-LONDON-1-AD-3", status: "AVAILABLE", available_count: 2, error: null },
      { ad: "lPOl:UK-LONDON-1-AD-1", status: "AVAILABLE", available_count: 1, error: null },
    ],
    nowMs: 1_796_255_000_000,
  });
  assert.equal(rep.exitCode, 0);
  assert.equal(rep.availableAd, "lPOl:UK-LONDON-1-AD-1");
});

test("buildCapacityReport fails closed with exit 2 (BLIND) when all AD probes error", () => {
  const rep = buildCapacityReport({
    region: "uk-london-1",
    compartmentId: "ocid1.compartment.test",
    ocpus: 2,
    memoryGb: 12,
    adResults: [
      { ad: "lPOl:UK-LONDON-1-AD-1", status: "BLIND", error: "ServiceError 401" },
    ],
    nowMs: 1_796_255_000_000,
  });
  assert.equal(rep.exitCode, 2);
  assert.equal(rep.blind, true);
  assert.equal(rep.events[0].status, "BLIND");
});
