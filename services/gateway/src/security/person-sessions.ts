import {
  CredentialStoreRefusalError,
  type PersonSessionAuthority,
} from '@farmslot/credential-store';
import {
  Methods,
  parsePersonDeviceDescription,
  PASSWORD_TRANSPORT_INSECURE,
  passwordTransportMessage,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { pairingExchangePersonSession } from '../fleet/pairing.js';

import { authRateLimitApplies, type GatewayAuthRuntime, type GatewayAuthSession } from './auth.js';

export const personSessionMethods = new Set<string>([
  Methods.AUTH_SESSION_EXCHANGE,
  Methods.AUTH_SESSION_REFRESH,
  Methods.AUTH_SESSION_LIST,
  Methods.AUTH_SESSION_REVOKE,
]);

/** Authentication entry points own their credential proof, not the farm-role allowlist. */
export async function routePersonSessionMethod(
  method: string,
  value: unknown,
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  clientIp: string,
  passwordTransportProtected: boolean,
): Promise<unknown> {
  if (!isRecord(value)) throw invalid();
  const unauthenticated =
    method === Methods.AUTH_SESSION_EXCHANGE || method === Methods.AUTH_SESSION_REFRESH;
  const isPasswordAttempt =
    method === Methods.AUTH_SESSION_EXCHANGE && ('password' in value || 'principalId' in value);
  const ipRateLimited = unauthenticated && authRateLimitApplies(runtime, clientIp);
  // Always rate-limit password attempts (including on loopback) to bound scrypt work and prevent
  // local brute-force, while preserving the existing loopback exemption for token/refresh traffic.
  const limited = isPasswordAttempt || ipRateLimited;
  const bucketKey = isPasswordAttempt ? `password:${clientIp}` : clientIp;
  if (
    limited &&
    (runtime.limiter.check(bucketKey) ||
      (isPasswordAttempt && ipRateLimited && runtime.limiter.check(clientIp)))
  )
    throw new GatewayMethodError(
      'AUTH_RATE_LIMITED',
      'Too many sign-in attempts. Try again shortly.',
    );
  // Count the attempt as failed in the turn that admitted it, so concurrent attempts count
  // against the limit. Password attempts keep a separate failure budget that successful
  // token/refresh traffic or another account's valid password login cannot reset.
  if (limited) runtime.limiter.recordFailure(bucketKey);
  try {
    let result: unknown;
    switch (method) {
      case Methods.AUTH_SESSION_EXCHANGE: {
        keys(value, ['credential', 'code', 'password', 'principalId', 'deviceName', 'deviceKind']);
        const device = parsePersonDeviceDescription(value);
        const proofs = ['credential', 'code', 'password'].filter((key) => key in value);
        if (!device || proofs.length !== 1 || ('principalId' in value && !('password' in value)))
          throw invalid();
        if ('password' in value && !passwordTransportProtected)
          throw new GatewayMethodError(PASSWORD_TRANSPORT_INSECURE, passwordTransportMessage());
        if ('password' in value)
          result = await runtime.writer.exchangePersonPassword({
            password: password(value.password),
            ...('principalId' in value ? { principalId: text(value.principalId) } : {}),
            device,
          });
        else
          result =
            'credential' in value
              ? await runtime.writer.exchangePersonCredential(text(value.credential), device)
              : await pairingExchangePersonSession(text(value.code), device, runtime);
        break;
      }
      case Methods.AUTH_SESSION_REFRESH:
        keys(value, ['refreshToken']);
        result = await runtime.writer.refreshPersonSession(text(value.refreshToken));
        break;
      case Methods.AUTH_SESSION_LIST:
        keys(value, []);
        result = { sessions: runtime.writer.listPersonSessions(personAuthority(runtime, session)) };
        break;
      case Methods.AUTH_SESSION_REVOKE:
        keys(value, ['sessionId']);
        result = {
          session: runtime.writer.revokePersonSession(
            personAuthority(runtime, session),
            text(value.sessionId),
          ),
        };
        break;
      default:
        throw new GatewayMethodError('METHOD_NOT_FOUND', 'Unknown person-session method.');
    }
    if (limited) {
      if (isPasswordAttempt) runtime.limiter.release(bucketKey);
      else runtime.limiter.reset(bucketKey);
    }
    return result;
  } catch (error) {
    if (error instanceof CredentialStoreRefusalError) {
      if (limited && isPasswordAttempt && error.diagnostic === 'PRINCIPAL_REQUIRED') {
        runtime.limiter.release(bucketKey);
      }
      throw new GatewayMethodError(error.diagnostic ?? 'AUTH_FAILED', error.message);
    }
    throw error;
  }
}

function personAuthority(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
): PersonSessionAuthority {
  const resolved = runtime.resolver.resolveSessionPrincipal(session);
  const reference = session.authentication;
  if (!resolved.ok)
    throw new GatewayMethodError(
      'AUTH_SESSION_ENDED',
      'Your device sign-in has ended. Sign in again.',
    );
  if (resolved.principal.subject.type !== 'person' || reference?.kind !== 'person-session')
    throw new GatewayMethodError(
      'AUTH_PERSON_REQUIRED',
      'Sign in as a person to manage signed-in devices.',
    );
  return {
    principalId: resolved.principal.id,
    principalGeneration: resolved.principal.generation ?? 0,
    sessionId: reference.sessionId,
    accessId: reference.accessId,
  };
}

function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw invalid();
  return value.trim();
}

/** A password is compared exactly as typed: never trimmed. */
function password(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096) throw invalid();
  return value;
}

function invalid(): GatewayMethodError {
  return new GatewayMethodError('INVALID_PARAMS', 'Provide the required sign-in or device fields.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
