// What a CLI connection authenticates with: only a caller-selected profile or a test credential.
import {
  hasAuthErrorCode,
  type PersonDeviceSession,
  type PersonSessionAuth,
  type PersonSessionKeys,
} from '@farmslot/protocol';
import type { DpopSigner } from '@farmslot/protocol/dpop';

export interface GatewayCredential {
  token?: string;
  password?: string;
  /** Turns `token` into a single-use ticket when its session is bound to a device key. */
  keys?: Pick<PersonSessionKeys, 'connect'>;
  personSession?: PersonSessionAuth;
  persistPersonSession?: (value: PersonSessionAuth | null) => Promise<void>;
  /** The key `farmslot login` bound this session to, if this machine holds it. */
  deviceSigner?: (session: PersonDeviceSession) => DpopSigner | null;
  forgetLegacyPerson?: () => Promise<void>;
}

/**
 * A stored key means the session is bound. An older CLI drops `keyBound` when it rewrites
 * gateways.json, and the token must not be offered because of that.
 */
export function withStoredBinding(
  auth: PersonSessionAuth | undefined,
  deviceSigner: GatewayCredential['deviceSigner'],
): PersonSessionAuth | null {
  if (!auth) return null;
  return !auth.session.keyBound && deviceSigner?.(auth.session)
    ? { ...auth, session: { ...auth.session, keyBound: true } }
    : auth;
}

/** The credential fields of one `auth.connect` frame. */
export interface SocketCredential {
  token?: string;
  password?: string;
  ticket?: string;
  dpop?: string;
}

export function socketCredentialFields(credential: SocketCredential | null): SocketCredential {
  const { token, password, ticket, dpop } = credential ?? {};
  return {
    ...(token ? { token } : {}),
    ...(password ? { password } : {}),
    ...(ticket ? { ticket, dpop } : {}),
  };
}

/** Runs `send` with what one socket may present; a used or expired ticket gets one more try. */
export function presentCredential<T>(
  credential: GatewayCredential | null,
  send: (credential: SocketCredential | null) => Promise<T>,
): Promise<T> {
  return credential?.token && credential.keys
    ? credential.keys.connect(credential.token, send)
    : send(credential);
}

export async function forgetRejectedPersonCredential(
  error: unknown,
  credential: GatewayCredential | null | undefined,
): Promise<void> {
  if (hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED'))
    await credential?.forgetLegacyPerson?.();
}

/** Only a caller-selected profile or explicit test credential authenticates. */
export function effectiveCredential(
  optCredential: GatewayCredential | null | undefined,
): GatewayCredential | null {
  return optCredential ?? null;
}
