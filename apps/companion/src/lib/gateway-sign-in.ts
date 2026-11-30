import {
  exchangeSignInSecret,
  type GatewayAuthConnectResult,
  hasAuthErrorCode,
  Methods,
  parsePasswordTransportUrl,
  parsePersonSessionGrant,
  PASSWORD_TRANSPORT_INSECURE,
  passwordTransportMessage,
  type PersonSessionAuth,
  type PersonSessionGrant,
  type PersonSignInSecret,
  readSignInSecret,
  type ResponseFrame,
} from '@farmslot/protocol';

import { isGatewayAuthConnectResult, testGatewayConnection } from './gateway-connection-test';
import { pairingWebSocketConnectionError } from './gateway-pairing-errors';
import {
  type GatewayProfile,
  type GatewayProfileAuthMode,
  restoreGatewayProfileLogin,
} from './gateway-profiles';

/** How the one sign-in field is saved: nothing, a service token, or a device session. */
export type CompanionSignInPlan =
  | { kind: 'none' }
  | { kind: 'token'; token: string }
  | { kind: 'session'; reading: PersonSignInSecret };

export function companionSignInPlan(secret: string, username?: string): CompanionSignInPlan {
  if (!secret.trim()) return { kind: 'none' };
  const reading = readSignInSecret(secret, username);
  return 'credential' in reading
    ? { kind: 'token', token: reading.credential }
    : { kind: 'session', reading };
}

export interface CompanionDeviceSignIn {
  personSession: PersonSessionAuth;
  verification: GatewayAuthConnectResult;
  /** Signs the new device session out again, for a grant the profile could not keep. */
  discard: () => Promise<void>;
}

const SIGN_IN_TIMEOUT_MS = 20_000;
/** The only methods a sign-in socket sends: commands, never cached resource reads. */
type SignInMethod =
  | typeof Methods.AUTH_SESSION_EXCHANGE
  | typeof Methods.AUTH_CONNECT
  | typeof Methods.AUTH_SESSION_REVOKE;
type SignInRequest = (method: SignInMethod, params: unknown) => Promise<unknown>;

/** Runs requests on one short-lived socket and closes it when `run` settles. */
function withSignInSocket<T>(
  url: string,
  run: (request: SignInRequest, connectedUrl: string) => Promise<T>,
): Promise<T> {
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
    const request: SignInRequest = (method, params) =>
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
      const connectedUrl = typeof ws.url === 'string' && ws.url ? ws.url : url;
      run(request, connectedUrl).then(
        (result) => settle(() => resolve(result)),
        (error: unknown) => settle(() => reject(error)),
      );
    };
  });
}

export interface CompanionNativeRuntime {
  platformOs?: string;
  nativeRuntimeVersion?: string | null;
}

/**
 * Returns whether an Android binary's native runtimeVersion includes the withNoWebSocketRedirects
 * OkHttp protection (introduced in 0.12.0-native.1 and carried forward by every version > 0.12.0).
 */
export function hasAndroidNoWebSocketRedirectsRuntime(
  runtimeVersion: string | null | undefined,
): boolean {
  if (!runtimeVersion) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-native\.(\d+))?$/u.exec(runtimeVersion.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const nativeRev = match[4] ? Number(match[4]) : 0;
  if (major > 0) return true;
  if (minor > 12) return true;
  if (minor < 12) return false;
  if (patch > 0) return true;
  return nativeRev >= 1;
}

/** Fails closed on Android binaries built before native WebSocket redirect protection existed. */
export function assertAndroidPasswordSignInSupported(runtime: CompanionNativeRuntime): void {
  if (runtime.platformOs !== 'android') return;
  if (!hasAndroidNoWebSocketRedirectsRuntime(runtime.nativeRuntimeVersion)) {
    throw Object.assign(
      new Error(
        'Update the Farmslot Android app before signing in with a password. Use a pairing code or token on this build.',
      ),
      { code: PASSWORD_TRANSPORT_INSECURE },
    );
  }
}

async function readCompanionNativeRuntime(): Promise<CompanionNativeRuntime> {
  let platformOs: string | undefined;
  try {
    const rn = (await import('react-native')) as { Platform?: { OS?: string } };
    platformOs = rn.Platform?.OS;
  } catch {
    // Pure Node unit tests without react-native do not run on Android.
    return {};
  }
  if (platformOs !== 'android') return { platformOs };
  try {
    const updates = (await import('expo-updates')) as { runtimeVersion?: string | null };
    return { platformOs, nativeRuntimeVersion: updates.runtimeVersion ?? null };
  } catch {
    // Fail closed on Android if native runtime metadata cannot be verified.
    return { platformOs, nativeRuntimeVersion: null };
  }
}

/**
 * Exchanges a typed password or pairing code for a device session over one unauthenticated
 * socket, then verifies the access token. The typed secret is sent once and never stored; a
 * password is refused before opening a socket unless the URL is strictly valid and protects it in
 * transit (and on Android, the native binary includes OkHttp redirect protection).
 */
export async function exchangeCompanionSignIn(
  url: string,
  reading: PersonSignInSecret,
  runtime?: CompanionNativeRuntime,
): Promise<CompanionDeviceSignIn> {
  let targetUrl = url;
  if ('password' in reading) {
    assertAndroidPasswordSignInSupported(runtime ?? (await readCompanionNativeRuntime()));
    const parsed = parsePasswordTransportUrl(url);
    if (!parsed || !parsed.protected) {
      throw Object.assign(new Error(passwordTransportMessage()), {
        code: PASSWORD_TRANSPORT_INSECURE,
      });
    }
    // Open the exact canonicalized URL that passed strict host/scheme validation.
    targetUrl = parsed.canonicalUrl;
  }
  let discard: (() => Promise<void>) | undefined;
  let result: { grant: PersonSessionGrant; verification: GatewayAuthConnectResult };
  try {
    result = await withSignInSocket(targetUrl, async (request, connectedUrl) => {
      const grant = parsePersonSessionGrant(
        await exchangeSignInSecret(
          reading,
          (secret) =>
            request(Methods.AUTH_SESSION_EXCHANGE, {
              ...secret,
              deviceName: 'Mobile Companion',
              deviceKind: 'companion',
            }),
          connectedUrl,
        ),
      );
      if (!grant) throw new Error('Gateway returned an invalid person session.');
      discard = () =>
        withSignInSocket(targetUrl, async (revokeRequest) => {
          await revokeRequest(Methods.AUTH_CONNECT, {
            clientKind: 'companion',
            token: grant.accessToken,
          });
          await revokeRequest(Methods.AUTH_SESSION_REVOKE, { sessionId: grant.session.id });
        });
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
      return { grant, verification };
    });
  } catch (error) {
    if (discard) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        await discard();
      } catch (discardError) {
        throw new AggregateError(
          [error, discardError],
          `${reason} The new device session could not be signed out: ${
            discardError instanceof Error ? discardError.message : String(discardError)
          }`,
        );
      }
    }
    throw error;
  }
  return {
    personSession: { session: result.grant.session, refreshToken: result.grant.refreshToken },
    verification: result.verification,
    discard: discard!,
  };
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
  discard?: () => Promise<void>;
}

export interface CompanionSignInSaveControls {
  /** Records the SecureStore value replaced by this save so a failure can roll it back. */
  onReplace: (previous: string | null) => void;
  /** Marks durable persistence complete so post-save activation failures keep the committed login. */
  onCommitted: () => void;
}

export interface KeepCompanionSignInOptions {
  profile?: GatewayProfile;
  restore?: typeof restoreGatewayProfileLogin;
}

/**
 * Saves a sign-in. If durable persistence fails before commit, rolls back SecureStore using the
 * ownership-checked `restoreGatewayProfileLogin` before revoking the unpersisted grant. Once
 * `onCommitted` has fired, a post-save activation failure leaves the committed login intact.
 */
export async function keepCompanionSignIn(
  auth: CompanionProfileAuth,
  save: (controls: CompanionSignInSaveControls) => Promise<void>,
  options: KeepCompanionSignInOptions = {},
): Promise<void> {
  let replaced: { value: string | null } | undefined;
  let committed = false;
  try {
    await save({
      onReplace: (previous) => {
        if (!replaced) replaced = { value: previous };
      },
      onCommitted: () => {
        committed = true;
      },
    });
  } catch (error) {
    if (committed) throw error;
    const failures: unknown[] = [error];
    const reason = error instanceof Error ? error.message : String(error);
    if (replaced && options.profile) {
      const restore = options.restore ?? restoreGatewayProfileLogin;
      try {
        await restore(options.profile, replaced.value, {
          personSessionId: auth.personSession?.session.id,
          credential: auth.secret,
        });
      } catch (restoreError) {
        failures.push(restoreError);
      }
    }
    if (auth.discard) {
      try {
        await auth.discard();
      } catch (discardError) {
        failures.push(discardError);
      }
    }
    if (failures.length > 1) {
      const details = failures
        .slice(1)
        .map((cause) => (cause instanceof Error ? cause.message : String(cause)))
        .join(' ');
      throw new AggregateError(
        failures,
        `${reason} The failed sign-in could not be cleaned up: ${details}`,
      );
    }
    throw error;
  }
}

export interface CompanionSignInOptions {
  username?: string;
  /** The device session this profile already holds; a second one is refused before exchange. */
  heldSession?: PersonSessionAuth | null;
  exchange?: typeof exchangeCompanionSignIn;
  verifyUnauthenticated?: (url: string) => Promise<GatewayAuthConnectResult>;
}

export async function resolveCompanionSignIn(
  url: string,
  secret: string,
  options: CompanionSignInOptions = {},
): Promise<CompanionProfileAuth> {
  const plan = companionSignInPlan(secret, options.username);
  if (plan.kind === 'none') {
    const verify =
      options.verifyUnauthenticated ??
      ((targetUrl: string) => testGatewayConnection(targetUrl, {}));
    let verification: GatewayAuthConnectResult;
    try {
      verification = await verify(url);
    } catch (error) {
      if (
        hasAuthErrorCode(error, 'AUTH_FAILED') ||
        hasAuthErrorCode(error, 'AUTH_REQUIRED') ||
        hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED')
      ) {
        throw Object.assign(
          new Error('This gateway requires sign-in. Enter a password, pairing code, or token.'),
          { code: 'AUTH_REQUIRED' },
        );
      }
      throw error;
    }
    if (verification.authMode !== 'none') {
      throw Object.assign(
        new Error('This gateway requires sign-in. Enter a password, pairing code, or token.'),
        { code: 'AUTH_REQUIRED' },
      );
    }
    return { authMode: 'none', verification };
  }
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
  return { authMode: 'token', ...(await exchange(url, plan.reading)) };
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
