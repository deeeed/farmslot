// The auth.github.* methods. Like the other sign-in methods they own their proof, so they run before
// farm-role authorization.
import {
  CredentialStoreRefusalError,
  type FreshPersonProof,
  verifyPersonProof,
} from '@farmslot/credential-store';
import {
  type GitHubLinkCompleteResult,
  type GitHubSignInProof,
  type GitHubSignInStartParams,
  type GitHubSignInStartResult,
  isRecord,
  Methods,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import {
  GatewayAuthRateLimiter,
  type GatewayAuthRuntime,
  type GatewayAuthSession,
} from '../security/auth.js';
import {
  assertPasswordTransport,
  invalid,
  keys,
  password,
  personAuthority,
  rateLimited,
  text,
  withPasswordVerificationSlot,
} from '../security/person-request.js';

import type { LinkingPerson } from './sign-in.js';

export const gitHubIdentityMethods: ReadonlySet<string> = new Set([
  Methods.AUTH_GITHUB_START,
  Methods.AUTH_GITHUB_LINK_START,
  Methods.AUTH_GITHUB_LINK_COMPLETE,
]);

/** Starting costs memory, not a secret check, so its budget is its own and holds on loopback too. */
const startLimiter = new GatewayAuthRateLimiter(20, 60_000);

/** base64url of 32 bytes: a SHA-256 challenge, a verifier or a one-use code. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;

export interface GitHubMethodCaller {
  runtime: GatewayAuthRuntime;
  session: GatewayAuthSession;
  clientIp: string;
  passwordTransportProtected: boolean;
}

function token(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN.test(value)) throw invalid();
  return value;
}

export function gitHubProof(value: unknown): GitHubSignInProof {
  if (!isRecord(value)) throw invalid();
  keys(value, ['code', 'verifier']);
  return { code: token(value.code), verifier: token(value.verifier) };
}

function startParams(value: Record<string, unknown>): GitHubSignInStartParams {
  return { challenge: token(value.challenge), returnTarget: text(value.returnTarget) };
}

export async function routeGitHubIdentityMethod(
  method: string,
  value: Record<string, unknown>,
  caller: GitHubMethodCaller,
): Promise<GitHubSignInStartResult | GitHubLinkCompleteResult> {
  try {
    if (method === Methods.AUTH_GITHUB_START) {
      keys(value, ['challenge', 'returnTarget']);
      if (startLimiter.check(caller.clientIp)) throw rateLimited();
      startLimiter.recordFailure(caller.clientIp);
      return caller.runtime.github.attempts.start(startParams(value));
    }
    if (method === Methods.AUTH_GITHUB_LINK_START) return await startLink(value, caller);
    return completeLink(value, caller);
  } catch (error) {
    if (error instanceof CredentialStoreRefusalError)
      throw new GatewayMethodError(error.diagnostic ?? 'AUTH_FAILED', error.message);
    throw error;
  }
}

/** The session this link belongs to; another device of the same person cannot finish it. */
function linkingPerson(caller: GitHubMethodCaller): LinkingPerson {
  const { principalId, principalGeneration, sessionId } = personAuthority(
    caller.runtime,
    caller.session,
  );
  return { principalId, principalGeneration, sessionId };
}

async function startLink(
  value: Record<string, unknown>,
  caller: GitHubMethodCaller,
): Promise<GitHubSignInStartResult> {
  keys(value, ['challenge', 'returnTarget', 'password', 'credential']);
  const { runtime } = caller;
  const params = startParams(value);
  const person = linkingPerson(caller);
  if ('password' in value === 'credential' in value) throw invalid();
  const proof: FreshPersonProof =
    'password' in value
      ? { password: password(value.password) }
      : { credential: text(value.credential) };
  if ('password' in proof) assertPasswordTransport(runtime, caller.passwordTransportProtected);
  // The same budget as password sign-in: this is another place to guess one.
  const bucket = `password:${caller.clientIp}`;
  if (runtime.limiter.check(bucket)) throw rateLimited();
  const reservation = runtime.limiter.recordFailure(bucket);
  const verified = await withPasswordVerificationSlot(
    runtime,
    () => verifyPersonProof(runtime.store.snapshot(), person, proof),
    () => runtime.limiter.release(reservation),
  );
  if (!verified)
    throw new GatewayMethodError('AUTH_FAILED', 'That is not your current password or credential.');
  runtime.limiter.release(reservation);
  return runtime.github.attempts.start(params, person);
}

function completeLink(
  value: Record<string, unknown>,
  caller: GitHubMethodCaller,
): GitHubLinkCompleteResult {
  const person = linkingPerson(caller);
  const member = caller.runtime.github.attempts.redeem(gitHubProof(value), person);
  const { login } = caller.runtime.github.writer.link(person, member);
  return { github: { login } };
}
