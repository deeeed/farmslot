import {
  exchangeSignInAttempts,
  type GatewayAuthConnectResult,
  Methods,
  parsePersonSessionGrant,
  type PersonSessionAuth,
  type PersonSignInSecret,
  type ResponseFrame,
  signInAttempts,
} from '@farmslot/protocol';

import { isGatewayAuthConnectResult } from './gateway-connection-test';
import { pairingWebSocketConnectionError } from './gateway-pairing-errors';
import type { GatewayProfileAuthMode } from './gateway-profiles';

/** How the one sign-in field is saved: nothing, a service token, or a device session. */
export type CompanionSignInPlan =
  | { kind: 'none' }
  | { kind: 'token'; token: string }
  | { kind: 'session'; attempts: PersonSignInSecret[] };

export function companionSignInPlan(secret: string, username?: string): CompanionSignInPlan {
  if (!secret.trim()) return { kind: 'none' };
  const attempts = signInAttempts(secret, username);
  const [first] = attempts;
  return first && 'credential' in first
    ? { kind: 'token', token: first.credential }
    : { kind: 'session', attempts };
}

export interface CompanionDeviceSignIn {
  personSession: PersonSessionAuth;
  verification: GatewayAuthConnectResult;
}

const SIGN_IN_TIMEOUT_MS = 20_000;

/**
 * Exchanges a typed password or pairing code for a device session over one unauthenticated
 * socket, then verifies the access token. The typed secret is sent once and never stored.
 */
export function exchangeCompanionSignIn(
  url: string,
  attempts: readonly PersonSignInSecret[],
): Promise<CompanionDeviceSignIn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map<string, (frame: ResponseFrame) => void>();
    let sequence = 0;
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      finish();
    };
    const timer = setTimeout(
      () => settle(() => reject(pairingWebSocketConnectionError(url))),
      SIGN_IN_TIMEOUT_MS,
    );
    const request = (method: string, params: unknown): Promise<unknown> =>
      new Promise((done, fail) => {
        const id = `sign-in-${++sequence}`;
        pending.set(id, (frame) =>
          frame.ok
            ? done(frame.payload)
            : fail(
                Object.assign(new Error(frame.error?.message ?? 'Sign-in failed.'), {
                  code: frame.error?.code,
                }),
              ),
        );
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    ws.onmessage = (event: MessageEvent) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        settle(() => reject(new Error('Gateway returned a malformed sign-in response.')));
        return;
      }
      if (!isResponseFrame(frame)) return;
      const handler = pending.get(frame.id);
      pending.delete(frame.id);
      handler?.(frame);
    };
    ws.onerror = () => settle(() => reject(pairingWebSocketConnectionError(url)));
    ws.onclose = () =>
      settle(() => reject(new Error('The gateway closed the connection during sign-in.')));
    ws.onopen = () => {
      void (async () => {
        const grant = parsePersonSessionGrant(
          await exchangeSignInAttempts(
            attempts,
            (secret) =>
              request(Methods.AUTH_SESSION_EXCHANGE, {
                ...secret,
                deviceName: 'Mobile Companion',
                deviceKind: 'companion',
              }),
            url,
          ),
        );
        if (!grant) throw new Error('Gateway returned an invalid person session.');
        const verification = await request(Methods.AUTH_CONNECT, {
          clientKind: 'companion',
          token: grant.accessToken,
        });
        if (
          !isGatewayAuthConnectResult(verification) ||
          verification.principal?.subjectKind !== 'person' ||
          verification.principal.id !== grant.session.principalId
        )
          throw new Error('The gateway did not verify this person sign-in.');
        return {
          personSession: { session: grant.session, refreshToken: grant.refreshToken },
          verification,
        };
      })().then(
        (result) => settle(() => resolve(result)),
        (error: unknown) => settle(() => reject(error)),
      );
    };
  });
}

/** An empty field must not silently sign out a profile that signs in today. */
export function signInFieldMissing(
  current: GatewayProfileAuthMode | undefined,
  secret: string,
): boolean {
  return !secret.trim() && current !== undefined && current !== 'none';
}

/** What a profile saves from the sign-in field. A password or code never appears here. */
export interface CompanionProfileAuth {
  authMode: GatewayProfileAuthMode;
  secret?: string;
  personSession?: PersonSessionAuth;
  verification?: GatewayAuthConnectResult;
}

export interface CompanionSignInOptions {
  username?: string;
  /** The device session this profile already holds; a second one is refused before exchange. */
  heldSession?: PersonSessionAuth | null;
  exchange?: typeof exchangeCompanionSignIn;
}

export async function resolveCompanionSignIn(
  url: string,
  secret: string,
  options: CompanionSignInOptions = {},
): Promise<CompanionProfileAuth> {
  const plan = companionSignInPlan(secret, options.username);
  if (plan.kind === 'none') return { authMode: 'none' };
  if (plan.kind === 'token') return { authMode: 'token', secret: plan.token };
  // Checked before a password is sent or a one-time code is spent: the save would refuse it.
  if (options.heldSession)
    throw Object.assign(
      new Error('Sign out this device from the profile before signing in again.'),
      {
        code: 'AUTH_SESSION_HELD',
      },
    );
  const exchange = options.exchange ?? exchangeCompanionSignIn;
  return { authMode: 'token', ...(await exchange(url, plan.attempts)) };
}

function isResponseFrame(value: unknown): value is ResponseFrame {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'res' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'ok' in value &&
    typeof value.ok === 'boolean'
  );
}
