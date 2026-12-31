import {
  connectPersonSession,
  type Frame,
  type GatewayAuthConnectResult,
  type GatewayPairingQrPayload,
  hasAuthErrorCode,
  Methods,
  type PairingExchangeResult,
  parsePersonSessionGrant,
  type PersonSessionAuth,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';

import { isGatewayAuthConnectResult } from './gateway-connection-test';
import { signInDeviceKeys } from './gateway-device-keys';
import { pairingWebSocketConnectionError } from './gateway-pairing-errors';
import { profileFromPairingExchange } from './gateway-pairing-normalization';
import { sortPairingExchangeUrls } from './gateway-pairing-urls';

export type { GatewayPairingQrPayload, GatewayPairingQrProfile } from '@farmslot/protocol';

export type PairedGatewayProfile =
  | (PairingExchangeResult['profile'] & {
      personSession?: never;
      verification?: GatewayAuthConnectResult;
    })
  | {
      name: string;
      url: string;
      authMode: 'token';
      secret?: never;
      personSession: PersonSessionAuth;
      verification?: GatewayAuthConnectResult;
    };
export interface GatewayPairingExchange {
  profile: PairedGatewayProfile;
  expiresAt?: string;
}

const PAIRING_CONNECT_TIMEOUT_MS = 10_000;
const PAIRING_EXCHANGE_TIMEOUT_MS = 30_000;
type PairingExchange = (urls: string[], code: string) => Promise<GatewayPairingExchange>;

export async function exchangeGatewayPairingQr(
  payload: GatewayPairingQrPayload,
  exchange: PairingExchange = sendUnauthenticatedPairingExchangeWithFallback,
): Promise<PairedGatewayProfile[]> {
  const exchangeUrls = sortPairingExchangeUrls(
    uniqueUrls(payload.profiles.map((profile) => profile.url)),
  );
  const primaryProfile = payload.profiles[0];
  if (!primaryProfile) throw new Error('Pairing QR does not contain any profiles');
  if (payload.profiles.some((profile) => profile.code !== primaryProfile.code)) {
    throw new Error('Pairing QR contains multiple device codes');
  }
  const result = await exchange(exchangeUrls, primaryProfile.code);
  return payload.profiles.map((profile) =>
    profileFromPairingExchange(profile, {
      ...result,
      profile: {
        ...result.profile,
        name: profile.profileName?.trim() || result.profile.name,
      },
    }),
  );
}

async function sendUnauthenticatedPairingExchangeWithFallback(
  urls: string[],
  code: string,
): Promise<GatewayPairingExchange> {
  let lastError: Error | null = null;
  for (const url of urls) {
    try {
      return await sendUnauthenticatedPairingExchange(url, code);
    } catch (error) {
      // The code is single-use. Once a gateway received it, another URL can only report it spent.
      if ((error as { codeSent?: boolean }).codeSent) throw error;
      lastError = error as Error;
    }
  }
  throw lastError ?? new Error('Pairing exchange failed');
}

function uniqueUrls(urls: string[]): string[] {
  return [...new Set(urls)];
}

function sendUnauthenticatedPairingExchange(
  url: string,
  code: string,
): Promise<GatewayPairingExchange> {
  return new Promise<GatewayPairingExchange>((resolve, reject) => {
    const ws = new WebSocket(url);
    let waiting: { id: string; answer: (response: ResponseFrame) => void } | undefined;
    let settled = false;
    let codeSent = false;
    const interrupted = () =>
      new Error(`Pairing on ${url} did not finish. Create a new pairing code and try again.`);
    let timer = setTimeout(() => {
      settleWithError(pairingWebSocketConnectionError(url));
    }, PAIRING_CONNECT_TIMEOUT_MS);

    const settleWithResult = (result: GatewayPairingExchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(result);
    };

    const settleWithError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      reject(Object.assign(error, { codeSent }));
    };

    const request = (method: string, params: unknown, id: string) =>
      new Promise<unknown>((resolve, reject) => {
        waiting = {
          id,
          answer: (response) => {
            if (response.ok) resolve(response.payload);
            else
              reject(
                Object.assign(new Error(response.error?.message ?? 'Pairing exchange failed'), {
                  code: response.error?.code,
                }),
              );
          },
        };
        const frame: RequestFrame = { type: 'req', id, method, params };
        ws.send(JSON.stringify(frame));
      });

    ws.onopen = () => {
      // An open queued behind the connect timeout must not send the code after fallback began.
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => settleWithError(interrupted()), PAIRING_EXCHANGE_TIMEOUT_MS);
      codeSent = true;
      redeemPairingCode(url, code, request).then(settleWithResult, settleWithError);
    };

    ws.onerror = () => {
      settleWithError(codeSent ? interrupted() : pairingWebSocketConnectionError(url));
    };

    ws.onclose = () => {
      if (!settled) {
        settleWithError(
          codeSent
            ? interrupted()
            : new Error('Pairing WebSocket closed before exchange completed'),
        );
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        settleWithError(new Error('Gateway returned a malformed pairing response.'));
        return;
      }

      if (frame.type !== 'res' || frame.id !== waiting?.id) return;
      const { answer } = waiting;
      waiting = undefined;
      answer(frame);
    };
  });
}

type PairingRequest = (method: string, params: unknown, id: string) => Promise<unknown>;

/** Spends the code for a credential or a device session, then signs in with it to verify. */
async function redeemPairingCode(
  url: string,
  code: string,
  request: PairingRequest,
): Promise<GatewayPairingExchange> {
  let exchanged: PairingExchangeResult | undefined;
  try {
    exchanged = (await request(
      Methods.PAIRING_EXCHANGE,
      { code },
      'pairing-exchange',
    )) as PairingExchangeResult;
  } catch (error) {
    // This code signs a person in, so it buys a device session instead of a credential.
    if (!hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED')) throw error;
  }
  const verify = (credential: object) =>
    request(
      Methods.AUTH_CONNECT,
      { clientKind: 'companion', ...credential },
      'pairing-verification',
    );
  if (exchanged) {
    const verification = verifiedSignIn(await verify({ token: exchanged.profile.secret }));
    if (verification.principal?.subjectKind === 'person') throw unsupportedSignIn();
    return { profile: { ...exchanged.profile, verification }, expiresAt: exchanged.expiresAt };
  }
  const keys = await signInDeviceKeys(url);
  const exchange = (proof: { dpop?: string }) =>
    request(
      Methods.AUTH_SESSION_EXCHANGE,
      { code, deviceName: 'Mobile Companion', deviceKind: 'companion', ...proof },
      'person-session-exchange',
    );
  const grant = parsePersonSessionGrant(await (keys ? keys.exchange(exchange) : exchange({})));
  if (!grant) throw new Error('Gateway returned an invalid person session.');
  const { session, refreshToken, accessToken } = grant;
  const verification = verifiedSignIn(
    await connectPersonSession(session, keys, accessToken, verify),
  );
  if (
    verification.principal?.subjectKind !== 'person' ||
    verification.principal.id !== session.principalId
  )
    throw unsupportedSignIn();
  return {
    profile: {
      name: 'Paired Gateway',
      url,
      authMode: 'token',
      personSession: { session, refreshToken },
      verification,
    },
  };
}

function verifiedSignIn(value: unknown): GatewayAuthConnectResult {
  if (!isGatewayAuthConnectResult(value) || !value.principal)
    throw new Error('Update the gateway before saving this pairing credential.');
  return value;
}

function unsupportedSignIn(): Error {
  return new Error('Pairing did not produce a supported device sign-in.');
}
