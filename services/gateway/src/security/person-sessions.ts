import {
  CredentialStoreRefusalError,
  gatewaySignInMethods,
  type SessionKeyProof,
} from '@farmslot/credential-store';
import {
  type GitHubSignInProof,
  isRecord,
  Methods,
  parsePersonDeviceDescription,
  type PersonDeviceDescription,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { pairingExchangePersonSession } from '../fleet/pairing.js';
import {
  gitHubIdentityMethods,
  gitHubProof,
  routeGitHubIdentityMethod,
} from '../github-identity/methods.js';
import { redeemNodeEnrollment } from '../node-enrollment/service.js';

import { authRateLimitApplies, type GatewayAuthRuntime, type GatewayAuthSession } from './auth.js';
import { keyRequired, socketKeyProof } from './dpop.js';
import {
  assertPasswordTransport,
  invalid,
  keys,
  password,
  personAuthority,
  rateLimited,
  text,
  withPasswordVerificationSlot,
} from './person-request.js';

export const personSessionMethods = new Set<string>([
  Methods.AUTH_SESSION_EXCHANGE,
  Methods.AUTH_SESSION_REFRESH,
  Methods.AUTH_SESSION_LIST,
  Methods.AUTH_SESSION_REVOKE,
  Methods.NODE_ENROLLMENT_REDEEM,
  ...gitHubIdentityMethods,
]);

/** Authentication entry points own their credential proof, not the farm-role allowlist. */
export async function routePersonSessionMethod(
  method: string,
  value: unknown,
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
  clientIp: string,
  passwordTransportProtected: boolean,
  host?: string,
): Promise<unknown> {
  if (!isRecord(value)) throw invalid();
  if (method === Methods.NODE_ENROLLMENT_REDEEM)
    return redeemNodeEnrollment(value, runtime, passwordTransportProtected);
  if (gitHubIdentityMethods.has(method))
    return routeGitHubIdentityMethod(method, value, {
      runtime,
      session,
      clientIp,
      passwordTransportProtected,
    });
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
    throw rateLimited();
  // Count the attempt as failed in the turn that admitted it, so concurrent attempts count
  // against the limit. Password attempts keep a separate failure budget that successful
  // token/refresh traffic or another account's valid password login cannot reset.
  const reservation = limited ? runtime.limiter.recordFailure(bucketKey) : undefined;
  try {
    let result: unknown;
    switch (method) {
      case Methods.AUTH_SESSION_EXCHANGE: {
        result = await exchange(runtime, value, passwordTransportProtected, host, () => {
          // Refund this IP's admission when shedding global concurrency load so legitimate clients
          // are not locked out by distributed password traffic.
          if (reservation) runtime.limiter.release(reservation);
        });
        break;
      }
      case Methods.AUTH_SESSION_REFRESH:
        keys(value, ['refreshToken']);
        // A bound session is refused in the store: it refreshes over HTTP, where it proves its key.
        result = await runtime.writer.refreshPersonSession(
          text(value.refreshToken),
          async (person) => {
            if (runtime.dpop.mode === 'required')
              throw await keyRequired(runtime.dpop, person.deviceKind);
            await runtime.github.checkBeforeRefresh(person);
          },
        );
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
      if (isPasswordAttempt && reservation) runtime.limiter.release(reservation);
      else runtime.limiter.reset(bucketKey);
    }
    return result;
  } catch (error) {
    if (error instanceof CredentialStoreRefusalError) {
      if (
        limited &&
        isPasswordAttempt &&
        reservation &&
        error.diagnostic === 'PRINCIPAL_REQUIRED'
      ) {
        runtime.limiter.release(reservation);
      }
      throw new GatewayMethodError(
        error.diagnostic ?? 'AUTH_FAILED',
        error.message,
        // A signed-out client offers the ways to sign in again, as after an `auth.connect` refusal.
        unauthenticated
          ? { details: { signIn: gatewaySignInMethods(runtime.store.snapshot()) } }
          : undefined,
      );
    }
    throw error;
  }
}

async function exchange(
  runtime: GatewayAuthRuntime,
  value: Record<string, unknown>,
  passwordTransportProtected: boolean,
  host: string | undefined,
  onBusy: () => void,
): Promise<unknown> {
  keys(value, [
    'credential',
    'code',
    'password',
    'github',
    'principalId',
    'deviceName',
    'deviceKind',
    ...(runtime.dpop.mode === 'off' ? [] : ['dpop']),
  ]);
  const device = parsePersonDeviceDescription(value);
  const proofs = ['credential', 'code', 'password', 'github'].filter((key) => key in value);
  if (!device || proofs.length !== 1 || ('principalId' in value && !('password' in value)))
    throw invalid();
  // Decided before a one-time code is spent. No `ath`: a hash of a typed password could be guessed.
  const key =
    'dpop' in value
      ? socketKeyProof(runtime.dpop, value.dpop, Methods.AUTH_SESSION_EXCHANGE, host)
      : undefined;
  if (!key && runtime.dpop.mode === 'required')
    throw await keyRequired(runtime.dpop, device.deviceKind);
  if ('credential' in value)
    return runtime.writer.exchangePersonCredential(text(value.credential), device, key);
  if ('code' in value) return pairingExchangePersonSession(text(value.code), device, runtime, key);
  if ('github' in value) return exchangeGitHub(runtime, gitHubProof(value.github), device, key);
  assertPasswordTransport(runtime, passwordTransportProtected);
  // Reject before taking a global scrypt slot when no password is configured on this gateway.
  if (!gatewaySignInMethods(runtime.store.snapshot()).passwordEnabled)
    throw new GatewayMethodError('AUTH_FAILED', 'Person sign-in failed.');
  return withPasswordVerificationSlot(
    runtime,
    () =>
      runtime.writer.exchangePersonPassword({
        password: password(value.password),
        ...('principalId' in value ? { principalId: text(value.principalId) } : {}),
        device,
        key,
      }),
    onBusy,
  );
}

function exchangeGitHub(
  runtime: GatewayAuthRuntime,
  proof: GitHubSignInProof,
  device: PersonDeviceDescription,
  key?: SessionKeyProof,
): Promise<unknown> {
  return runtime.github.writer.signIn(runtime.github.attempts.redeem(proof), device, key);
}
