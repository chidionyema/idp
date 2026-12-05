/**
 * LightSpeed Universal Delivery-to-Verified-Operational-Effect Transaction Engine
 * Programme bindings: #8986 (Ring 1 Promoter), #9210 (PR-Transport Merge at Certified Head), #9277 (Universal Cutover)
 *
 * Constitutional separation of authorities (Geburah Ring 1 isolation):
 * - LightSpeed: Deterministic delivery & state-machine authority (zero LLM calls, zero self-certification).
 * - Optimus: Independent 3-converging-proofs verification & certificate signing authority.
 * - Chronos: Continuous post-certification fitness scheduling authority (bound via durable outbox receipt).
 * - KARMA: Failure-class correction & recurrence prevention authority (CA1-CA5 via durable outbox receipt).
 */

export type ServiceClass =
  | "websites"
  | "apis"
  | "databases"
  | "workers"
  | "chronos"
  | "synapse"
  | "intercloud"
  | "tempo"
  | "battalion"
  | "deep_learning_models"
  | "lightspeed_self";

export type LifecycleStage =
  | "01_DISCOVERED"
  | "02_REHEARSED"
  | "03_PRE_VERIFIED"
  | "04_PROMOTED"
  | "05_DEPLOYED"
  | "06_PROVED"
  | "07_CERTIFIED"
  | "08_SUSTAINING"
  | "ROLLING_BACK"
  | "ROLLED_BACK_VERIFIED"
  | "RECOVERY_FAILED_FROZEN";

export type PromotionTransport =
  | { kind: "PR_CERTIFIED_HEAD_MERGE"; prNumber: number; certifiedHeadOid: string; testedBaseOid: string }
  | { kind: "GRAPHQL_UPDATE_REF_CAS"; targetRef: "refs/heads/main"; candidateTreeOid: string; expectedHeadOid: string };

export interface ConvergingProof {
  readonly proofClass: "artifact_identity" | "operational_behaviour" | "independent_effect";
  readonly provenanceSource: string;
  readonly observerPlane: string;
  readonly observedArtifactSha: string;
  readonly passed: boolean;
  readonly observedAtMs: number;
  readonly evidenceDigest: string;
}

export interface OptimusFitnessCertificate {
  readonly certificateId: string;
  readonly candidateId: string;
  readonly instructionId: string;
  readonly serviceClass: ServiceClass;
  readonly exactTreeSha: string;
  readonly verifierAuthorityId: string;
  readonly chronosClockId: string;
  readonly es256Signature: string;
  readonly issuedAtMs: number;
  readonly proofs: readonly [ConvergingProof, ConvergingProof, ConvergingProof];
}

export interface OutboxEnvelope {
  readonly seq: number;
  readonly candidateId: string;
  readonly instructionId: string;
  readonly targetAuthority: "GENESIS" | "CHRONOS" | "KARMA" | "TELEGRAM_DOOR_3327";
  readonly eventType:
    | "DELIVERY_OBLIGATION_SETTLED"
    | "CHRONOS_SUSTAIN_REGISTER"
    | "KARMA_FAILURE_CLASS_OBLIGATION"
    | "RECOVERY_FROZEN_PAGE_3327";
  readonly payload: Record<string, unknown>;
}

export interface DeliveryTransaction {
  readonly candidateId: string;
  readonly instructionId: string;
  readonly affectedServices: readonly ServiceClass[];
  readonly exactTreeSha: string;
  readonly testedBaseOid: string;
  readonly lastKnownGoodSha: string;
  stage: LifecycleStage;
  rehearsalRunId?: string;
  preVerifyChecksSha?: string;
  promotionTransport?: PromotionTransport;
  deploymentId?: string;
  certificates: Record<string, OptimusFitnessCertificate>;
  sustainClocks: string[];
  failureCode?: string;
}

const FORBIDDEN_SELF_VERIFIERS = new Set([
  "lightspeed",
  "lightspeed-promoter",
  "lightspeed-dispatcher",
]);

export class UniversalDeliveryCoordinator {
  private seqCounter = 0;
  public readonly outbox: OutboxEnvelope[] = [];

  public discover(params: {
    candidateId: string;
    instructionId: string;
    affectedServices: readonly ServiceClass[];
    exactTreeSha: string;
    testedBaseOid: string;
    lastKnownGoodSha: string;
  }): DeliveryTransaction {
    if (params.affectedServices.length === 0) {
      throw new Error("EMPTY_DISCOVERY_SET: Every delivery candidate must resolve >= 1 affected service.");
    }
    return {
      candidateId: params.candidateId,
      instructionId: params.instructionId,
      affectedServices: [...params.affectedServices],
      exactTreeSha: params.exactTreeSha,
      testedBaseOid: params.testedBaseOid,
      lastKnownGoodSha: params.lastKnownGoodSha,
      stage: "01_DISCOVERED",
      certificates: {},
      sustainClocks: [],
    };
  }

  public recordRehearsal(tx: DeliveryTransaction, rehearsalRunId: string, passed: boolean): void {
    this.assertStage(tx, "01_DISCOVERED");
    if (!passed || !rehearsalRunId) {
      this.triggerRecovery(tx, "STAGE_02_REHEARSAL_FAILED", false);
      return;
    }
    tx.rehearsalRunId = rehearsalRunId;
    tx.stage = "02_REHEARSED";
  }

  public recordPreVerification(tx: DeliveryTransaction, checksApiVerifiedSha: string, passed: boolean): void {
    this.assertStage(tx, "02_REHEARSED");
    if (!passed || checksApiVerifiedSha !== tx.exactTreeSha) {
      this.triggerRecovery(tx, "STAGE_03_PRE_VERIFY_REJECTED", false);
      return;
    }
    tx.preVerifyChecksSha = checksApiVerifiedSha;
    tx.stage = "03_PRE_VERIFIED";
  }

  public promote(tx: DeliveryTransaction, transport: PromotionTransport, currentMainHeadOid: string): void {
    this.assertStage(tx, "03_PRE_VERIFIED");
    if (transport.kind === "PR_CERTIFIED_HEAD_MERGE") {
      if (transport.certifiedHeadOid !== tx.exactTreeSha || transport.testedBaseOid !== currentMainHeadOid) {
        this.triggerRecovery(tx, "STAGE_04_PR_HEAD_OR_BASE_DRIFT", false);
        return;
      }
    } else {
      if (transport.candidateTreeOid !== tx.exactTreeSha || transport.expectedHeadOid !== currentMainHeadOid) {
        this.triggerRecovery(tx, "STAGE_04_CAS_BASE_MISMATCH", false);
        return;
      }
    }
    tx.promotionTransport = transport;
    tx.stage = "04_PROMOTED";
  }

  public recordDeploymentConvergence(tx: DeliveryTransaction, deploymentId: string, converged: boolean): void {
    this.assertStage(tx, "04_PROMOTED");
    if (!converged || !deploymentId) {
      this.triggerRecovery(tx, "STAGE_05_DEPLOYMENT_CONVERGENCE_FAILED", true);
      return;
    }
    tx.deploymentId = deploymentId;
    tx.stage = "05_DEPLOYED";
  }

  public proveAndCertify(
    tx: DeliveryTransaction,
    certs: readonly OptimusFitnessCertificate[]
  ): void {
    this.assertStage(tx, "05_DEPLOYED");

    for (const svc of tx.affectedServices) {
      const cert = certs.find((c) => c.serviceClass === svc);
      if (!cert) {
        this.triggerRecovery(tx, `STAGE_06_MISSING_CERTIFICATE_${svc.toUpperCase()}`, true);
        return;
      }
      if (FORBIDDEN_SELF_VERIFIERS.has(cert.verifierAuthorityId)) {
        this.triggerRecovery(tx, "STAGE_07_SELF_CERTIFICATION_FORBIDDEN", true);
        return;
      }
      if (cert.exactTreeSha !== tx.exactTreeSha || !cert.es256Signature) {
        this.triggerRecovery(tx, "STAGE_06_ARTIFACT_IDENTITY_MISMATCH", true);
        return;
      }
      if (!this.validateThreeOrthogonalProofs(cert.proofs, tx.exactTreeSha)) {
        this.triggerRecovery(tx, "STAGE_06_NON_ORTHOGONAL_OR_FAILED_PROOFS", true);
        return;
      }
      tx.certificates[svc] = cert;
    }

    tx.stage = "06_PROVED";
    tx.stage = "07_CERTIFIED";

    for (const svc of tx.affectedServices) {
      const cert = tx.certificates[svc];
      tx.sustainClocks.push(cert.chronosClockId);
      this.emitOutbox(tx, "CHRONOS", "CHRONOS_SUSTAIN_REGISTER", {
        serviceClass: svc,
        chronosClockId: cert.chronosClockId,
        certificateId: cert.certificateId,
        exactTreeSha: tx.exactTreeSha,
      });
    }

    tx.stage = "08_SUSTAINING";
    this.emitOutbox(tx, "GENESIS", "DELIVERY_OBLIGATION_SETTLED", {
      exactTreeSha: tx.exactTreeSha,
      affectedServices: tx.affectedServices,
      sustainClocks: tx.sustainClocks,
      operationalYield: 1,
    });
  }

  public completeRollbackVerification(
    tx: DeliveryTransaction,
    rollbackProofs: readonly ConvergingProof[],
    correctiveTreeLanded: boolean
  ): void {
    this.assertStage(tx, "ROLLING_BACK");
    const valid =
      correctiveTreeLanded &&
      rollbackProofs.length === 3 &&
      this.validateThreeOrthogonalProofs(
        rollbackProofs as readonly [ConvergingProof, ConvergingProof, ConvergingProof],
        tx.lastKnownGoodSha
      );

    if (!valid) {
      tx.stage = "RECOVERY_FAILED_FROZEN";
      this.emitOutbox(tx, "TELEGRAM_DOOR_3327", "RECOVERY_FROZEN_PAGE_3327", {
        pinnedMessageId: 3327,
        candidateId: tx.candidateId,
        instructionId: tx.instructionId,
        failureCode: tx.failureCode ?? "ROLLBACK_VERIFICATION_FAILED",
        branchBreakerK: 0,
      });
      return;
    }

    tx.stage = "ROLLED_BACK_VERIFIED";
  }

  private validateThreeOrthogonalProofs(
    proofs: readonly [ConvergingProof, ConvergingProof, ConvergingProof],
    expectedSha: string
  ): boolean {
    const classes = new Set(proofs.map((p) => p.proofClass));
    const sources = new Set(proofs.map((p) => p.provenanceSource));
    const planes = new Set(proofs.map((p) => p.observerPlane));
    if (
      !classes.has("artifact_identity") ||
      !classes.has("operational_behaviour") ||
      !classes.has("independent_effect")
    ) {
      return false;
    }
    if (sources.size !== 3 || planes.size !== 3) {
      return false;
    }
    return proofs.every((p) => p.passed && p.observedArtifactSha === expectedSha);
  }

  private triggerRecovery(tx: DeliveryTransaction, failureCode: string, mutatedProduction: boolean): void {
    tx.failureCode = failureCode;
    tx.stage = mutatedProduction ? "ROLLING_BACK" : "ROLLED_BACK_VERIFIED";
    this.emitOutbox(tx, "KARMA", "KARMA_FAILURE_CLASS_OBLIGATION", {
      failureCode,
      exactTreeSha: tx.exactTreeSha,
      affectedServices: tx.affectedServices,
      mutatedProduction,
      correctionChain: ["CA1", "CA2", "CA3", "CA4", "CA5"],
    });
  }

  private emitOutbox(
    tx: DeliveryTransaction,
    targetAuthority: OutboxEnvelope["targetAuthority"],
    eventType: OutboxEnvelope["eventType"],
    payload: Record<string, unknown>
  ): void {
    this.seqCounter += 1;
    this.outbox.push({
      seq: this.seqCounter,
      candidateId: tx.candidateId,
      instructionId: tx.instructionId,
      targetAuthority,
      eventType,
      payload,
    });
  }

  private assertStage(tx: DeliveryTransaction, expected: LifecycleStage): void {
    if (tx.stage !== expected) {
      throw new Error(`INVALID_STAGE_TRANSITION: expected ${expected}, observed ${tx.stage}`);
    }
  }
}
