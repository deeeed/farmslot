// Publication approval authorization, evidence attestation, and accepted-findings receipts.
import {
  acceptReviewFindingsAvailable,
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  type EvidenceAttestationApprover,
  evidenceAttestationAvailable,
  evidenceAttestationReason,
  type EvidencePolicyAttestation,
  type GateReviewFinding,
  isEvidencePolicyReason,
  type QueueVerifiedAttestationReceipt,
  type ReadyGatePayload,
  type ReadyGatePrPackage,
  type Run,
  type RunDecision,
  type RunGateReadiness,
  type RunResolveDecisionParams,
  sameEvidenceAttestationApprover,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import {
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  isPublishApprovalAction,
} from '../../run-engine/gate-policy.js';
import { currentSessionPrincipal } from '../../security/work-originator.js';

import { ACCEPTING_FINDINGS, type RunResolveDecisionDependencies } from './decision-types.js';

export interface PublishApprovalContext {
  acceptingFindings: boolean;
  acceptanceReason: string | undefined;
  attestationReason: string | undefined;
  attestedApproval: boolean;
  attestationApprover: EvidenceAttestationApprover | undefined;
  effectivePublicationPrincipal: QueueVerifiedAttestationReceipt['publicationPrincipal'];
  deferredReceipt: QueueVerifiedAttestationReceipt | undefined;
}

function resolvePublishAttestationApprover(
  decision: RunDecision,
  params: RunResolveDecisionParams,
  dependencies: RunResolveDecisionDependencies,
  attestedApproval: boolean,
  acceptingFindings: boolean,
  hasLivePrincipal: boolean,
  effectivePublicationPrincipal: QueueVerifiedAttestationReceipt['publicationPrincipal'],
): EvidenceAttestationApprover {
  const actionLabel = attestedApproval ? 'Evidence attestation' : ACCEPTING_FINDINGS;
  if (
    decision.type !== 'engine_human_gate' ||
    decision.payload?.kind !== 'ready' ||
    !decision.payload.prPackage
  ) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `${actionLabel} requires an authenticated human publish gate.`,
    );
  }
  if (dependencies.authorizeEvidenceAttestation) {
    const approver = dependencies.authorizeEvidenceAttestation(
      acceptingFindings ? ACCEPTING_FINDINGS : undefined,
    );
    if (acceptingFindings && !hasLivePrincipal)
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        `${ACCEPTING_FINDINGS} requires an authenticated human publish gate.`,
      );
    return approver;
  }
  const deferredReceipt = dependencies.deferredAttestationReceipt;
  if (!deferredReceipt) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `${actionLabel} requires an authenticated human publish gate.`,
    );
  }
  if (
    deferredReceipt.decisionId !== params.decisionId ||
    deferredReceipt.actionId !== params.actionId ||
    deferredReceipt.packageHash !== decision.payload.prPackage.packageHash
  ) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Deferred attestation receipt no longer matches the current publish gate package.',
    );
  }
  if (acceptingFindings && !effectivePublicationPrincipal) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `${ACCEPTING_FINDINGS} requires an authenticated human publish gate.`,
    );
  }
  return deferredReceipt.approver;
}

export function authorizePublishApproval(
  decision: RunDecision,
  params: RunResolveDecisionParams,
  dependencies: RunResolveDecisionDependencies,
): PublishApprovalContext {
  const acceptingFindings = params.actionId === APPROVE_PUBLISH_UNRESOLVED_ACTION;
  const attestationReason = evidenceAttestationReason(
    params.actionId,
    params.evidenceAttestationReason,
  );
  if (params.selectionData && Object.hasOwn(params.selectionData, 'evidenceAttestation'))
    throw new Error('Evidence attestation receipts are gateway-owned. Supply only a reason.');
  const attestedApproval =
    params.actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION ||
    (acceptingFindings && attestationReason !== undefined);
  const publicationPrincipal = isPublishApprovalAction(params.actionId)
    ? currentSessionPrincipal()
    : undefined;
  const deferredReceipt = dependencies.deferredAttestationReceipt;
  const effectivePublicationPrincipal = publicationPrincipal
    ? {
        id: publicationPrincipal.id,
        displayName: publicationPrincipal.subject.displayName,
        subjectKind: publicationPrincipal.subject.type,
      }
    : deferredReceipt?.publicationPrincipal;
  const acceptanceReason = acceptingFindings ? params.reason?.trim() : undefined;
  if (acceptingFindings && (!acceptanceReason || !params.findingsDigest?.trim()))
    throw new Error(
      'Accepting review findings requires a written reason and the digest of the findings shown.',
    );

  const attestationApprover =
    attestedApproval || acceptingFindings
      ? resolvePublishAttestationApprover(
          decision,
          params,
          dependencies,
          attestedApproval,
          acceptingFindings,
          Boolean(publicationPrincipal),
          effectivePublicationPrincipal,
        )
      : undefined;
  return {
    acceptingFindings,
    acceptanceReason,
    attestationReason,
    attestedApproval,
    attestationApprover,
    effectivePublicationPrincipal,
    deferredReceipt,
  };
}

export function buildVerifiedAttestationReceipt(
  approval: PublishApprovalContext,
  decision: RunDecision,
  params: RunResolveDecisionParams,
): QueueVerifiedAttestationReceipt | undefined {
  if (
    !(approval.attestedApproval || approval.acceptingFindings) ||
    !approval.attestationApprover ||
    decision.payload?.kind !== 'ready' ||
    !decision.payload.prPackage
  ) {
    return undefined;
  }
  return {
    approver: structuredClone(approval.attestationApprover),
    actionId: params.actionId,
    decisionId: params.decisionId,
    packageHash: decision.payload.prPackage.packageHash,
    authorizedAt: new Date().toISOString(),
    ...(approval.effectivePublicationPrincipal
      ? { publicationPrincipal: structuredClone(approval.effectivePublicationPrincipal) }
      : {}),
  };
}

export function buildAttestationAndAcceptedFindings(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  approval: PublishApprovalContext,
  readiness: RunGateReadiness | void | undefined,
  gatePayload: ReadyGatePayload | { kind: string; prPackage?: ReadyGatePrPackage },
  gateGeneration: number,
): {
  attestation: EvidencePolicyAttestation | undefined;
  acceptedFindings: { findings: GateReviewFinding[]; digest: string } | undefined;
} {
  let attestation: EvidencePolicyAttestation | undefined;
  let acceptedFindings: { findings: GateReviewFinding[]; digest: string } | undefined;
  if (
    readiness &&
    approval.acceptingFindings &&
    evidenceAttestationAvailable(readiness, params.actionId) &&
    !approval.attestedApproval
  ) {
    throw new Error(
      'Combined approval requires explicit evidence attestation and its written reason.',
    );
  }
  if (approval.attestedApproval) {
    const prepared = gatePayload.kind === 'ready' ? gatePayload.prPackage : undefined;
    if (
      !readiness ||
      !prepared ||
      !evidenceAttestationAvailable(readiness, params.actionId) ||
      readiness.identity.runId !== existing.id ||
      readiness.identity.generation !== gateGeneration ||
      readiness.identity.packageHash !== prepared.packageHash
    ) {
      throw new Error('Evidence attestation requires the current checked publication package.');
    }
    attestation = {
      schemaVersion: 1,
      runId: existing.id,
      decisionId: decision.id,
      packageHash: prepared.packageHash,
      selectedEvidenceKeys: [...(prepared.selectedEvidenceKeys ?? [])],
      approver: approval.attestationApprover!,
      reason: approval.attestationReason!,
      approvedAt: new Date().toISOString(),
      waivedReasons: readiness.reasons.filter(isEvidencePolicyReason),
    };
  }
  if (approval.acceptingFindings) {
    const prepared = gatePayload.kind === 'ready' ? gatePayload.prPackage : undefined;
    if (
      !readiness ||
      !prepared ||
      !acceptReviewFindingsAvailable(readiness) ||
      readiness.identity.runId !== existing.id ||
      readiness.identity.generation !== gateGeneration ||
      readiness.identity.packageHash !== prepared.packageHash
    ) {
      throw new Error(
        'Accepting review findings requires the current checked publication package.',
      );
    }
    if (readiness.findingsDigest !== params.findingsDigest)
      throw new GatewayMethodError(
        'RUN_GATE_NOT_READY',
        'The open review findings changed since they were shown. Refresh the gate.',
      );
    acceptedFindings = { findings: readiness.findings!, digest: readiness.findingsDigest! };
  }
  return { attestation, acceptedFindings };
}

export function assertConsumedApproversUnchanged(
  decision: RunDecision,
  dependencies: RunResolveDecisionDependencies,
  approval: PublishApprovalContext,
  attestation: EvidencePolicyAttestation | undefined,
  acceptedFindings: { findings: GateReviewFinding[]; digest: string } | undefined,
): void {
  const verifyConsumedApprover = (action?: string): EvidenceAttestationApprover => {
    if (dependencies.authorizeEvidenceAttestation) {
      return dependencies.authorizeEvidenceAttestation(action);
    }
    if (approval.deferredReceipt) {
      const currentReady = decision?.payload?.kind === 'ready' ? decision.payload : undefined;
      if (
        !currentReady?.prPackage ||
        approval.deferredReceipt.packageHash !== currentReady.prPackage.packageHash
      ) {
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          'Deferred attestation receipt no longer matches the current publish gate package.',
        );
      }
      return approval.deferredReceipt.approver;
    }
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Evidence attestation requires an authenticated human publish gate.',
    );
  };
  if (attestation) {
    const currentApprover = verifyConsumedApprover();
    if (!sameEvidenceAttestationApprover(currentApprover, attestation.approver))
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Evidence attestation caller changed during validation.',
      );
  }
  if (
    acceptedFindings &&
    !sameEvidenceAttestationApprover(
      verifyConsumedApprover(ACCEPTING_FINDINGS),
      approval.attestationApprover!,
    )
  ) {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'The approver changed while the accepted findings were validated.',
    );
  }
}

export function applyPublishApprovalMetadata(
  decision: RunDecision,
  actionId: string,
  currentDescription: ReadyGatePayload['currentDescription'],
  approval: PublishApprovalContext,
  attestation: EvidencePolicyAttestation | undefined,
  acceptedFindings: { findings: GateReviewFinding[]; digest: string } | undefined,
): void {
  if (attestation) decision.evidenceAttestation = attestation;
  const readyPayload = decision.payload as ReadyGatePayload | undefined;
  if (isPublishApprovalAction(actionId) && readyPayload?.kind === 'ready') {
    decision.payload = { ...readyPayload, currentDescription };
    if (approval.effectivePublicationPrincipal && readyPayload.prPackage) {
      decision.publicationApproval = {
        principalId: approval.effectivePublicationPrincipal.id,
        displayName: approval.effectivePublicationPrincipal.displayName,
        subjectKind: approval.effectivePublicationPrincipal.subjectKind,
        packageHash: readyPayload.prPackage.packageHash,
        visualJudgmentReceiptIds: [...(readyPayload.prPackage.visualJudgmentReceiptIds ?? [])],
        claimOverrideReceiptIds: [...(readyPayload.prPackage.claimOverrideReceiptIds ?? [])],
        approvedAt: new Date().toISOString(),
        ...(acceptedFindings
          ? {
              acceptedFindings,
              reason: approval.acceptanceReason!,
              headSha: readyPayload.prPackage.headSha,
              approver: approval.attestationApprover!,
            }
          : {}),
      };
    }
  }
}
