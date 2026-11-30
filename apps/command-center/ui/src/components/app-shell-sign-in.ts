import type { GatewaySignInMethods } from '@farmslot/protocol';

export interface SignInErrorInput {
  /** The person submitted the form on this page. */
  attempted: boolean;
  /** The client presented a saved credential or device session on its own. */
  presentedCredential: boolean;
  localError: string;
  gatewayError: { code: string; message: string } | null;
}

/**
 * A first visit has presented nothing, so the gateway's refusal is not an error to show. Errors
 * appear after a sign-in attempt, or when a saved sign-in was refused or ended.
 */
export function visibleSignInError(input: SignInErrorInput): string {
  if (input.localError) return input.localError;
  const error = input.gatewayError;
  if (!error) return '';
  return input.attempted || input.presentedCredential || error.code === 'AUTH_SESSION_ENDED'
    ? error.message
    : '';
}

/** The username field appears only when the gateway needs it, or the person asked for it. */
export function showSignInUsername(
  methods: GatewaySignInMethods | null,
  requested: boolean,
  errorCode: string | undefined,
): boolean {
  return (
    requested || methods?.passwordRequiresUsername === true || errorCode === 'PRINCIPAL_REQUIRED'
  );
}

/**
 * Clears the in-memory sign-in input when the target gateway URL changes, authentication
 * succeeds, or a device session ends, while preserving the typed secret across same-gateway
 * failed attempts and username retries.
 */
export function nextSignInSecret(
  currentSecret: string,
  previousConnection: string,
  nextConnection: string,
  authErrorCode: string | undefined,
  previousGatewayUrl?: string,
  nextGatewayUrl?: string,
): string {
  if (
    previousGatewayUrl !== undefined &&
    nextGatewayUrl !== undefined &&
    previousGatewayUrl !== nextGatewayUrl
  ) {
    return '';
  }
  if (nextConnection === 'connected' && previousConnection !== 'connected') return '';
  if (
    nextConnection === 'auth_required' &&
    previousConnection !== 'auth_required' &&
    authErrorCode === 'AUTH_SESSION_ENDED'
  ) {
    return '';
  }
  return currentSecret;
}
