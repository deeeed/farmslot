// What a browser needs only while a device session starts: its key for each gateway (ADR-087), and
// signing a session out again that was never saved. Loaded lazily, outside the cold start.
import {
  type Frame,
  Methods,
  type PersonConnectParams,
  type PersonDeviceSession,
} from '@farmslot/protocol';
import { dpopSigner, webCryptoDpopKey } from '@farmslot/protocol/dpop';
import { GatewayPersonKeys } from '@farmslot/protocol/person-session-keys';

const DATABASE = 'farmslot-device-keys';
const STORE = 'keys';

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** The stored pair, or a new one. The private key is non-extractable: a script can only use it. */
async function deviceKeyPair(gateway: string): Promise<CryptoKeyPair> {
  const opening = indexedDB.open(DATABASE, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(STORE);
  const database = await settled(opening);
  try {
    const read = () =>
      settled<CryptoKeyPair | undefined>(
        database.transaction(STORE).objectStore(STORE).get(gateway),
      );
    const stored = await read();
    if (stored) return stored;
    // Generated first: a transaction ends by itself while WebCrypto works.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
    ]);
    const writing = database.transaction(STORE, 'readwrite');
    const keys = writing.objectStore(STORE);
    // Another tab may have stored its key meanwhile; both must use the same one.
    const winner = await settled<CryptoKeyPair | undefined>(keys.get(gateway));
    if (winner) return winner;
    const committed = new Promise<void>((resolve, reject) => {
      writing.oncomplete = () => resolve();
      writing.onabort = () => reject(writing.error);
    });
    keys.put(pair, gateway);
    await committed;
    return pair;
  } finally {
    database.close();
  }
}

const opened = new Map<string, Promise<GatewayPersonKeys>>();

export function browserPersonKeys(url: string): Promise<GatewayPersonKeys> {
  let keys = opened.get(url);
  if (!keys) {
    keys = deviceKeyPair(new URL(url).host)
      .then(webCryptoDpopKey)
      .then((key) => new GatewayPersonKeys({ url, clientKind: 'ui', signer: dpopSigner(key) }));
    opened.set(url, keys);
    // The caller gets the failure; the next sign-in opens the store again.
    keys.catch(() => opened.delete(url));
  }
  return keys;
}

/**
 * Signs out a device session over a socket of its own. `connect` presents its access the way the
 * session needs.
 */
function revokeGrant(
  url: string,
  session: PersonDeviceSession,
  connect: (send: (params: PersonConnectParams) => Promise<unknown>) => Promise<unknown>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;
    let answer: ((frame: Frame & { type: 'res' }) => void) | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      fn();
    };
    const fail = (message: string) => settle(() => reject(new Error(message)));
    const timer = setTimeout(() => fail('Timed out revoking uncommitted browser session.'), 5_000);
    const request = (id: string, method: string, params: unknown, refused: string) =>
      new Promise<void>((done, refuse) => {
        answer = (frame) => {
          if (frame.id !== id) return;
          answer = undefined;
          if (frame.ok) done();
          else refuse(Object.assign(new Error(frame.error?.message ?? refused), frame.error));
        };
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      });
    ws.addEventListener('open', () => {
      connect((params) =>
        request(
          'revoke-connect',
          Methods.AUTH_CONNECT,
          { clientKind: 'ui', ...params },
          'Failed to authenticate revoke socket.',
        ),
      )
        .then(() =>
          request(
            'revoke-session',
            Methods.AUTH_SESSION_REVOKE,
            { sessionId: session.id },
            'Gateway refused session revocation.',
          ),
        )
        .then(
          () => settle(resolve),
          (error: unknown) => settle(() => reject(error)),
        );
    });
    ws.addEventListener('message', (event) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(event.data)) as Frame;
      } catch {
        // Not a text frame of ours; the timer bounds the wait for the answer.
        return;
      }
      if (frame.type === 'res') answer?.(frame);
    });
    ws.addEventListener('close', () =>
      fail('Cleanup socket closed before revoking browser session.'),
    );
    ws.addEventListener('error', () =>
      fail('Cleanup socket failed while revoking browser session.'),
    );
  });
}

/**
 * Signs out a session that was issued but not kept, and returns why sign-in failed. `current` is
 * the revocation on the client's own socket while that one is signed in as the session.
 */
export async function discardGrant(
  reason: unknown,
  url: string,
  session: PersonDeviceSession,
  connect: Parameters<typeof revokeGrant>[2],
  current?: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await (current ? current() : revokeGrant(url, session, connect));
    return reason;
  } catch (error) {
    const text = (value: unknown) => (value instanceof Error ? value.message : String(value));
    return new AggregateError(
      [reason, error],
      `${text(reason)} The uncommitted device session could not be revoked: ${text(error)}`,
    );
  }
}
