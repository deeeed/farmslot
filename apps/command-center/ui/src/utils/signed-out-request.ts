import { isRecord, Methods } from '@farmslot/protocol';

import { gateway } from '../gateway-client.js';

const TIMEOUT_MS = 15_000;

/** A refusal keeps its details: they say how this gateway lets people sign in. */
class SignedOutRefusal extends Error {
  constructor(
    message: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}

/** One request on its own socket: a signed-out client keeps its main one closed. */
export function requestSignedOut(method: string, params: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(gateway.gatewayUrl);
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      socket.close();
      finish();
    };
    const timer = setTimeout(
      () => settle(() => reject(new Error('The gateway did not answer in time.'))),
      TIMEOUT_MS,
    );
    socket.addEventListener('open', () =>
      socket.send(JSON.stringify({ type: 'req', id: 'signed-out', method, params })),
    );
    socket.addEventListener('close', () =>
      settle(() => reject(new Error('The gateway closed the connection.'))),
    );
    socket.addEventListener('message', (event) => {
      const frame: unknown = JSON.parse(String(event.data));
      if (!isRecord(frame) || frame.id !== 'signed-out') return;
      const error = isRecord(frame.error) ? frame.error : {};
      settle(() =>
        frame.ok === true
          ? resolve(frame.payload)
          : reject(
              new SignedOutRefusal(
                typeof error.message === 'string' ? error.message : 'The gateway refused.',
                error.details,
              ),
            ),
      );
    });
  });
}

/**
 * After a sign-out the main connection stays closed, so a reloaded page has not heard how this
 * gateway signs people in. Connecting without a secret is refused, and the refusal says it.
 */
export async function discoverSignInMethods(): Promise<void> {
  const url = gateway.gatewayUrl;
  try {
    await requestSignedOut(Methods.AUTH_CONNECT, { clientKind: 'ui' });
  } catch (error) {
    if (!(error instanceof SignedOutRefusal)) throw error;
    if (gateway.gatewayUrl === url) gateway.acceptSignInHint(error);
  }
}
