import assert from 'node:assert/strict';
import test from 'node:test';

import { createAppUpdatesStore } from './app-updates';
import {
  AUTO_RELOAD_RETRY_WINDOW_MS,
  bannerDismissKeyForUpdate,
  extractDownloadedUpdateSummary,
  FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
  formatUpdateBannerSubtitle,
  parseUpdateRestartAttempt,
  PENDING_UPDATE_DISMISS_KEY,
  PERIODIC_UPDATE_POLL_INTERVAL_MS,
  resolveSettingsTabBadge,
  shouldPollForUpdates,
  shouldShowUpdateBanner,
  shouldSkipAutoReloadForAttempt,
} from './app-updates-model';

test('shouldPollForUpdates enforces enabled, busy, downloaded, and throttle windows', () => {
  const baseTime = 1_700_000_000_000;

  assert.equal(FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS, 180_000);
  assert.equal(PERIODIC_UPDATE_POLL_INTERVAL_MS, 900_000);

  // Disabled, busy, or already downloaded never polls
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime,
      lastCheckedAtMs: null,
      minIntervalMs: FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      busy: false,
      updatesEnabled: false,
    }),
    false,
  );
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime,
      lastCheckedAtMs: null,
      minIntervalMs: FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      busy: true,
      updatesEnabled: true,
    }),
    false,
  );
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime + PERIODIC_UPDATE_POLL_INTERVAL_MS * 2,
      lastCheckedAtMs: baseTime,
      minIntervalMs: FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      busy: false,
      updatesEnabled: true,
      status: 'downloaded',
    }),
    false,
  );

  // Never checked yet -> poll allowed
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime,
      lastCheckedAtMs: null,
      minIntervalMs: FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      busy: false,
      updatesEnabled: true,
      status: 'idle',
    }),
    true,
  );

  // Within foreground 3-minute throttle -> skip
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime + FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS - 1,
      lastCheckedAtMs: baseTime,
      minIntervalMs: FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      busy: false,
      updatesEnabled: true,
      status: 'idle',
    }),
    false,
  );

  // At exact 3-minute boundary -> poll allowed
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime + FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      lastCheckedAtMs: baseTime,
      minIntervalMs: FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
      busy: false,
      updatesEnabled: true,
      status: 'idle',
    }),
    true,
  );

  // Periodic 15-minute throttle
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime + PERIODIC_UPDATE_POLL_INTERVAL_MS - 1_000,
      lastCheckedAtMs: baseTime,
      minIntervalMs: PERIODIC_UPDATE_POLL_INTERVAL_MS,
      busy: false,
      updatesEnabled: true,
      status: 'idle',
    }),
    false,
  );
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime + PERIODIC_UPDATE_POLL_INTERVAL_MS,
      lastCheckedAtMs: baseTime,
      minIntervalMs: PERIODIC_UPDATE_POLL_INTERVAL_MS,
      busy: false,
      updatesEnabled: true,
      status: 'idle',
    }),
    true,
  );

  // Non-finite or backwards clock does not poll
  assert.equal(
    shouldPollForUpdates({
      nowMs: Number.NaN,
      lastCheckedAtMs: null,
      minIntervalMs: 1_000,
      busy: false,
      updatesEnabled: true,
    }),
    false,
  );
  assert.equal(
    shouldPollForUpdates({
      nowMs: baseTime - 5_000,
      lastCheckedAtMs: baseTime,
      minIntervalMs: 1_000,
      busy: false,
      updatesEnabled: true,
    }),
    false,
  );
});

test('shouldSkipAutoReloadForAttempt guards against repeated auto-reload loops within 10 minutes', () => {
  const attemptedAtMs = 1_700_000_000_000;
  const raw = JSON.stringify({
    attemptedAt: new Date(attemptedAtMs).toISOString(),
    currentUpdateId: 'old-id',
    targetUpdateId: 'new-id',
  });
  const attempt = parseUpdateRestartAttempt(raw);
  assert.deepEqual(attempt, {
    attemptedAt: new Date(attemptedAtMs).toISOString(),
    currentUpdateId: 'old-id',
    targetUpdateId: 'new-id',
  });
  assert.equal(AUTO_RELOAD_RETRY_WINDOW_MS, 600_000);

  // Same targetUpdateId within 10 minutes while still on old bundle -> skip auto-reload
  assert.equal(
    shouldSkipAutoReloadForAttempt({
      attempt,
      currentUpdateId: 'old-id',
      targetUpdateId: 'new-id',
      nowMs: attemptedAtMs + AUTO_RELOAD_RETRY_WINDOW_MS - 1_000,
    }),
    true,
  );

  // After 10 minutes -> allow auto-reload again
  assert.equal(
    shouldSkipAutoReloadForAttempt({
      attempt,
      currentUpdateId: 'old-id',
      targetUpdateId: 'new-id',
      nowMs: attemptedAtMs + AUTO_RELOAD_RETRY_WINDOW_MS,
    }),
    false,
  );

  // Different targetUpdateId -> allow auto-reload
  assert.equal(
    shouldSkipAutoReloadForAttempt({
      attempt,
      currentUpdateId: 'old-id',
      targetUpdateId: 'newer-id',
      nowMs: attemptedAtMs + 5_000,
    }),
    false,
  );

  // Already running targetUpdateId -> do not skip
  assert.equal(
    shouldSkipAutoReloadForAttempt({
      attempt,
      currentUpdateId: 'new-id',
      targetUpdateId: 'new-id',
      nowMs: attemptedAtMs + 5_000,
    }),
    false,
  );

  // Null or invalid attempt -> do not skip
  assert.equal(
    shouldSkipAutoReloadForAttempt({
      attempt: null,
      currentUpdateId: 'old-id',
      targetUpdateId: 'new-id',
      nowMs: attemptedAtMs + 5_000,
    }),
    false,
  );
  assert.equal(parseUpdateRestartAttempt(null), null);
});

test('shouldShowUpdateBanner covers downloading, downloaded snooze, newer update, and restarting', () => {
  assert.equal(
    shouldShowUpdateBanner({
      status: 'idle',
      downloadedUpdateId: null,
      dismissedBannerUpdateId: null,
    }),
    false,
  );
  assert.equal(
    shouldShowUpdateBanner({
      status: 'checking',
      downloadedUpdateId: null,
      dismissedBannerUpdateId: null,
    }),
    false,
  );
  assert.equal(
    shouldShowUpdateBanner({
      status: 'error',
      downloadedUpdateId: null,
      dismissedBannerUpdateId: null,
    }),
    false,
  );

  // Downloading and restarting are always visible
  assert.equal(
    shouldShowUpdateBanner({
      status: 'downloading',
      downloadedUpdateId: null,
      dismissedBannerUpdateId: 'old-id',
    }),
    true,
  );
  assert.equal(
    shouldShowUpdateBanner({
      status: 'restarting',
      downloadedUpdateId: 'upd-1',
      dismissedBannerUpdateId: 'upd-1',
    }),
    true,
  );

  // Downloaded: visible until dismissed for that exact update ID
  assert.equal(
    shouldShowUpdateBanner({
      status: 'downloaded',
      downloadedUpdateId: 'upd-1',
      dismissedBannerUpdateId: null,
    }),
    true,
  );
  assert.equal(
    shouldShowUpdateBanner({
      status: 'downloaded',
      downloadedUpdateId: 'upd-1',
      dismissedBannerUpdateId: 'upd-1',
    }),
    false,
  );
  // Newer update re-shows banner even if older update was dismissed
  assert.equal(
    shouldShowUpdateBanner({
      status: 'downloaded',
      downloadedUpdateId: 'upd-2',
      dismissedBannerUpdateId: 'upd-1',
    }),
    true,
  );
  // Rollback / missing updateId uses sentinel key cleanly
  assert.equal(bannerDismissKeyForUpdate(null), PENDING_UPDATE_DISMISS_KEY);
  assert.equal(
    shouldShowUpdateBanner({
      status: 'downloaded',
      downloadedUpdateId: null,
      dismissedBannerUpdateId: PENDING_UPDATE_DISMISS_KEY,
    }),
    false,
  );
});

test('extractDownloadedUpdateSummary reads release notes, metadata, and fallback IDs safely', () => {
  assert.deepEqual(
    extractDownloadedUpdateSummary({
      id: 'a1b2c3d4-e5f6-7890-abcd-1234567890ab',
      extra: {
        expoClient: {
          extra: {
            otaReleaseNotes: [
              { id: '1', text: '  Add prominent OTA update banner  ' },
              { id: '2', text: 'Second bullet' },
            ],
          },
        },
      },
    }),
    {
      updateId: 'a1b2c3d4-e5f6-7890-abcd-1234567890ab',
      message: 'Add prominent OTA update banner',
    },
  );

  assert.deepEqual(
    extractDownloadedUpdateSummary({
      id: '99887766-5544-3322-1100-abcdef123456',
      metadata: {
        updateMessage: 'Fix review\n  diff scrolling',
      },
    }),
    {
      updateId: '99887766-5544-3322-1100-abcdef123456',
      message: 'Fix review diff scrolling',
    },
  );

  assert.deepEqual(extractDownloadedUpdateSummary(undefined, 'fallback-id-1234'), {
    updateId: 'fallback-id-1234',
    message: null,
  });

  assert.deepEqual(extractDownloadedUpdateSummary(null, null), {
    updateId: null,
    message: null,
  });
});

test('formatUpdateBannerSubtitle prefers truncated message and falls back to 8-char update ID', () => {
  assert.equal(
    formatUpdateBannerSubtitle({
      downloadedUpdateId: 'a1b2c3d4-e5f6-7890',
      downloadedUpdateMessage: 'Faster run timeline',
    }),
    'Faster run timeline',
  );

  assert.equal(
    formatUpdateBannerSubtitle({
      downloadedUpdateId: 'a1b2c3d4-e5f6-7890',
      downloadedUpdateMessage:
        'This is a very long OTA update summary that should be clipped cleanly',
      maxLength: 24,
    }),
    'This is a very long OTA…',
  );

  assert.equal(
    formatUpdateBannerSubtitle({
      downloadedUpdateId: 'a1b2c3d4-e5f6-7890',
      downloadedUpdateMessage: null,
    }),
    'a1b2c3d4',
  );

  assert.equal(
    formatUpdateBannerSubtitle({
      downloadedUpdateId: null,
      downloadedUpdateMessage: '   ',
    }),
    null,
  );
});

test('resolveSettingsTabBadge maps downloaded and error statuses cleanly', () => {
  assert.deepEqual(resolveSettingsTabBadge('downloaded'), { badge: '1', tone: 'accent' });
  assert.deepEqual(resolveSettingsTabBadge('error'), { badge: '!', tone: 'error' });
  assert.equal(resolveSettingsTabBadge('idle'), null);
  assert.equal(resolveSettingsTabBadge('checking'), null);
  assert.equal(resolveSettingsTabBadge('downloading'), null);
  assert.equal(resolveSettingsTabBadge('restarting'), null);
  assert.equal(resolveSettingsTabBadge('disabled'), null);
});

test('createAppUpdatesStore shares dismissal state, tracks lastError, and clears snooze only on newer update', () => {
  const store = createAppUpdatesStore();
  store.getState().setLastError('Offline during background check');
  assert.equal(store.getState().lastError, 'Offline during background check');
  assert.equal(store.getState().manualStatus, 'idle');

  store.getState().setDownloadedUpdate({ updateId: 'upd-1', message: 'First release' });
  assert.equal(store.getState().lastError, null);
  store.getState().dismissBanner();
  assert.equal(store.getState().dismissedBannerUpdateId, 'upd-1');

  // Re-setting same update preserves dismissal
  store.getState().setDownloadedUpdate({ updateId: 'upd-1', message: 'First release' });
  assert.equal(store.getState().dismissedBannerUpdateId, 'upd-1');

  // Newer update automatically clears dismissal
  store.getState().setDownloadedUpdate({ updateId: 'upd-2', message: 'Second release' });
  assert.equal(store.getState().dismissedBannerUpdateId, null);
  assert.equal(store.getState().downloadedUpdateId, 'upd-2');
  assert.equal(store.getState().downloadedUpdateMessage, 'Second release');

  // Explicit resetDismissal clears snooze for foreground resume
  store.getState().dismissBanner();
  assert.equal(store.getState().dismissedBannerUpdateId, 'upd-2');
  store.getState().resetDismissal();
  assert.equal(store.getState().dismissedBannerUpdateId, null);
});
