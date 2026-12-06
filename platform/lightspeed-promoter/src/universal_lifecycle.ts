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
  readonly deploymentId: string;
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
  deployedAtMs?: number;
  certificates: Record<string, OptimusFitnessCertificate>;
  sustainClocks: string[];
  failureCode?: string;
}

const FORBIDDEN_SELF_VERIFIERS = new Set([
  "lightspeed",
  "lightspeed-promoter",
  "lightspeed-dispatcher",
]);

export type OptimusTrust = Readonly<Record<string, { readonly publicJwk: JsonWebKey; readonly services: readonly ServiceClass[] }>>;
const MAX_CERT_AGE_MS = 15 * 60_000;
const nonblank = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const digest = (x: unknown) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);

// Versioned, domain-separated signature covers every consequential claim and every proof.
export function certificatePayload(c: OptimusFitnessCertificate): string {
  return JSON.stringify(["meridian.optimus.fitness.v1", c.certificateId, c.candidateId,
    c.instructionId, c.serviceClass, c.exactTreeSha, c.deploymentId, c.verifierAuthorityId,
    c.chronosClockId, c.issuedAtMs, c.proofs.map(p => [p.proofClass, p.provenanceSource,
      p.observerPlane, p.observedArtifactSha, p.passed, p.observedAtMs, p.evidenceDigest])]);
}

export async function verifyOptimusCertificate(c: OptimusFitnessCertificate, tx: DeliveryTransaction, trust: OptimusTrust, now: number): Promise<boolean> {
  try {
    if (!c || !Object.hasOwn(trust, c.verifierAuthorityId) ||
        FORBIDDEN_SELF_VERIFIERS.has(c.verifierAuthorityId.toLowerCase()) ||
        !nonblank(c.certificateId) || !nonblank(c.chronosClockId) ||
        c.candidateId !== tx.candidateId || c.instructionId !== tx.instructionId ||
        c.exactTreeSha !== tx.exactTreeSha || !/^[a-f0-9]{40}$/.test(c.exactTreeSha) ||
        !nonblank(tx.deploymentId) || c.deploymentId !== tx.deploymentId ||
        !tx.affectedServices.includes(c.serviceClass) ||
        !Number.isSafeInteger(tx.deployedAtMs) || !Number.isSafeInteger(c.issuedAtMs) ||
        c.issuedAtMs < tx.deployedAtMs! || c.issuedAtMs > now || now - c.issuedAtMs > MAX_CERT_AGE_MS ||
        !Array.isArray(c.proofs) || c.proofs.length !== 3) return false;
    const a = trust[c.verifierAuthorityId];
    if (!a.services.includes(c.serviceClass) || a.publicJwk.kty !== "EC" ||
        a.publicJwk.crv !== "P-256" || a.publicJwk.d !== undefined) return false;
    const classes = new Set(c.proofs.map(p => p.proofClass));
    if (classes.size !== 3 || !["artifact_identity", "operational_behaviour", "independent_effect"].every(x => classes.has(x as ConvergingProof["proofClass"]))) return false;
    if (new Set(c.proofs.map(p => p.provenanceSource)).size !== 3 ||
        new Set(c.proofs.map(p => p.observerPlane)).size !== 3 ||
        new Set(c.proofs.map(p => p.evidenceDigest)).size !== 3 ||
        !c.proofs.every(p => p.passed === true && p.observedArtifactSha === tx.exactTreeSha &&
          nonblank(p.provenanceSource) && nonblank(p.observerPlane) && digest(p.evidenceDigest) &&
          Number.isSafeInteger(p.observedAtMs) && p.observedAtMs >= tx.deployedAtMs! &&
          p.observedAtMs <= c.issuedAtMs)) return false;
    if (!/^[A-Za-z0-9_-]{86}$/.test(c.es256Signature)) return false;
    const sig = Uint8Array.from(atob(c.es256Signature.replace(/-/g, "+").replace(/_/g, "/") + "=="), x => x.charCodeAt(0));
    const key = await crypto.subtle.importKey("jwk", a.publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(certificatePayload(c)));
  } catch { return false; }
}

export class UniversalDeliveryCoordinator {
  private readonly optimusTrust: OptimusTrust;
  private readonly now: () => number;

  constructor(optimusTrust: OptimusTrust = {}, now: () => number = Date.now) {
    this.optimusTrust = optimusTrust;
    this.now = now;
  }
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
    tx.deployedAtMs = this.now();
    tx.stage = "05_DEPLOYED";
  }

  public async proveAndCertify(
    tx: DeliveryTransaction,
    certs: readonly OptimusFitnessCertificate[]
  ): Promise<void> {
    this.assertStage(tx, "05_DEPLOYED");
    // Validate a snapshot; never partially admit service certificates or trust mutable inputs across awaits.
    const snapshot = structuredClone(tx);
    const received = structuredClone(certs);
    const admitted: Record<string, OptimusFitnessCertificate> = Object.create(null);
    const failure = (code: string) => {
      this.assertStage(tx, "05_DEPLOYED");
      this.triggerRecovery(tx, code, true);
    };
    if (received.length !== snapshot.affectedServices.length ||
        new Set(snapshot.affectedServices).size !== snapshot.affectedServices.length ||
        new Set(received.map(c => c.certificateId)).size !== received.length) {
      failure("STAGE_06_CERTIFICATE_COVERAGE_INVALID"); return;
    }
    for (const svc of snapshot.affectedServices) {
      const cert = received.find(c => c.serviceClass === svc);
      if (!cert) { failure("STAGE_06_MISSING_CERTIFICATE"); return; }
      if (FORBIDDEN_SELF_VERIFIERS.has(cert.verifierAuthorityId.toLowerCase())) {
        failure("STAGE_07_SELF_CERTIFICATION_FORBIDDEN"); return;
      }
      if (!(await verifyOptimusCertificate(cert, snapshot, this.optimusTrust, this.now()))) {
        failure("STAGE_06_CERTIFICATE_UNVERIFIED"); return;
      }
      admitted[svc] = cert;
    }
    this.assertStage(tx, "05_DEPLOYED");
    if (JSON.stringify(tx) !== JSON.stringify(snapshot)) {
      failure("STAGE_06_TRANSACTION_CHANGED"); return;
    }
    tx.certificates = admitted;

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
