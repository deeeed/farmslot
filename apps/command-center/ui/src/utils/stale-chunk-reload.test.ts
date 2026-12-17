import assert from 'node:assert/strict';
import test from 'node:test';

import { createStaleChunkReloadHandler, STALE_CHUNK_RELOAD_KEY } from './stale-chunk-reload.js';

const OLD_ASSET = '/cc/assets/index-OLD111.js';

function served(entry: string): typeof fetch {
  return async () =>
    new Response(`<script type="module" src="${entry}"></script>`, { status: 200 });
}

function setup(entry: string) {
  const store = new Map<string, string>();
  let reloads = 0;
  const handler = createStaleChunkReloadHandler({
    currentAsset: OLD_ASSET,
    getStorage: () => ({
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
    }),
    reload: () => {
      reloads += 1;
    },
    fetchImpl: served(entry),
    indexUrl: '/cc/index.html',
  });
  assert.ok(handler);
  return { handler, store, reloads: () => reloads };
}

test('reloads once when a newer build is live, then never again for that build', async () => {
  const { handler, store, reloads } = setup('/cc/assets/index-NEW222.js');
  assert.equal(await handler(), true);
  assert.equal(store.get(STALE_CHUNK_RELOAD_KEY), 'assets/index-OLD111.js');
  // The reload landed on the same stale build (cached index.html): no loop.
  assert.equal(await handler(), false);
  assert.equal(await handler(), false);
  assert.equal(reloads(), 1);
});

test('the document loaded after the reload reads the stamp and refuses a second reload', async () => {
  // sessionStorage outlives the reload; each document builds its own handler.
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  let reloads = 0;
  const documentHandler = () =>
    createStaleChunkReloadHandler({
      currentAsset: OLD_ASSET,
      getStorage: () => storage,
      reload: () => {
        reloads += 1;
      },
      fetchImpl: served('/cc/assets/index-NEW222.js'),
      indexUrl: '/cc/index.html',
    });
  assert.equal(await documentHandler()?.(), true);
  // The reload landed back on build OLD (stale cache): a fresh document, same stamp.
  assert.equal(await documentHandler()?.(), false);
  assert.equal(reloads, 1);
});

test('keeps the error UI when the served build is the loaded one', async () => {
  const { handler, store, reloads } = setup(OLD_ASSET);
  assert.equal(await handler(), false);
  assert.equal(store.size, 0);
  assert.equal(reloads(), 0);
});

test('does not reload without a session stamp', async () => {
  let reloads = 0;
  const handler = createStaleChunkReloadHandler({
    currentAsset: OLD_ASSET,
    getStorage: () => {
      throw new Error('SecurityError');
    },
    reload: () => {
      reloads += 1;
    },
    fetchImpl: served('/cc/assets/index-NEW222.js'),
  });
  assert.ok(handler);
  assert.equal(await handler(), false);
  assert.equal(reloads, 0);
});

test('is disabled for dev builds without a fingerprinted entry', () => {
  assert.equal(createStaleChunkReloadHandler({ currentAsset: '/src/main.ts' }), null);
});
