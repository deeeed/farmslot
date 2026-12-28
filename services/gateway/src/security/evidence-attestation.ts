import {
  type EvidenceAttestationApprover,
  type EvidenceAttestationAuthority,
  Methods,
  type ProjectVisualClaimReviewPolicy,
  type PublicationAdopter,
  type RecipeVisualJudgmentKind,
  type RecipeVisualReviewer,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import type { GatewayAuthRuntime, GatewayAuthSession } from './auth.js';
import { authorizeGatewayMethod } from './authorization.js';
import { generationMismatchMessage } from './principal-resolver.js';

/** Re-resolve active credentials/roles each time; virtual loopback identity is insufficient. */
export function authorizeEvidenceAttestation(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  action = 'Evidence attestation',
): EvidenceAttestationApprover {
  const principal = authorizeGatewayMethod(runtime, session, Methods.RUN_RESOLVE_DECISION);
  if (session.authentication?.kind !== 'person-session' || principal.subject.type !== 'person') {
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      `${action} requires an active person device session with publish authority.`,
      {
        userAction: 'Sign in with a current client as a person admin before approving.',
      },
    );
  }
  return {
    principalId: principal.id,
    displayName: principal.subject.displayName,
    ...receiptAuthority(session.authentication),
  };
}

/**
 * Who may adopt a published PR by verified content match: a person on a device session, or a
 * global-admin service on its own credential. Attesting a head stays person-only.
 */
export function authorizePublicationAdoption(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
): PublicationAdopter {
  const principal = authorizeGatewayMethod(runtime, session, Methods.RUN_ADOPT_PUBLISHED_PR);
  if (
    session.authentication?.kind === 'credential' &&
    principal.subject.type === 'service' &&
    principal.id !== 'legacy-env'
  )
    return {
      principalId: principal.id,
      displayName: principal.subject.displayName,
      ...receiptAuthority(session.authentication),
      subjectKind: 'service',
    };
  return authorizeEvidenceAttestation(runtime, session, 'Publication adoption');
}

/** Visual delegation uses its own principal; publication attestation remains person-only. */
export function authorizeVisualClaimReview(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  kind: RecipeVisualJudgmentKind,
  policy?: ProjectVisualClaimReviewPolicy,
): RecipeVisualReviewer {
  const principal = authorizeGatewayMethod(runtime, session, Methods.RUN_REVIEW_VISUAL_CLAIM);
  const delegated = kind === 'lead-agent-reviewed';
  if (
    session.authentication?.kind !== (delegated ? 'credential' : 'person-session') ||
    principal.id === 'legacy-env' ||
    principal.subject.type !== (delegated ? 'service' : 'person') ||
    kind === 'pipeline-reviewed' ||
    (delegated && !policy?.delegatedReviewerPrincipalIds?.includes(principal.id))
  )
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      "Visual review requires the authorized reviewer's own active credential.",
    );
  // A listed reviewer id names generation zero; a reused id is never credited.
  if (delegated && (principal.generation ?? 0) !== 0)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      generationMismatchMessage(
        principal.id,
        'name another service in visual_claim_review.delegatedReviewerPrincipalIds.',
      ),
    );
  // A bare delegator id names generation zero; a reused id needs an explicit pin.
  const delegatorId = delegated ? policy?.delegatorPrincipalId : undefined;
  const resolution = delegatorId
    ? runtime.resolver.resolvePrincipalId(delegatorId, policy?.delegatorPrincipalGeneration ?? 0)
    : undefined;
  if (delegatorId && resolution && !resolution.ok && resolution.reason === 'generation_mismatch') {
    const pinned = policy?.delegatorPrincipalGeneration ?? 0;
    const current = runtime.store.findPrincipal(delegatorId)?.generation ?? 0;
    const action =
      'set visual_claim_review.delegatorPrincipalGeneration to its current generation or name another person.';
    // A pin above the current generation names an identity that does not exist yet.
    // The parser refuses a pin of 0, so a generation-zero delegator needs the pin removed.
    const repin =
      current === 0
        ? 'Remove visual_claim_review.delegatorPrincipalGeneration'
        : `Set visual_claim_review.delegatorPrincipalGeneration to ${current}`;
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      pinned > current
        ? `${delegatorId} has no identity generation ${pinned}; its current generation is ${current}. ${repin} or name another person.`
        : generationMismatchMessage(delegatorId, action),
    );
  }
  const delegator = resolution?.ok ? resolution.principal : undefined;
  if (delegated && (!delegator || delegator.subject.type !== 'person'))
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Delegated visual review requires an identified person delegator.',
    );
  return {
    principalId: principal.id,
    displayName: principal.subject.displayName,
    ...receiptAuthority(session.authentication),
    subjectKind: delegated ? 'service' : 'person',
    ...(delegator
      ? { delegator: { principalId: delegator.id, displayName: delegator.subject.displayName } }
      : {}),
  };
}

function receiptAuthority(
  authentication: NonNullable<GatewayAuthSession['authentication']>,
): EvidenceAttestationAuthority {
  return authentication.kind === 'credential'
    ? { credentialId: authentication.credentialId }
    : { personSessionId: authentication.sessionId };
}
