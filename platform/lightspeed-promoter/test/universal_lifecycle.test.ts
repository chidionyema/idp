import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  UniversalDeliveryCoordinator,
  type ConvergingProof,
  type OptimusFitnessCertificate,
} from "../src/universal_lifecycle.ts";

function makeProofs(sha: string): readonly [ConvergingProof, ConvergingProof, ConvergingProof] {
  return [
    {
      proofClass: "artifact_identity",
      provenanceSource: "cloudflare-versions-api",
      observerPlane: "edge_manifest_probe",
      observedArtifactSha: sha,
      passed: true,
      observedAtMs: 1796397480000,
      evidenceDigest: "sha256:id-proof",
    },
    {
      proofClass: "operational_behaviour",
      provenanceSource: "optimus-playwright-runner",
      observerPlane: "headless_browser_contract",
      observedArtifactSha: sha,
      passed: true,
      observedAtMs: 1796397482000,
      evidenceDigest: "sha256:beh-proof",
    },
    {
      proofClass: "independent_effect",
      provenanceSource: "oci-arm-synthetic-witness",
      observerPlane: "external_synthetic_canary",
      observedArtifactSha: sha,
      passed: true,
      observedAtMs: 1796397485000,
      evidenceDigest: "sha256:eff-proof",
    },
  ];
}

describe("UniversalDeliveryCoordinator (#8986 / #9210 / #9277)", () => {
  it("completes 01 Discover -> 08 Sustain with PR certified-head transport and 3 orthogonal proofs", () => {
    const coord = new UniversalDeliveryCoordinator();
    const tx = coord.discover({
      candidateId: "cand-9277",
      instructionId: "I-9277",
      affectedServices: ["websites", "apis"],
      exactTreeSha: "f77ca8f",
      testedBaseOid: "9a21e4a",
      lastKnownGoodSha: "9a21e4a",
    });

    coord.recordRehearsal(tx, "rehearsal-47335754231", true);
    coord.recordPreVerification(tx, "f77ca8f", true);
    coord.promote(
      tx,
      {
        kind: "PR_CERTIFIED_HEAD_MERGE",
        prNumber: 9273,
        certifiedHeadOid: "f77ca8f",
        testedBaseOid: "9a21e4a",
      },
      "9a21e4a"
    );
    coord.recordDeploymentConvergence(tx, "cf-deploy-001", true);

    const certs: OptimusFitnessCertificate[] = [
      {
        certificateId: "cert-web-1",
        candidateId: "cand-9277",
        instructionId: "I-9277",
        serviceClass: "websites",
        exactTreeSha: "f77ca8f",
        verifierAuthorityId: "optimus-release-assurance",
        chronosClockId: "clock:public-release-assurance-15m",
        es256Signature: "es256:sig-web",
        issuedAtMs: 1796397490000,
        proofs: makeProofs("f77ca8f"),
      },
      {
        certificateId: "cert-api-1",
        candidateId: "cand-9277",
        instructionId: "I-9277",
        serviceClass: "apis",
        exactTreeSha: "f77ca8f",
        verifierAuthorityId: "optimus-api-verifier",
        chronosClockId: "clock:sovereign-doors-probe-5m",
        es256Signature: "es256:sig-api",
        issuedAtMs: 1796397491000,
        proofs: makeProofs("f77ca8f"),
      },
    ];

    coord.proveAndCertify(tx, certs);
    assert.equal(tx.stage, "08_SUSTAINING");
    assert.equal(tx.sustainClocks.length, 2);
    assert.equal(coord.outbox.some((e) => e.eventType === "DELIVERY_OBLIGATION_SETTLED"), true);
  });

  it("forbids LightSpeed from certifying its own deployment and triggers rollback + KARMA obligation", () => {
    const coord = new UniversalDeliveryCoordinator();
    const tx = coord.discover({
      candidateId: "cand-self",
      instructionId: "I-8986",
      affectedServices: ["lightspeed_self"],
      exactTreeSha: "dd84ee8",
      testedBaseOid: "42e7ce4",
      lastKnownGoodSha: "42e7ce4",
    });

    coord.recordRehearsal(tx, "rehearsal-self-1", true);
    coord.recordPreVerification(tx, "dd84ee8", true);
    coord.promote(
      tx,
      {
        kind: "GRAPHQL_UPDATE_REF_CAS",
        targetRef: "refs/heads/main",
        candidateTreeOid: "dd84ee8",
        expectedHeadOid: "42e7ce4",
      },
      "42e7ce4"
    );
    coord.recordDeploymentConvergence(tx, "cf-deploy-self", true);

    coord.proveAndCertify(tx, [
      {
        certificateId: "cert-self-bad",
        candidateId: "cand-self",
        instructionId: "I-8986",
        serviceClass: "lightspeed_self",
        exactTreeSha: "dd84ee8",
        verifierAuthorityId: "lightspeed-promoter",
        chronosClockId: "clock:lightspeed-external-audit-5m",
        es256Signature: "es256:self-sig",
        issuedAtMs: 1796397500000,
        proofs: makeProofs("dd84ee8"),
      },
    ]);

    assert.equal(tx.stage, "ROLLING_BACK");
    assert.equal(tx.failureCode, "STAGE_07_SELF_CERTIFICATION_FORBIDDEN");
    assert.equal(coord.outbox.some((e) => e.targetAuthority === "KARMA"), true);
  });
});
