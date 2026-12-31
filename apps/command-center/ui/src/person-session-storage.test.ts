import assert from 'node:assert/strict';
import test from 'node:test';

import { installFakeGateway } from './testing/fake-gateway.js';
import { type DesktopConnection, initializeDesktopConnection } from './desktop-connection.js';
import { resolveGatewayWebSocketUrls } from './gateway-url.js';
import {
  CommandCenterPersonSessionStorage,
  retainedImplicitPersonGatewayUrls,
} from './person-session-storage.js';

const auth = {
  refreshToken: `fsr_${'a'.repeat(32)}_${'b'.repeat(43)}`,
  session: {
    id: 'a'.repeat(32),
    principalId: 'person',
    principalGeneration: 0,
    deviceName: 'Browser',
    deviceKind: 'command-center' as const,
    createdAt: '2026-11-16T00:00:00.000Z',
    lastRefreshedAt: '2026-11-16T00:00:00.000Z',
    refreshExpiresAt: '2027-11-16T00:00:00.000Z',
    revokedAt: null,
  },
};

test('dev port discovery retains the existing proxy device login without copying its credential', async (t) => {
  installFakeGateway(t);
  const page = { protocol: 'http:', host: 'localhost:5175' };
  const previous = resolveGatewayWebSocketUrls(undefined, page);
  const current = resolveGatewayWebSocketUrls(undefined, page, null, null, '7801');
  assert.notDeepEqual(previous, current);
  await new CommandCenterPersonSessionStorage(previous).save(auth);
  const selected = retainedImplicitPersonGatewayUrls(current, previous);
  assert.deepEqual(selected, previous);
  assert.deepEqual(await new CommandCenterPersonSessionStorage(selected).load(), auth);
  assert.equal(await new CommandCenterPersonSessionStorage(current).load(), null);
});

test('current device session or ended-login marker takes priority over an older implicit endpoint', async (t) => {
  installFakeGateway(t);
  const current = ['ws://localhost:7801/ws'];
  const previous = ['ws://localhost:5175/ws'];
  await new CommandCenterPersonSessionStorage(previous).save(auth);
  await new CommandCenterPersonSessionStorage(current).save(null);
  assert.deepEqual(retainedImplicitPersonGatewayUrls(current, previous), current);
  assert.equal(await new CommandCenterPersonSessionStorage(current).load(), null);
  const selected = {
    ...auth,
    refreshToken: `fsr_${'c'.repeat(32)}_${'d'.repeat(43)}`,
    session: { ...auth.session, id: 'c'.repeat(32), principalId: 'current-person' },
  };
  await new CommandCenterPersonSessionStorage(current).save(selected);
  assert.deepEqual(retainedImplicitPersonGatewayUrls(current, previous), current);
  assert.deepEqual(await new CommandCenterPersonSessionStorage(current).load(), selected);
});

test('an existing bearer/password selection is not replaced by an older person login', async (t) => {
  installFakeGateway(t);
  const current = ['ws://localhost:7801/ws'];
  const previous = ['ws://localhost:5175/ws'];
  await new CommandCenterPersonSessionStorage(previous).save(auth);
  assert.deepEqual(retainedImplicitPersonGatewayUrls(current, previous, true), current);
});

test('Desktop 0.2.5 dropping keyBound does not unbind the session', async (t) => {
  installFakeGateway(t);
  const url = 'ws://localhost:7801/ws';
  let stored: DesktopConnection = { url, personSession: auth };
  window.farmslotDesktop = {
    loadConnection: async () => stored,
    // Desktop 0.2.5 keeps only the fields that its own parser knows.
    saveConnection: async ({ personSession, ...rest }) => {
      assert(personSession);
      const { keyBound: _dropped, ...session } = personSession.session;
      stored = { ...rest, personSession: { ...personSession, session } };
    },
    onResume: () => () => {},
  };
  await initializeDesktopConnection();
  assert.equal(
    (await new CommandCenterPersonSessionStorage([url]).load())?.session.keyBound,
    undefined,
  );
  await new CommandCenterPersonSessionStorage([url]).save({
    ...auth,
    session: { ...auth.session, keyBound: true },
  });
  await initializeDesktopConnection();
  assert.equal(stored.personSession?.session.keyBound, undefined);
  assert.equal((await new CommandCenterPersonSessionStorage([url]).load())?.session.keyBound, true);

  // Another saved gateway binds its own session; switching back must not unbind the first.
  const first = stored;
  const id = 'c'.repeat(32);
  const other = {
    refreshToken: `fsr_${id}_${'d'.repeat(43)}`,
    session: { ...auth.session, id, keyBound: true },
  };
  stored = { url: 'ws://localhost:7802/ws' };
  await initializeDesktopConnection();
  await new CommandCenterPersonSessionStorage([stored.url]).save(other);
  stored = first;
  await initializeDesktopConnection();
  assert.equal((await new CommandCenterPersonSessionStorage([url]).load())?.session.keyBound, true);
});
