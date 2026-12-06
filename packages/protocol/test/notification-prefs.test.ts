import assert from 'node:assert/strict';
import test from 'node:test';

import {
  defaultNotificationPreferences,
  isNotificationCategory,
  isNotificationSnoozed,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_DEFINITIONS,
  NOTIFICATION_SNOOZE_PRESETS,
  sanitizeNotificationPreferences,
  shouldDeliverNotification,
} from '../src/notification-prefs.js';

test('defaultNotificationPreferences returns fresh defaults with all categories enabled', () => {
  const first = defaultNotificationPreferences();
  const second = defaultNotificationPreferences();

  assert.deepEqual(first, {
    enabled: true,
    sound: true,
    haptics: true,
    backgroundNotifications: true,
    watchlistOnly: false,
    snoozedUntilMs: null,
    categories: {
      decisions: true,
      copilot: true,
      watched: true,
      runCompleted: true,
      runFailed: true,
      violations: true,
    },
  });

  first.categories.decisions = false;
  assert.equal(second.categories.decisions, true, 'defaults must not share mutable category maps');
});

test('NOTIFICATION_CATEGORY_DEFINITIONS covers every NotificationCategory cleanly', () => {
  assert.deepEqual(
    NOTIFICATION_CATEGORY_DEFINITIONS.map((d) => d.id),
    [...NOTIFICATION_CATEGORIES],
  );
  for (const def of NOTIFICATION_CATEGORY_DEFINITIONS) {
    assert.ok(def.label.length > 0);
    assert.ok(def.description.length > 0);
    assert.equal(def.defaultEnabled, true);
    assert.equal(isNotificationCategory(def.id), true);
  }
  assert.equal(isNotificationCategory('unknown'), false);
  assert.equal(NOTIFICATION_SNOOZE_PRESETS.length, 3);
});

test('sanitizeNotificationPreferences migrates legacy Command Center and Companion shapes', () => {
  const fromCommandCenter = sanitizeNotificationPreferences({
    attentionEnabled: false,
    sound: false,
    backgroundNotifications: false,
  });
  assert.equal(fromCommandCenter.enabled, false);
  assert.equal(fromCommandCenter.sound, false);
  assert.equal(fromCommandCenter.backgroundNotifications, false);
  assert.equal(fromCommandCenter.haptics, true);
  assert.equal(fromCommandCenter.watchlistOnly, false);
  assert.equal(fromCommandCenter.snoozedUntilMs, null);
  assert.equal(fromCommandCenter.categories.decisions, true);

  const fromCompanion = sanitizeNotificationPreferences({
    enabled: true,
    sound: false,
    haptics: false,
  });
  assert.equal(fromCompanion.enabled, true);
  assert.equal(fromCompanion.sound, false);
  assert.equal(fromCompanion.haptics, false);
  assert.equal(fromCompanion.backgroundNotifications, true);
});

test('sanitizeNotificationPreferences rejects corrupt, malformed, and unknown values safely', () => {
  assert.deepEqual(sanitizeNotificationPreferences(null), defaultNotificationPreferences());
  assert.deepEqual(sanitizeNotificationPreferences([]), defaultNotificationPreferences());
  assert.deepEqual(sanitizeNotificationPreferences('bad'), defaultNotificationPreferences());

  const sanitized = sanitizeNotificationPreferences({
    enabled: 'yes',
    sound: 0,
    haptics: null,
    backgroundNotifications: undefined,
    watchlistOnly: true,
    snoozedUntilMs: -50,
    categories: {
      decisions: false,
      copilot: 'nope',
      unknownCategory: false,
    },
  });

  assert.equal(sanitized.enabled, true);
  assert.equal(sanitized.sound, true);
  assert.equal(sanitized.haptics, true);
  assert.equal(sanitized.backgroundNotifications, true);
  assert.equal(sanitized.watchlistOnly, true);
  assert.equal(sanitized.snoozedUntilMs, null);
  assert.equal(sanitized.categories.decisions, false);
  assert.equal(sanitized.categories.copilot, true);

  const validSnooze = sanitizeNotificationPreferences({ snoozedUntilMs: 1_700_000_000_000.9 });
  assert.equal(validSnooze.snoozedUntilMs, 1_700_000_000_000);
});

test('isNotificationSnoozed checks strict future boundary against nowMs', () => {
  assert.equal(isNotificationSnoozed({ snoozedUntilMs: null }, 1_000), false);
  assert.equal(isNotificationSnoozed({ snoozedUntilMs: 1_000 }, 1_000), false);
  assert.equal(isNotificationSnoozed({ snoozedUntilMs: 999 }, 1_000), false);
  assert.equal(isNotificationSnoozed({ snoozedUntilMs: 1_001 }, 1_000), true);
});

test('shouldDeliverNotification enforces disabled, snoozed, category-off, and watchlistOnly policy', () => {
  const base = defaultNotificationPreferences();

  // Default delivers everything.
  assert.deepEqual(shouldDeliverNotification(base, { category: 'runCompleted', nowMs: 100 }), {
    deliver: true,
  });

  // Master switch off takes highest precedence.
  assert.deepEqual(
    shouldDeliverNotification(
      { ...base, enabled: false, snoozedUntilMs: 500 },
      { category: 'decisions', nowMs: 100 },
    ),
    { deliver: false, reason: 'disabled' },
  );

  // Active snooze suppresses all categories until expiry.
  assert.deepEqual(
    shouldDeliverNotification(
      { ...base, snoozedUntilMs: 500 },
      { category: 'decisions', nowMs: 100 },
    ),
    { deliver: false, reason: 'snoozed' },
  );
  assert.deepEqual(
    shouldDeliverNotification(
      { ...base, snoozedUntilMs: 500 },
      { category: 'decisions', nowMs: 500 },
    ),
    { deliver: true },
  );

  // Category switch off suppresses only that category.
  assert.deepEqual(
    shouldDeliverNotification(
      { ...base, categories: { ...base.categories, copilot: false } },
      { category: 'copilot', nowMs: 100 },
    ),
    { deliver: false, reason: 'category-off' },
  );

  // Watchlist-only suppresses unwatched non-decision/non-copilot alerts,
  // while allowing watched items and honoring decisions/copilot categories directly.
  const focused = { ...base, watchlistOnly: true };
  assert.deepEqual(
    shouldDeliverNotification(focused, { category: 'runCompleted', isWatched: false, nowMs: 100 }),
    { deliver: false, reason: 'not-watched' },
  );
  assert.deepEqual(shouldDeliverNotification(focused, { category: 'runFailed', nowMs: 100 }), {
    deliver: false,
    reason: 'not-watched',
  });
  assert.deepEqual(
    shouldDeliverNotification(focused, { category: 'violations', isWatched: false, nowMs: 100 }),
    { deliver: false, reason: 'not-watched' },
  );
  assert.deepEqual(
    shouldDeliverNotification(focused, { category: 'runFailed', isWatched: true, nowMs: 100 }),
    { deliver: true },
  );
  assert.deepEqual(
    shouldDeliverNotification(focused, { category: 'watched', isWatched: true, nowMs: 100 }),
    { deliver: true },
  );
  assert.deepEqual(
    shouldDeliverNotification(focused, { category: 'decisions', isWatched: false, nowMs: 100 }),
    { deliver: true },
  );
  assert.deepEqual(
    shouldDeliverNotification(focused, { category: 'copilot', isWatched: false, nowMs: 100 }),
    { deliver: true },
  );
  assert.deepEqual(
    shouldDeliverNotification(
      { ...focused, categories: { ...focused.categories, copilot: false } },
      { category: 'copilot', isWatched: false, nowMs: 100 },
    ),
    { deliver: false, reason: 'category-off' },
  );
});
