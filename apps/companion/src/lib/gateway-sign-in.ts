import * as reactNative from 'react-native';

import {
  connectPersonSession,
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
import { signInDeviceKeys } from './gateway-device-keys';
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
      try {
        ws.close();
      } catch {
        // Native sockets can throw if closed before completing the handshake.
      }
      finish();
    };
    const timer = setTimeout(
      () => settle(() => reject(pairingWebSocketConnectionError(url))),
      SIGN_IN_TIMEOUT_MS,
    );
    const request: SignInRequest = (method, params) =>
      new Promise((done, fail) => {
        if (settled) {
          fail(new Error('Sign-in connection already closed.'));
          return;
        }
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
      if (settled) return;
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
      if (settled) {
        try {
          ws.close();
        } catch {
          // Ignore close errors on a late socket that opened after timeout or settlement.
        }
        return;
      }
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
  /** Compiled-in native Android capability exposed by FarmslotWebSocketSecurityModule. */
  nativeWebSocketRedirectsDisabled?: boolean;
}

const VERIFIED_NON_ANDROID_PLATFORMS = new Set(['ios', 'web', 'macos', 'windows']);

/**
 * Fails closed on Android binaries built without native OkHttp WebSocket redirect protection,
 * AND whenever the Companion runtime platform cannot be verified (never silently treating an
 * unknown or failed `react-native` lookup as non-Android).
 */
export function assertAndroidPasswordSignInSupported(runtime: CompanionNativeRuntime): void {
  if (runtime.platformOs && VERIFIED_NON_ANDROID_PLATFORMS.has(runtime.platformOs)) return;
  if (runtime.platformOs === 'android') {
    if (runtime.nativeWebSocketRedirectsDisabled !== true) {
      throw Object.assign(
        new Error(
          'Update or rebuild the Farmslot Android app before signing in with a password. Use a pairing code or token on this build.',
        ),
        { code: PASSWORD_TRANSPORT_INSECURE },
      );
    }
    return;
  }
  throw Object.assign(
    new Error(
      'Unable to verify native WebSocket redirect protection on this runtime. Use a pairing code or token.',
    ),
    { code: PASSWORD_TRANSPORT_INSECURE },
  );
}

export interface CompanionReactNativeRuntimeModule {
  Platform?: { OS?: string };
  NativeModules?: unknown;
}

function readNativeWebSocketRedirectsDisabled(nativeModules: unknown): boolean {
  if (typeof nativeModules !== 'object' || nativeModules === null) return false;
  const securityModule: unknown = Reflect.get(nativeModules, 'FarmslotWebSocketSecurity');
  if (typeof securityModule !== 'object' || securityModule === null) return false;
  if (Reflect.get(securityModule, 'redirectsDisabled') === true) return true;
  const getConstants: unknown = Reflect.get(securityModule, 'getConstants');
  if (typeof getConstants !== 'function') return false;
  const constants: unknown = getConstants.call(securityModule);
  return (
    typeof constants === 'object' &&
    constants !== null &&
    Reflect.get(constants, 'redirectsDisabled') === true
  );
}

/**
 * Resolves the native runtime capability for Android OkHttp redirect protection.
 * Fails closed whenever `react-native` cannot be imported, `Platform.OS` is missing, or reading
 * `NativeModules.FarmslotWebSocketSecurity` / `getConstants()` throws.
 */
export async function resolveCompanionNativeRuntime(
  loadReactNative: () => Promise<CompanionReactNativeRuntimeModule> = async () => ({
    Platform: reactNative.Platform,
    NativeModules: reactNative.NativeModules,
  }),
): Promise<CompanionNativeRuntime> {
  let rn: CompanionReactNativeRuntimeModule;
  try {
    rn = await loadReactNative();
  } catch {
    return { platformOs: 'unknown', nativeWebSocketRedirectsDisabled: false };
  }
  const platformOs = typeof rn.Platform?.OS === 'string' && rn.Platform.OS ? rn.Platform.OS : null;
  if (!platformOs) return { platformOs: 'unknown', nativeWebSocketRedirectsDisabled: false };
  if (platformOs !== 'android') return { platformOs };
  try {
    return {
      platformOs: 'android',
      nativeWebSocketRedirectsDisabled: readNativeWebSocketRedirectsDisabled(rn.NativeModules),
    };
  } catch {
    return { platformOs: 'android', nativeWebSocketRedirectsDisabled: false };
  }
}

async function readCompanionNativeRuntime(): Promise<CompanionNativeRuntime> {
  return resolveCompanionNativeRuntime();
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
      const keys = await signInDeviceKeys(targetUrl);
      const grant = parsePersonSessionGrant(
        await exchangeSignInSecret(
          reading,
          (secret) => {
            const exchange = (proof: { dpop?: string }) =>
              request(Methods.AUTH_SESSION_EXCHANGE, {
                ...secret,
                deviceName: 'Mobile Companion',
                deviceKind: 'companion',
                ...proof,
              });
            return keys ? keys.exchange(exchange) : exchange({});
          },
          connectedUrl,
        ),
      );
      if (!grant) throw new Error('Gateway returned an invalid person session.');
      const connect = (send: SignInRequest) =>
        connectPersonSession(grant.session, keys, grant.accessToken, (credential) =>
          send(Methods.AUTH_CONNECT, { clientKind: 'companion', ...credential }),
        );
      discard = () =>
        withSignInSocket(targetUrl, async (revokeRequest) => {
          await connect(revokeRequest);
          await revokeRequest(Methods.AUTH_SESSION_REVOKE, { sessionId: grant.session.id });
        });
      const verification = await connect(request);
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
