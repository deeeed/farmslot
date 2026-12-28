import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import test, { type TestContext } from 'node:test';

import { createNativeUpdateStore } from '../store/native-update-model';

import {
  availableNativeUpdate,
  checkLatestNativeVersion,
  latestReleaseVersion,
  NATIVE_UPDATE_CACHE_KEY,
  NATIVE_UPDATE_CACHE_TTL_MS,
  NATIVE_UPDATE_DISMISSED_KEY,
  nativeStoreUrl,
} from './native-update-check';

const tags = (...names: string[]) => names.map((name) => ({ ref: `refs/tags/${name}` }));

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => void values.set(key, value),
  };
}

/** A real HTTP server, so the check runs its own fetch, timeout and parsing. */
async function serveTags(t: TestContext, initial: RequestListener) {
  const state = { handler: initial, requests: 0 };
  const server = createServer((request, response) => {
    state.requests += 1;
    state.handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return Object.assign(state, { url: `http://127.0.0.1:${address.port}/` });
}

const json =
  (body: unknown, status = 200): RequestListener =>
  (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };

test('the latest release is the highest X.Y.Z companion tag, compared by number', () => {
  assert.equal(
    latestReleaseVersion(tags('companion-v0.9.0', 'companion-v0.18.0', 'companion-v0.17.3')),
    '0.18.0',
  );
  assert.equal(
    latestReleaseVersion([
      ...tags(
        'companion-v0.18.0',
        'companion-v0.19.0-beta.1',
        'companion-v0.19.0+7',
        'companion-v0.20',
        'companion-v0.021.0',
        'companion-v1.0.0.0',
        'companion-vnext',
        'gateway-v9.0.0',
      ),
      { ref: 42 },
      null,
    ]),
    '0.18.0',
  );
  for (const payload of [[], {}, null, 'text', tags('companion-v1.0.0-rc.1')]) {
    assert.equal(latestReleaseVersion(payload), null);
  }
});

test('an update is available only when strictly newer than a valid installed version', () => {
  assert.equal(availableNativeUpdate('0.9.0', '0.10.0'), '0.10.0');
  assert.equal(availableNativeUpdate('0.18.0', '0.18.1'), '0.18.1');
  assert.equal(availableNativeUpdate('0.18.0', '0.18.0'), null);
  assert.equal(availableNativeUpdate('0.19.0', '0.18.0'), null);
  assert.equal(availableNativeUpdate('0.18.0', null), null);
  for (const installed of [undefined, null, '', 'unset', 'policy:appVersion', '0.18']) {
    assert.equal(availableNativeUpdate(installed, '9.0.0'), null);
  }
});

test('each platform opens its own store listing', () => {
  assert.equal(
    nativeStoreUrl('android'),
    'https://play.google.com/store/apps/details?id=net.siteed.farmslot',
  );
  assert.equal(nativeStoreUrl('ios'), 'https://apps.apple.com/app/id6774911412');
});

test('a check is cached for 6 hours unless forced', async (t) => {
  const server = await serveTags(t, json(tags('companion-v0.18.0')));
  const storage = memoryStorage();
  const start = 1_000_000_000_000;
  let time = start;
  const check = (force = false) =>
    checkLatestNativeVersion({ storage, force, url: server.url, now: () => time });

  assert.deepEqual(await check(), { latestVersion: '0.18.0', confirmed: true });
  server.handler = json(tags('companion-v0.19.0'));

  time = start + NATIVE_UPDATE_CACHE_TTL_MS - 1;
  assert.equal((await check()).latestVersion, '0.18.0');
  assert.equal(server.requests, 1);

  time = start + NATIVE_UPDATE_CACHE_TTL_MS;
  assert.equal((await check()).latestVersion, '0.19.0');
  assert.equal(server.requests, 2);

  await check(true);
  assert.equal(server.requests, 3);

  time = start - 1; // The clock moved back past the cached check.
  await check();
  assert.equal(server.requests, 4);

  storage.values.set(NATIVE_UPDATE_CACHE_KEY, '{broken');
  assert.equal((await check()).latestVersion, '0.19.0');
  assert.equal(server.requests, 5);
});

test('rate limits, bad bodies, timeouts and offline fail quietly and are not cached', async (t) => {
  const server = await serveTags(t, json({ message: 'API rate limit exceeded' }, 403));
  const storage = memoryStorage();
  const check = (url = server.url) => checkLatestNativeVersion({ storage, url, timeoutMs: 100 });
  const failed = { latestVersion: null, confirmed: false };

  assert.deepEqual(await check(), failed);
  // A body that would parse must still be ignored on an error status.
  server.handler = json(tags('companion-v9.0.0'), 403);
  assert.deepEqual(await check(), failed);
  server.handler = (_request, response) => response.end('<html>');
  assert.deepEqual(await check(), failed);
  server.handler = json({ unexpected: true });
  assert.deepEqual(await check(), failed);
  server.handler = () => undefined; // Never answers.
  assert.deepEqual(await check(), failed);
  server.handler = (_request, response) => void response.write('['); // Stalls in the body.
  assert.deepEqual(await check(), failed);
  assert.deepEqual(await check('http://127.0.0.1:1/'), failed);
  assert.equal(storage.values.size, 0);

  // A failed refresh keeps the version an earlier check saw, marked as unconfirmed.
  storage.values.set(NATIVE_UPDATE_CACHE_KEY, JSON.stringify({ version: '0.18.0', checkedAt: 0 }));
  server.handler = json({}, 403);
  assert.deepEqual(await check(), { latestVersion: '0.18.0', confirmed: false });
});

test('a dismissal survives a restart for that version only', async (t) => {
  const server = await serveTags(t, json(tags('companion-v0.18.0')));
  const storage = memoryStorage();
  const launch = () => createNativeUpdateStore({ storage, url: server.url });

  const first = launch();
  await first.getState().refresh();
  assert.equal(first.getState().status, 'checked');
  assert.equal(first.getState().dismissedVersion, null);
  await first.getState().dismiss('0.18.0');
  assert.equal(storage.values.get(NATIVE_UPDATE_DISMISSED_KEY), '0.18.0');

  const second = launch();
  await second.getState().refresh();
  assert.equal(second.getState().latestVersion, '0.18.0');
  assert.equal(second.getState().dismissedVersion, '0.18.0');

  server.handler = json(tags('companion-v0.18.0', 'companion-v0.19.0'));
  await second.getState().refresh({ force: true });
  assert.equal(second.getState().latestVersion, '0.19.0');
  assert.notEqual(second.getState().latestVersion, second.getState().dismissedVersion);
});

test('a forced check started during a cached one still asks GitHub', async (t) => {
  const server = await serveTags(t, json(tags('companion-v0.19.0')));
  const storage = memoryStorage();
  storage.values.set(
    NATIVE_UPDATE_CACHE_KEY,
    JSON.stringify({ version: '0.18.0', checkedAt: Date.now() }),
  );
  const store = createNativeUpdateStore({ storage, url: server.url });
  await Promise.all([
    store.getState().refresh(),
    store.getState().refresh({ force: true }),
    store.getState().refresh({ force: true }),
  ]);
  assert.equal(server.requests, 1);
  assert.equal(store.getState().latestVersion, '0.19.0');
});

test('checks started together share one request, and a failure is reported as failed', async (t) => {
  const server = await serveTags(t, json({}, 403));
  const store = createNativeUpdateStore({ storage: memoryStorage(), url: server.url });
  await Promise.all([store.getState().refresh(), store.getState().refresh()]);
  assert.equal(server.requests, 1);
  assert.equal(store.getState().status, 'failed');
  assert.equal(store.getState().latestVersion, null);
});
