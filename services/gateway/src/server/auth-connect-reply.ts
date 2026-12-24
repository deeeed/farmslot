// What `auth.connect` tells a client: why it was refused, or who it is signed in as.
import {
  authorityBlockError,
  type CredentialStore,
  externalIdentityOf,
  gatewaySignInMethods,
} from '@farmslot/credential-store';
import type { Principal, SelfPrincipalSummary } from '@farmslot/protocol';

import { type GatewayAuthResult, sanitizeAuthFailureReason } from '../security/auth.js';

const REFUSAL_CODES: Readonly<Record<string, string>> = {
  person_session_required: 'AUTH_PERSON_SESSION_REQUIRED',
  session_ended: 'AUTH_SESSION_ENDED',
  // The session is kept: this pause ends by itself when GitHub answers again.
  membership_unverified: 'AUTH_MEMBERSHIP_UNVERIFIED',
};

export function authConnectRefusal(result: GatewayAuthResult, store: CredentialStore) {
  return {
    code: result.rateLimited
      ? 'AUTH_RATE_LIMITED'
      : (REFUSAL_CODES[result.reason ?? ''] ?? 'AUTH_FAILED'),
    message: refusalMessage(result),
    // Clients choose their sign-in field from this; it names no principal.
    details: { signIn: gatewaySignInMethods(store) },
  };
}

function refusalMessage(result: GatewayAuthResult): string {
  if (result.reason === 'person_session_required')
    return 'Sign in again using a current Farmslot client.';
  if (result.reason === 'membership_unverified')
    return authorityBlockError('membership_unverified').message;
  const retry = result.retryAfterMs
    ? ` Retry after ${Math.ceil(result.retryAfterMs / 1000)}s.`
    : '';
  return `Gateway authentication failed: ${sanitizeAuthFailureReason(result.reason)}.${retry}`;
}

export function selfPrincipalSummary(
  principal: Principal | undefined,
  store: CredentialStore,
): SelfPrincipalSummary | undefined {
  if (!principal) return undefined;
  const github = externalIdentityOf(store, principal);
  return {
    id: principal.id,
    generation: principal.generation ?? 0,
    displayName: principal.subject.displayName,
    subjectKind: principal.subject.type,
    roles: principal.roles,
    ...(github ? { github: { login: github.login } } : {}),
  };
}

/** What this gateway keeps and offers for the people who sign in to it. */
export function personCapabilities(store: CredentialStore) {
  return {
    prTakeovers: 1 as const,
    ...(store.organization ? { githubSignIn: { organization: store.organization.login } } : {}),
  };
}
