// What every person sign-in method shares: field checks, the caller's own authority and the bounded
// password verification slots.
import type { PersonSessionAuthority } from '@farmslot/credential-store';
import { PASSWORD_TRANSPORT_INSECURE } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import {
  type GatewayAuthRuntime,
  type GatewayAuthSession,
  passwordTransportRefusalMessage,
} from './auth.js';

const DEFAULT_MAX_CONCURRENT_PASSWORD_VERIFICATIONS = 2;
const activePasswordVerifications = new WeakMap<GatewayAuthRuntime, number>();

function tryAcquirePasswordVerificationSlot(runtime: GatewayAuthRuntime): (() => void) | null {
  const limit = Math.max(
    1,
    runtime.maxConcurrentPasswordVerifications ?? DEFAULT_MAX_CONCURRENT_PASSWORD_VERIFICATIONS,
  );
  const current = activePasswordVerifications.get(runtime) ?? 0;
  if (current >= limit) return null;
  activePasswordVerifications.set(runtime, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const active = activePasswordVerifications.get(runtime) ?? 0;
    if (active <= 1) activePasswordVerifications.delete(runtime);
    else activePasswordVerifications.set(runtime, active - 1);
  };
}

export function rateLimited(): GatewayMethodError {
  return new GatewayMethodError(
    'AUTH_RATE_LIMITED',
    'Too many sign-in attempts. Try again shortly.',
  );
}

/** Runs one derivation in a gateway-wide slot, or refuses while all of them are busy. */
export async function withPasswordVerificationSlot<T>(
  runtime: GatewayAuthRuntime,
  verify: () => Promise<T>,
  onBusy?: () => void,
): Promise<T> {
  const release = tryAcquirePasswordVerificationSlot(runtime);
  if (!release) {
    onBusy?.();
    throw rateLimited();
  }
  try {
    return await verify();
  } finally {
    release();
  }
}

export function assertPasswordTransport(runtime: GatewayAuthRuntime, isProtected: boolean): void {
  if (!isProtected)
    throw new GatewayMethodError(
      PASSWORD_TRANSPORT_INSECURE,
      passwordTransportRefusalMessage(runtime.store.env),
    );
}

export function personAuthority(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  purpose = 'manage signed-in devices',
): PersonSessionAuthority {
  const resolved = runtime.resolver.resolveSessionPrincipal(session);
  const reference = session.authentication;
  if (!resolved.ok)
    throw new GatewayMethodError(
      'AUTH_SESSION_ENDED',
      'Your device sign-in has ended. Sign in again.',
    );
  if (resolved.principal.subject.type !== 'person' || reference?.kind !== 'person-session')
    throw new GatewayMethodError('AUTH_PERSON_REQUIRED', `Sign in as a person to ${purpose}.`);
  return {
    principalId: resolved.principal.id,
    principalGeneration: resolved.principal.generation ?? 0,
    sessionId: reference.sessionId,
    accessId: reference.accessId,
  };
}

export function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw invalid();
  return value.trim();
}

/** A password is compared exactly as typed: never trimmed. */
export function password(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096) throw invalid();
  return value;
}

export function invalid(): GatewayMethodError {
  return new GatewayMethodError('INVALID_PARAMS', 'Provide the required sign-in or device fields.');
}
