import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createCompanionUpdateCheckStore,
  displayedUpdateStatus,
  formatLastChecked,
  settleUpdateCheck,
  updateCheckToast,
} from './companion-update-check-model';

test('a found update outranks a failed check, and a failed check is never called up to date', () => {
  const settle = (
    ota: Parameters<typeof settleUpdateCheck>[0]['ota'],
    storeVersion: string | null = null,
    storeFailed = false,
  ) => settleUpdateCheck({ ota, storeVersion, storeFailed });
  assert.equal(settle('up-to-date'), 'up-to-date');
  assert.equal(settle('disabled'), 'up-to-date');
  assert.equal(settle('ready', '0.20.0', true), 'ota-ready');
  assert.equal(settle('error', '0.20.0'), 'store-available');
  assert.equal(settle('busy', '0.20.0'), 'store-available');
  assert.equal(settle('error'), 'error');
  assert.equal(settle('up-to-date', null, true), 'error');
  assert.equal(settle('busy'), null);
});

test('each result has its own bottom notice', () => {
  const versions = { installed: '0.19.0', store: '0.20.0' };
  const notices = (['up-to-date', 'store-available', 'ota-ready', 'error'] as const).map((result) =>
    updateCheckToast(result, versions),
  );
  assert.deepEqual(
    notices.map(({ title }) => title),
    [
      'No update available on 0.19.0',
      'Farmslot 0.20.0 available in store',
      'Update ready - tap Restart',
      'Could not check for updates',
    ],
  );
  assert.ok(notices.every(({ placement }) => placement === 'bottom'));
});

test('a check stays busy for the minimum time, refuses a second tap, and recovers from a throw', async () => {
  const store = createCompanionUpdateCheckStore({ minBusyMs: 40 });
  const startedAt = performance.now();
  const first = store.getState().run(async () => 'up-to-date');
  assert.equal(await store.getState().run(async () => 'error'), null);
  assert.equal(store.getState().running, true);
  assert.equal(await first, 'up-to-date');
  assert.ok(performance.now() - startedAt >= 38, 'settled before the minimum busy time');
  assert.equal(store.getState().running, false);
  assert.equal(store.getState().result, 'up-to-date');
  assert.ok(store.getState().settledAt);

  await assert.rejects(
    store.getState().run(() => Promise.reject(new Error('boom'))),
    /boom/,
  );
  assert.equal(store.getState().running, false);
});

test('checking replaces only an idle or failed status', () => {
  assert.equal(displayedUpdateStatus('idle', true), 'checking');
  assert.equal(displayedUpdateStatus('error', true), 'checking');
  assert.equal(displayedUpdateStatus('downloaded', true), 'downloaded');
  assert.equal(displayedUpdateStatus('downloading', true), 'downloading');
  assert.equal(displayedUpdateStatus('disabled', true), 'disabled');
  assert.equal(displayedUpdateStatus('idle', false), 'idle');
});

test('Last checked names the day once it is no longer today', () => {
  const at = new Date(2026, 11, 30, 14, 5).getTime();
  assert.equal(formatLastChecked(null), 'Last checked: never');
  assert.match(formatLastChecked(at, at + 60_000), /^Last checked: today, .*05/);
  const nextDay = formatLastChecked(at, at + 86_400_000);
  assert.match(nextDay, /30/);
  assert.doesNotMatch(nextDay, /today/);
});
