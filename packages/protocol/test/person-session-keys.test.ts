import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import test, { type TestContext } from 'node:test';

import { dpopSigner, webCryptoDpopKey } from '../src/dpop.js';
import {
  PersonSessionClient,
  PersonSessionEndedError,
  PersonSessionKeyError,
} from '../src/person-session-client.js';
import { GatewayPersonKeys } from '../src/person-session-keys.js';
import type { PersonSessionAuth, PersonSessionGrant } from '../src/rpc/auth.js';

const ID = 'a'.repeat(32);
const ACCESS = `fsa_${ID}_${'s'.repeat(43)}`;
const REFRESH = `fsr_${ID}_${'r'.repeat(43)}`;

function boundGrant(): PersonSessionGrant {
  const now = Date.now();
  return {
    session: {
      id: ID,
      principalId: 'person',
      principalGeneration: 0,
      deviceName: 'Fixture device',
      deviceKind: 'cli',
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
      keyBound: true,
    },
    refreshToken: REFRESH,
    accessToken: ACCESS,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
  };
}

interface Reply {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  /** Ends the connection after the headers and a part of the body. */
  cut?: boolean;
}

const discovery: Reply = {
  body: {
    version: 1,
    instance: 'gateway',
    mode: 'optional',
    algs: ['ES256'],
    nonce: 'nonce-1',
    nonceExpiresInMs: 120_000,
  },
};

/** A real HTTP server with scripted answers, and a client that holds a bound session with it. */
async function fixture(
  t: TestContext,
  answer: (req: IncomingMessage) => Reply,
  { signs = true, bindOrFail = false } = {},
) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push(`${req.url} ${req.headers.authorization ?? ''}`.trim());
    const { status = 200, body, headers, cut } = answer(req);
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    if (cut) {
      res.write('{', () => res.destroy());
      return;
    }
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
  const keys = new GatewayPersonKeys({
    url: `ws://127.0.0.1:${address.port}/ws`,
    clientKind: 'ui',
    signer: dpopSigner(await webCryptoDpopKey(pair)),
    bindOrFail,
  });
  const { session, refreshToken } = boundGrant();
  let saved: PersonSessionAuth | null = { session, refreshToken };
  const requests: string[] = [];
  const client = new PersonSessionClient({
    keys: async () => (signs ? keys : null),
    storage: {
      load: async () => saved,
      save: async (value) => {
        saved = value;
      },
    },
    request: async (method) => {
      requests.push(method);
      return boundGrant();
    },
  });
  const store = (value: PersonSessionAuth) => {
    saved = value;
  };
  return { client, seen, requests, saved: () => saved, store };
}

const withTicket = (ticket: string): Reply => ({
  body: { version: 1, ticket, ticketExpiresInMs: 30_000, nonce: 'nonce-2', grant: boundGrant() },
});

test('a bound session never shows its token where it cannot use its key', async (t) => {
  const never = async () => assert.fail('nothing may be sent');
  const noSigner = await fixture(t, () => assert.fail('no request without a signer'), {
    signs: false,
  });
  await assert.rejects(noSigner.client.accessToken(), PersonSessionKeyError);
  await assert.rejects(noSigner.client.connect(ACCESS, never), PersonSessionKeyError);

  // A proxy that sends only /ws to Farmslot, and everything else to another app.
  const otherApp = await fixture(t, () => ({ body: '<!doctype html>' }));
  await assert.rejects(otherApp.client.accessToken(), PersonSessionKeyError);
  await assert.rejects(otherApp.client.connect(ACCESS, never), PersonSessionKeyError);
  assert.deepEqual([...new Set(otherApp.seen)], ['/api/auth/dpop']);

  assert.deepEqual([...noSigner.requests, ...otherApp.requests], []);
  assert(noSigner.saved(), 'the session is kept for when its key works again');
  assert.equal(await noSigner.client.signOut(), false, 'the gateway did not confirm it');
  assert.equal(noSigner.saved(), null, 'signing out still forgets it');
});

test('one socket gets the ticket of the refresh; a refused ticket is replaced once', async (t) => {
  let issued = 0;
  const { client, requests } = await fixture(t, (req) =>
    req.url === '/api/auth/dpop' ? discovery : withTicket(`fst_${++issued}`),
  );
  const token = await client.accessToken();
  const presented: string[] = [];
  const send =
    (refusals: number) =>
    async (params: object): Promise<string> => {
      assert('ticket' in params && typeof params.ticket === 'string' && !('token' in params));
      presented.push(params.ticket);
      if (refusals-- > 0)
        throw Object.assign(new Error('refused'), { code: 'AUTH_TICKET_INVALID' });
      return 'connected';
    };
  assert.equal(await client.connect(token, send(0)), 'connected');
  assert.equal(await client.connect(token, send(1)), 'connected');
  await assert.rejects(client.connect(token, send(2)), { code: 'AUTH_TICKET_INVALID' });
  assert.deepEqual(presented, ['fst_1', 'fst_2', 'fst_3', 'fst_4', 'fst_5']);
  assert.deepEqual(requests, [], 'nothing went over the WebSocket instead');
});

test('a key the gateway does not know for this session ends it here', async (t) => {
  const mismatch = () =>
    fixture(t, (req) =>
      req.url === '/api/auth/dpop'
        ? discovery
        : { status: 401, body: { code: 'AUTH_DPOP_KEY_MISMATCH', message: 'Another key.' } },
    );
  const { client, saved } = await mismatch();
  await assert.rejects(client.accessToken(), PersonSessionEndedError);
  assert.equal(saved(), null);
  const leaving = await mismatch();
  assert.equal(await leaving.client.signOut(), false, 'the gateway still has the session');
  assert.equal(leaving.saved(), null);
});

test('a gateway answer cannot take the key off a bound session', async (t) => {
  const { session, ...grant } = boundGrant();
  for (const keyBound of [false, undefined]) {
    const { client, saved } = await fixture(t, (req) =>
      req.url === '/api/auth/dpop'
        ? discovery
        : {
            body: {
              version: 1,
              ticket: 'fst_1',
              ticketExpiresInMs: 30_000,
              nonce: 'nonce-2',
              grant: { ...grant, session: { ...session, keyBound } },
            },
          },
    );
    await assert.rejects(client.accessToken(), /invalid device sign-in/);
    assert.equal(saved()?.session.keyBound, true);
  }
});

test('a passing HTTP failure neither drops a bound session nor starts an unbound one', async (t) => {
  const params = { deviceName: 'CLI', deviceKind: 'cli', credential: 'fs_x' } as const;
  for (const status of [408, 429, 503]) {
    const down = () => ({ status, body: { message: 'Try later.' } });
    const bound = await fixture(t, down, { bindOrFail: true });
    await assert.rejects(bound.client.signOut(), /Try later/);
    assert(bound.saved(), 'the login is kept for another try');
    await assert.rejects(bound.client.exchange(params), /Try later/);
    assert.deepEqual(bound.requests, [], 'nothing was sent over the WebSocket');
    const other = await fixture(t, down);
    await assert.rejects(other.client.exchange(params), /Try later/);
    assert.deepEqual(other.requests, []);
    const cut = await fixture(t, () => ({ status, body: '', cut: true }));
    await assert.rejects(cut.client.exchange(params), new RegExp(`HTTP ${status}`));
    assert.deepEqual(cut.requests, [], 'the status counts without its body');
  }
  // What a proxy that forwards only /ws may answer. The next refresh of this session binds it.
  const proxied = await fixture(t, () => ({ status: 502, body: '' }));
  await proxied.client.exchange(params);
  assert.deepEqual(proxied.requests, ['auth.session.exchange']);
});

test('a session that another tab bound is not refreshed by its token', async (t) => {
  const { client, store, requests } = await fixture(t, () => ({ body: '<!doctype html>' }));
  const { session, refreshToken } = boundGrant();
  store({ session: { ...session, keyBound: false }, refreshToken });
  await client.restore();
  store({ session, refreshToken });
  await assert.rejects(client.accessToken(true), PersonSessionKeyError);
  assert.deepEqual(requests, []);

  // The other tab may also finish while this one waits for the gateway.
  const during = await fixture(t, () => {
    during.store({ session, refreshToken });
    return { body: '<!doctype html>' };
  });
  during.store({ session: { ...session, keyBound: false }, refreshToken });
  await assert.rejects(during.client.accessToken(), PersonSessionKeyError);
  assert.deepEqual(during.requests, []);

  // Or an older tab may drop the binding again, before this one asks or while it waits.
  const dropped = await fixture(t, () => {
    dropped.store({ session: { ...session, keyBound: false }, refreshToken });
    return { status: 404, body: '' };
  });
  dropped.store({ session: { ...session, keyBound: false }, refreshToken });
  await dropped.client.restore();
  dropped.store({ session, refreshToken });
  for (let attempt = 0; attempt < 2; attempt += 1)
    await assert.rejects(dropped.client.accessToken(), PersonSessionKeyError);
  assert.deepEqual(dropped.requests, []);
});

test('a long Retry-After is kept, so reconnects do not ask again', async (t) => {
  const { client, seen } = await fixture(t, (req) =>
    req.url === '/api/auth/dpop'
      ? discovery
      : {
          status: 503,
          headers: { 'Retry-After': '45' },
          body: { code: 'AUTH_DPOP_BUSY', message: 'Busy.' },
        },
  );
  for (let attempt = 0; attempt < 3; attempt += 1)
    await assert.rejects(client.accessToken(), { code: 'AUTH_DPOP_BUSY' });
  assert.equal(seen.filter((entry) => entry.startsWith('/api/auth/session/refresh')).length, 1);
});
