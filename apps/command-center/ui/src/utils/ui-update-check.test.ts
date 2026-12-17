import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkForUiBundleUpdate,
  createUiUpdatePoller,
  extractIndexEntryAsset,
  FALLBACK_UI_INDEX_URL,
  getCurrentLoadedEntryAsset,
  normalizeEntryAssetKey,
  resolveUiIndexUrl,
  UI_UPDATE_FOCUS_MIN_INTERVAL_MS,
  UI_UPDATE_PERIODIC_INTERVAL_MS,
} from './ui-update-check.js';

function fakeHtml(scriptTag: string): string {
  return `<!doctype html><html><head>${scriptTag}</head><body><farm-app></farm-app></body></html>`;
}

test('resolveUiIndexUrl supports custom FARMSLOT_CC_BASE paths and falls back cleanly', () => {
  assert.equal(resolveUiIndexUrl('/cc/'), '/cc/index.html');
  assert.equal(resolveUiIndexUrl('/cc'), '/cc/index.html');
  assert.equal(resolveUiIndexUrl('/'), '/index.html');
  assert.equal(resolveUiIndexUrl('./'), './index.html');
  assert.equal(resolveUiIndexUrl(undefined), FALLBACK_UI_INDEX_URL);
  assert.equal(resolveUiIndexUrl('   '), FALLBACK_UI_INDEX_URL);
});

test('resolveUiIndexUrl reads a Desktop-synced root-base bundle from /cc/index.html', () => {
  // Desktop serves the synced document at /cc/ and returns 404 for /index.html.
  assert.equal(resolveUiIndexUrl('/', '/cc/'), '/cc/index.html');
  assert.equal(resolveUiIndexUrl('/', '/cc'), '/cc/index.html');
  assert.equal(resolveUiIndexUrl('./', '/cc/index.html'), '/cc/index.html');
  // A gateway-served root document and the hosted /cc/ build are unchanged.
  assert.equal(resolveUiIndexUrl('/', '/'), '/index.html');
  assert.equal(resolveUiIndexUrl('/', '/ccx/'), '/index.html');
  assert.equal(resolveUiIndexUrl('/cc/', '/cc/'), '/cc/index.html');
});

test('extractIndexEntryAsset parses built Vite module entry scripts and ignores dev mode', () => {
  assert.equal(
    extractIndexEntryAsset(
      fakeHtml('<script type="module" crossorigin src="/assets/index-OgucMT7B.js"></script>'),
    ),
    '/assets/index-OgucMT7B.js',
  );
  assert.equal(
    extractIndexEntryAsset(
      fakeHtml('<script crossorigin src="./assets/index-AbC_1234.js" type="module"></script>'),
    ),
    './assets/index-AbC_1234.js',
  );
  assert.equal(
    extractIndexEntryAsset(
      fakeHtml('<script type="module" src="/farmslot/assets/index-99aabbcc.js"></script>'),
    ),
    '/farmslot/assets/index-99aabbcc.js',
  );
  // Ignores non-entry module scripts and picks the built index entry
  assert.equal(
    extractIndexEntryAsset(
      fakeHtml(
        '<script type="module" src="/assets/vendor-111.js"></script>' +
          '<script type="module" src="/assets/index-Z9y8X7w6.js"></script>',
      ),
    ),
    '/assets/index-Z9y8X7w6.js',
  );
  // Vite dev mode returns null
  assert.equal(
    extractIndexEntryAsset(fakeHtml('<script type="module" src="/src/main.ts"></script>')),
    null,
  );
  assert.equal(
    normalizeEntryAssetKey('/farmslot/assets/index-abc123.js?v=2'),
    'assets/index-abc123.js',
  );
});

test('getCurrentLoadedEntryAsset reads built module script and returns null in Vite dev mode', () => {
  const prodDoc = {
    querySelectorAll: () => [
      { getAttribute: () => '/assets/chunk-abc.js' },
      { getAttribute: () => '/assets/index-OgucMT7B.js' },
    ],
  };
  assert.equal(getCurrentLoadedEntryAsset(prodDoc), '/assets/index-OgucMT7B.js');

  const devDoc = {
    querySelectorAll: () => [{ getAttribute: () => '/src/main.ts' }],
  };
  assert.equal(getCurrentLoadedEntryAsset(devDoc), null);
});

test('checkForUiBundleUpdate detects updates, matches equivalent paths, and surfaces errors without swallowing', async () => {
  // Dev mode (null currentAsset) never fetches
  let fetchCalls = 0;
  const devResult = await checkForUiBundleUpdate({
    currentAsset: null,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('');
    },
  });
  assert.deepEqual(devResult, { status: 'current' });
  assert.equal(fetchCalls, 0);

  // Same hash across ./ vs / -> current
  let lastInit: RequestInit | undefined;
  const currentResult = await checkForUiBundleUpdate({
    currentAsset: '/assets/index-OLDHASH1.js',
    indexUrl: resolveUiIndexUrl('/cc/'),
    fetchImpl: async (input, init) => {
      assert.equal(input, '/cc/index.html');
      lastInit = init;
      return new Response(
        fakeHtml('<script type="module" crossorigin src="./assets/index-OLDHASH1.js"></script>'),
        { status: 200 },
      );
    },
  });
  assert.deepEqual(currentResult, { status: 'current' });
  assert.equal(lastInit?.cache, 'no-store');

  // New hash -> update-available
  const updateResult = await checkForUiBundleUpdate({
    currentAsset: '/assets/index-OLDHASH1.js',
    fetchImpl: async () =>
      new Response(
        fakeHtml('<script type="module" crossorigin src="/assets/index-NEWHASH2.js"></script>'),
        { status: 200 },
      ),
  });
  assert.deepEqual(updateResult, {
    status: 'update-available',
    nextAsset: '/assets/index-NEWHASH2.js',
  });

  // HTTP failure -> error
  const httpError = await checkForUiBundleUpdate({
    currentAsset: '/assets/index-OLDHASH1.js',
    fetchImpl: async () => new Response('down', { status: 503, statusText: 'Unavailable' }),
  });
  assert.equal(httpError.status, 'error');
  assert.match(httpError.error, /503/);

  // Network throw -> error (not swallowed)
  const networkError = await checkForUiBundleUpdate({
    currentAsset: '/assets/index-OLDHASH1.js',
    fetchImpl: async () => {
      throw new Error('network offline');
    },
  });
  assert.deepEqual(networkError, { status: 'error', error: 'network offline' });

  // Missing script in HTML -> error
  const missingScriptError = await checkForUiBundleUpdate({
    currentAsset: '/assets/index-OLDHASH1.js',
    fetchImpl: async () => new Response('<html><body>no script</body></html>', { status: 200 }),
  });
  assert.equal(missingScriptError.status, 'error');
});

test('createUiUpdatePoller throttles focus/visibility to 5m, keeps exact 15m periodic cadence after slow checks, and disposes cleanly', async () => {
  assert.equal(UI_UPDATE_FOCUS_MIN_INTERVAL_MS, 300_000);
  assert.equal(UI_UPDATE_PERIODIC_INTERVAL_MS, 900_000);

  let nowMs = 1_700_000_000_000;
  let visibilityState: DocumentVisibilityState = 'visible';
  const focusListeners = new Set<() => void>();
  const visibilityListeners = new Set<() => void>();
  const periodicCallbacks: Array<() => void> = [];
  let periodicMs = 0;
  let clearedTimer = false;
  let fetchCount = 0;
  let servedHash = 'HASH1';
  const availableAssets: string[] = [];
  const errors: string[] = [];

  const poller = createUiUpdatePoller({
    currentAsset: '/assets/index-HASH1.js',
    onUpdateAvailable: (asset) => availableAssets.push(asset),
    onError: (err) => errors.push(err),
    now: () => nowMs,
    win: {
      addEventListener: (_type, cb) => focusListeners.add(cb),
      removeEventListener: (_type, cb) => focusListeners.delete(cb),
    },
    doc: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (_type, cb) => visibilityListeners.add(cb),
      removeEventListener: (_type, cb) => visibilityListeners.delete(cb),
    },
    setIntervalFn: (cb, ms) => {
      periodicCallbacks.push(cb);
      periodicMs = ms;
      return 7;
    },
    clearIntervalFn: () => {
      clearedTimer = true;
    },
    fetchImpl: async () => {
      fetchCount += 1;
      // Simulate a 200ms network round-trip to verify lastCheckedAt is stamped at check start
      nowMs += 200;
      return new Response(
        fakeHtml(`<script type="module" src="/assets/index-${servedHash}.js"></script>`),
        { status: 200 },
      );
    },
  });

  assert.equal(periodicMs, UI_UPDATE_PERIODIC_INTERVAL_MS);
  assert.equal(focusListeners.size, 1);
  assert.equal(visibilityListeners.size, 1);

  // First focus triggers check
  const firstFocusStart = nowMs;
  for (const fn of focusListeners) fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 1);
  assert.deepEqual(availableAssets, []);

  // Second focus within 5 minutes is throttled
  nowMs = firstFocusStart + UI_UPDATE_FOCUS_MIN_INTERVAL_MS - 1_000;
  for (const fn of focusListeners) fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 1);

  // Visibility change while hidden is ignored
  nowMs = firstFocusStart + UI_UPDATE_FOCUS_MIN_INTERVAL_MS;
  visibilityState = 'hidden';
  for (const fn of visibilityListeners) fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 1);

  // Visibility change back to visible after 5-min throttle runs check
  servedHash = 'HASH2';
  const visibleCheckStart = nowMs;
  visibilityState = 'visible';
  for (const fn of visibilityListeners) fn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 2);
  assert.deepEqual(availableAssets, ['/assets/index-HASH2.js']);

  // Periodic poll skips when hidden, fires on exact 15m tick despite prior 200ms check duration
  const runPeriodic = periodicCallbacks[0];
  assert.ok(runPeriodic);
  visibilityState = 'hidden';
  nowMs = visibleCheckStart + UI_UPDATE_PERIODIC_INTERVAL_MS;
  runPeriodic();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 2);

  visibilityState = 'visible';
  const periodicStart = nowMs;
  runPeriodic();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 3);

  // Follow-up exact 15m tick after 200ms slow check STILL fires (no 30m drift)
  nowMs = periodicStart + UI_UPDATE_PERIODIC_INTERVAL_MS;
  runPeriodic();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCount, 4);
  assert.deepEqual(errors, []);

  poller.dispose();
  assert.equal(focusListeners.size, 0);
  assert.equal(visibilityListeners.size, 0);
  assert.equal(clearedTimer, true);
});

test('createUiUpdatePoller routes callback errors to onError and is a no-op in Vite dev mode', async () => {
  const reportedErrors: string[] = [];
  const callbackErrorPoller = createUiUpdatePoller({
    currentAsset: '/assets/index-HASH1.js',
    onUpdateAvailable: () => {
      throw new Error('banner callback boom');
    },
    onError: (err) => reportedErrors.push(err),
    setIntervalFn: () => 1,
    clearIntervalFn: () => undefined,
    fetchImpl: async () =>
      new Response(fakeHtml('<script type="module" src="/assets/index-HASH2.js"></script>'), {
        status: 200,
      }),
  });
  await callbackErrorPoller.checkNow();
  assert.deepEqual(reportedErrors, ['banner callback boom']);
  callbackErrorPoller.dispose();

  let listenerAdded = false;
  let timerStarted = false;
  const poller = createUiUpdatePoller({
    currentAsset: null,
    onUpdateAvailable: () => {
      throw new Error('should not fire in dev mode');
    },
    win: {
      addEventListener: () => {
        listenerAdded = true;
      },
      removeEventListener: () => undefined,
    },
    setIntervalFn: () => {
      timerStarted = true;
      return 1;
    },
    clearIntervalFn: () => undefined,
  });

  const result = await poller.checkNow();
  assert.deepEqual(result, { status: 'current' });
  assert.equal(listenerAdded, false);
  assert.equal(timerStarted, false);
  poller.dispose();
});
