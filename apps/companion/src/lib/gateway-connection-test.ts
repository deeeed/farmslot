import {
  type GatewayAuthConnectResult,
  type GatewayPingResult,
  hasAuthErrorCode,
  Methods,
  PersonSessionClient,
  PersonSessionEndedError,
  type RequestFrame,
  SocketOpenGate,
} from '@farmslot/protocol';

import { gatewayDeviceKeys } from './gateway-device-keys';
import type { GatewayAuthCredentials } from './gateway-http-auth';
import { mobileGatewayProfileUrlError } from './gateway-profile-validation';

export interface GatewayConnectionTestResult extends GatewayAuthConnectResult {
  latencyMs: number;
  gatewayPingSupported: boolean;
  compatibilityHint?: string;
}

export interface GatewayConnectionTestTimeouts {
  connectMs?: number;
  pingMs?: number;
}

export const LEGACY_GATEWAY_COMPATIBILITY_HINT =
  'Connected to an older gateway without gateway.ping; update Farmslot for active liveness checks.';

const CONNECTION_TEST_TIMEOUT = 8_000;
const PING_TEST_TIMEOUT = 5_000;

export function testGatewayConnection(
  url: string,
  auth: GatewayAuthCredentials = {},
  timeouts: GatewayConnectionTestTimeouts = {},
): Promise<GatewayConnectionTestResult> {
  return runGatewayConnection(url, auth, timeouts, 'ping');
}

/**
 * Signs this device out of a gateway it holds a person login for, over a socket of its own: refresh,
 * connect, then revoke the device session. Works for a profile the running client is not on.
 */
export async function signOutGatewayDevice(
  url: string,
  auth: GatewayAuthCredentials,
  timeouts: GatewayConnectionTestTimeouts = {},
): Promise<void> {
  await runGatewayConnection(url, auth, timeouts, 'sign-out');
}

/** The gateway's refusal as an error that keeps its code. */
function refusal(value: unknown, fallback: string): Error {
  const body = isRecord(value) ? value : {};
  return Object.assign(new Error(typeof body.message === 'string' ? body.message : fallback), {
    code: body.code,
  });
}

/** Creates a person-session client bound to the test socket's open gate and request map. */
function createConnectionTestPersonClient(
  url: string,
  auth: GatewayAuthCredentials,
  ws: WebSocket,
  gate: SocketOpenGate,
  isSettled: () => boolean,
  registerRequest: (
    id: string,
    handlers: { resolve: (value: unknown) => void; reject: (error: Error) => void },
  ) => void,
  nextId: () => string,
): PersonSessionClient | null {
  if (!auth.sessionStorage) return null;
  return new PersonSessionClient({
    storage: auth.sessionStorage,
    keys: gatewayDeviceKeys(url),
    request: async (method, params) => {
      const openWait = gate.wait();
      if (openWait) await openWait;
      return new Promise((resolve, reject) => {
        if (isSettled()) {
          reject(new Error('Gateway connection test ended.'));
          return;
        }
        const id = nextId();
        registerRequest(id, { resolve, reject });
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    },
  });
}

/** Overlaps person-session restore and HTTP DPoP refresh with opening the test WebSocket. */
function prepareConnectionTestPersonAuth(
  person: PersonSessionClient,
  gate: SocketOpenGate,
  auth: GatewayAuthCredentials,
  onAccessToken: (token: string) => void,
  onReady: () => void,
  onError: (error: Error) => void,
): void {
  (async () => {
    await person.restore();
    if (person.session) onAccessToken(await person.accessToken(true));
    else {
      const openWait = gate.wait();
      if (openWait) await openWait;
      if (auth.personSessionRequired && !auth.explicitPersonSignIn)
        throw new PersonSessionEndedError();
    }
    onReady();
  })().catch((error: unknown) =>
    onError(error instanceof Error ? error : new Error('Gateway sign-in failed.')),
  );
}

function runGatewayConnection(
  url: string,
  auth: GatewayAuthCredentials,
  timeouts: GatewayConnectionTestTimeouts,
  afterAuth: 'ping' | 'sign-out',
): Promise<GatewayConnectionTestResult> {
  const urlError = mobileGatewayProfileUrlError(url);
  if (urlError) return Promise.reject(new Error(urlError));

  const connectTimeout = timeouts.connectMs ?? CONNECTION_TEST_TIMEOUT;
  const pingTimeout = timeouts.pingMs ?? PING_TEST_TIMEOUT;
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    let authResult: GatewayAuthConnectResult | null = null;
    let accessToken = auth.token;
    let sessionRequestId = 0;
    const sessionRequests = new Map<
      string,
      { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    const ws = new WebSocket(url);
    const gate = new SocketOpenGate();
    let timer = setTimeout(() => {
      finishWithError(
        new Error(`Gateway did not connect and authenticate within ${connectTimeout}ms`),
      );
    }, connectTimeout);

    const person = createConnectionTestPersonClient(
      url,
      auth,
      ws,
      gate,
      () => settled,
      (id, handlers) => sessionRequests.set(id, handlers),
      () => `connection-test-session-${++sessionRequestId}`,
    );
    let signingOut = false;
    const endSessionRequests = (error: Error) => {
      for (const request of sessionRequests.values()) request.reject(error);
      sessionRequests.clear();
    };
    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      gate.markClosed('Gateway connection test ended.');
      endSessionRequests(new Error('Gateway connection test ended.'));
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      return true;
    };

    const finishWithError = (error: Error) => {
      if (!finish()) return;
      reject(error);
    };

    /** Set while an `auth.connect` is unanswered; a refused ticket is retried once with a new one. */
    let authentication: { resolve: () => void; reject: (error: Error) => void } | undefined;
    const authenticateWith = async (credential: object) => {
      const openWait = gate.wait();
      if (openWait) await openWait;
      return new Promise<void>((resolve, reject) => {
        if (settled) return;
        authentication = { resolve, reject };
        const frame: RequestFrame = {
          type: 'req',
          id: 'connection-test-auth',
          method: Methods.AUTH_CONNECT,
          params: { clientKind: 'companion', ...credential },
        };
        ws.send(JSON.stringify(frame));
      });
    };
    const authenticationRefused = (error: Error) => {
      if (!hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED')) finishWithError(error);
      else if (auth.explicitPersonSignIn && auth.token && person) {
        person
          .exchange({
            credential: auth.token,
            deviceName: 'Mobile Companion',
            deviceKind: 'companion',
          })
          .then((token) => {
            accessToken = token;
            sendAuthentication();
          }, finishWithError);
      } else if (auth.sessionStorage) {
        auth.sessionStorage.save(null).then(() => finishWithError(error), finishWithError);
      } else finishWithError(error);
    };
    const sendAuthentication = () => {
      if (settled) return;
      (person?.session && accessToken
        ? person.connect(accessToken, authenticateWith)
        : authenticateWith({
            ...(accessToken ? { token: accessToken } : {}),
            ...(auth.password ? { password: auth.password } : {}),
          })
      ).catch(authenticationRefused);
    };
    ws.onopen = () => {
      gate.markOpen();
      if (!person) sendAuthentication();
    };
    if (person)
      prepareConnectionTestPersonAuth(
        person,
        gate,
        auth,
        (token) => void (accessToken = token),
        sendAuthentication,
        finishWithError,
      );

    ws.onmessage = (ev: MessageEvent) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(ev.data));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        finishWithError(new Error('Gateway returned malformed JSON.'));
        return;
      }
      if (!isRecord(parsed)) {
        finishWithError(
          new Error(
            'Gateway returned a malformed response frame. Check the gateway version and update Farmslot.',
          ),
        );
        return;
      }
      const frame = parsed;
      if (frame.type === 'event') return;
      if (frame.type !== 'res') {
        finishWithError(
          new Error(
            'Gateway returned a malformed response frame. Check the gateway version and update Farmslot.',
          ),
        );
        return;
      }
      const response = frame;
      if (typeof response.id !== 'string' || typeof response.ok !== 'boolean') {
        finishWithError(
          new Error(
            'Gateway returned a malformed response frame. Check the gateway version and update Farmslot.',
          ),
        );
        return;
      }
      const sessionRequest = sessionRequests.get(response.id);
      if (sessionRequest) {
        sessionRequests.delete(response.id);
        if (response.ok) sessionRequest.resolve(response.payload);
        else sessionRequest.reject(refusal(response.error, 'Gateway sign-in failed.'));
        return;
      }
      if (response.id !== 'connection-test-auth' && response.id !== 'connection-test-ping') {
        return;
      }
      if (!response.ok) {
        const error = refusal(response.error, 'Gateway connection test failed');
        if (response.id === 'connection-test-auth') authentication?.reject(error);
        else finishWithError(error);
        return;
      }
      if (response.id === 'connection-test-auth') {
        authentication?.resolve();
        if (isRecord(response.payload) && response.payload.ok === false) {
          finishWithError(new Error('Gateway authentication failed'));
          return;
        }
        if (!isGatewayAuthConnectResult(response.payload)) {
          finishWithError(
            new Error(
              'Gateway returned a malformed authentication response. Check the gateway version and update Farmslot.',
            ),
          );
          return;
        }
        if (
          response.payload.authMode !== 'none' &&
          response.payload.principal?.subjectKind === 'person' &&
          !person?.session
        ) {
          const error = new PersonSessionEndedError();
          if (!auth.explicitPersonSignIn && auth.sessionStorage)
            auth.sessionStorage.save(null).then(() => finishWithError(error), finishWithError);
          else finishWithError(error);
          return;
        }
        authResult = response.payload;
        if (afterAuth === 'sign-out') {
          clearTimeout(timer);
          timer = setTimeout(() => {
            finishWithError(new Error(`Gateway did not confirm sign-out within ${pingTimeout}ms`));
          }, pingTimeout);
          const signedIn = authResult;
          signingOut = true;
          (person?.session
            ? person.signOut()
            : Promise.reject(new Error('This profile has no device sign-in to end.'))
          ).then(
            () => {
              if (!finish()) return;
              resolve({
                ...signedIn,
                latencyMs: Date.now() - startedAt,
                gatewayPingSupported: false,
              });
            },
            (error: unknown) =>
              finishWithError(
                error instanceof Error ? error : new Error('Gateway sign-out failed.'),
              ),
          );
          return;
        }
        if (!gatewaySupportsPing(authResult)) {
          if (!finish()) return;
          resolve({
            ...authResult,
            latencyMs: Date.now() - startedAt,
            gatewayPingSupported: false,
            compatibilityHint:
              authResult.capabilities.gatewayPing === false
                ? 'Connected; active ping checks are unavailable to this account.'
                : LEGACY_GATEWAY_COMPATIBILITY_HINT,
          });
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => {
          finishWithError(new Error(`Gateway ping timed out after ${pingTimeout}ms`));
        }, pingTimeout);
        const pingFrame: RequestFrame = {
          type: 'req',
          id: 'connection-test-ping',
          method: Methods.GATEWAY_PING,
          params: {},
        };
        ws.send(JSON.stringify(pingFrame));
        return;
      }
      if (!authResult) {
        finishWithError(new Error('Gateway returned ping before authentication completed'));
        return;
      }
      if (!isValidGatewayPingResult(response.payload)) {
        finishWithError(new Error('Gateway returned an invalid ping response'));
        return;
      }
      if (!finish()) return;
      resolve({
        ...authResult,
        latencyMs: Date.now() - startedAt,
        gatewayPingSupported: true,
      });
    };

    // The gateway closes a revoked session's sockets as soon as it answers the revoke, so during a
    // sign-out a close fails only an unanswered request and the sign-out result decides.
    ws.onerror = () => {
      if (signingOut)
        endSessionRequests(new Error('Gateway closed before confirming the sign-out.'));
      else finishWithError(new Error('Gateway socket error during connection test'));
    };

    ws.onclose = () => {
      if (settled) return;
      if (signingOut)
        endSessionRequests(new Error('Gateway closed before confirming the sign-out.'));
      else finishWithError(new Error('Gateway closed before authenticated ping completed'));
    };
  });
}

export function gatewaySupportsPing(result: GatewayAuthConnectResult): boolean {
  return result.capabilities?.gatewayPing === true;
}

export function isGatewayAuthConnectResult(value: unknown): value is GatewayAuthConnectResult {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.capabilities)) return false;
  return (
    (value.clientKind === 'ui' ||
      value.clientKind === 'companion' ||
      value.clientKind === 'node') &&
    (value.authMode === 'none' || value.authMode === 'token' || value.authMode === 'password') &&
    typeof value.authenticatedAt === 'number' &&
    Number.isFinite(value.authenticatedAt) &&
    typeof value.capabilities.httpBearerAuth === 'boolean' &&
    typeof value.capabilities.voiceInstructionFormatting === 'boolean' &&
    (value.capabilities.gatewayPing === undefined ||
      typeof value.capabilities.gatewayPing === 'boolean')
  );
}

export function isValidGatewayPingResult(value: unknown): value is GatewayPingResult {
  const result = value as Partial<GatewayPingResult> | undefined;
  return (
    result?.ok === true &&
    typeof result.serverTimeMs === 'number' &&
    Number.isFinite(result.serverTimeMs)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
