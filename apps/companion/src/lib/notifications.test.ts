import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  defaultNotificationPreferences,
  type NotificationPreferences,
  type PendingDecision,
} from '@farmslot/protocol';

const scheduled: Array<{
  content: { title?: string; body?: string; data?: Record<string, unknown>; sound?: boolean };
}> = [];
const hapticsFired: string[] = [];
let permissionStatus: 'granted' | 'denied' = 'granted';
let currentPrefs: NotificationPreferences = defaultNotificationPreferences();
let watchedRunIds = new Set<string>();
let watchedItems: Array<{ slotId?: string }> = [];

mock.module('expo-haptics', {
  namedExports: {
    NotificationFeedbackType: { Warning: 'warning', Success: 'success', Error: 'error' },
    notificationAsync: async (kind: string) => {
      hapticsFired.push(kind);
    },
  },
});

mock.module('expo-notifications', {
  namedExports: {
    setNotificationHandler: () => undefined,
    getPermissionsAsync: async () => ({ status: permissionStatus }),
    requestPermissionsAsync: async () => ({ status: permissionStatus }),
    addNotificationResponseReceivedListener: () => ({ remove: () => undefined }),
    scheduleNotificationAsync: async (req: {
      content: { title?: string; body?: string; data?: Record<string, unknown>; sound?: boolean };
    }) => {
      scheduled.push(req);
      return 'notif-1';
    },
  },
});

mock.module('expo-router', {
  namedExports: {
    router: { push: () => undefined },
  },
});

mock.module('react-native', {
  namedExports: {
    AppState: {
      currentState: 'background',
      addEventListener: () => ({ remove: () => undefined }),
    },
  },
});

mock.module('../store/attention-prefs', {
  namedExports: {
    selectNotificationPreferences: (state: NotificationPreferences) => ({
      ...state,
      categories: { ...state.categories },
    }),
    useAttentionPrefsStore: {
      getState: () => currentPrefs,
    },
  },
});

mock.module('../store/watchlist', {
  namedExports: {
    useWatchlistStore: {
      getState: () => ({
        items: watchedItems,
        isRunWatched: (runId: string) => watchedRunIds.has(runId),
      }),
    },
  },
});

import type { RunCompletionNotice } from './notifications';

let notificationsModulePromise: Promise<typeof import('./notifications')> | undefined;
function loadNotifications() {
  notificationsModulePromise ??= import('./notifications');
  return notificationsModulePromise;
}

async function resetMocks() {
  const { resetNotificationStateForTest } = await loadNotifications();
  scheduled.length = 0;
  hapticsFired.length = 0;
  permissionStatus = 'granted';
  currentPrefs = defaultNotificationPreferences();
  watchedRunIds = new Set<string>();
  watchedItems = [];
  resetNotificationStateForTest('background');
}

function makeDecision(overrides: Partial<PendingDecision> = {}): PendingDecision {
  return {
    id: 'dec-1',
    type: 'engine_human_gate',
    slotId: 'slot-a',
    title: 'Approve PR merge',
    description: 'Ready to merge',
    context: {},
    actions: [],
    createdAt: '2026-12-06T00:00:00Z',
    runMeta: {
      runId: 'run-42',
      flowType: 'fix-bug',
      ticketOrPr: 'PR-42',
    },
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunCompletionNotice> = {}): RunCompletionNotice {
  return {
    id: 'run-99',
    flowType: 'fix-bug',
    ticketOrPr: 'PR-99',
    status: 'done',
    slotId: 'slot-a',
    ...overrides,
  };
}

test('notifyDecision deep-links directly to run or decision route and honors snooze/category', async () => {
  await resetMocks();
  const { decisionDeepLinkRoute, notifyDecision } = await loadNotifications();
  assert.equal(decisionDeepLinkRoute(makeDecision()), '/run/run-42');
  assert.equal(decisionDeepLinkRoute(makeDecision({ runMeta: undefined })), '/decision/dec-1');

  await notifyDecision(makeDecision());
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.content.data?.route, '/run/run-42');

  // Snoozed suppresses delivery.
  currentPrefs = { ...defaultNotificationPreferences(), snoozedUntilMs: Date.now() + 60_000 };
  await notifyDecision(makeDecision({ id: 'dec-2' }));
  assert.equal(scheduled.length, 1);

  // Category disabled suppresses delivery.
  currentPrefs = {
    ...defaultNotificationPreferences(),
    categories: { ...defaultNotificationPreferences().categories, decisions: false },
  };
  await notifyDecision(makeDecision({ id: 'dec-3' }));
  assert.equal(scheduled.length, 1);
});

test('notifyRunCompleted routes by runCompleted/runFailed and honors watchlistOnly focus mode', async () => {
  await resetMocks();
  const { notifyRunCompleted } = await loadNotifications();
  currentPrefs = { ...defaultNotificationPreferences(), watchlistOnly: true };

  // Unwatched run completion is suppressed under watchlistOnly.
  await notifyRunCompleted(makeRun({ id: 'unwatched-1', status: 'done' }));
  assert.equal(scheduled.length, 0);

  // Watched failed run delivers with Run Failed title and run route.
  watchedRunIds.add('watched-fail');
  await notifyRunCompleted(makeRun({ id: 'watched-fail', status: 'failed' }));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.content.title, 'Run Failed');
  assert.equal(scheduled[0]?.content.data?.route, '/run/watched-fail');

  // Disabled runCompleted category suppresses even watched completion.
  watchedRunIds.add('watched-done');
  currentPrefs = {
    ...defaultNotificationPreferences(),
    categories: { ...defaultNotificationPreferences().categories, runCompleted: false },
  };
  await notifyRunCompleted(makeRun({ id: 'watched-done', status: 'done' }));
  assert.equal(scheduled.length, 1);
});

test('notifyViolation honors watchlistOnly against watched slot items', async () => {
  await resetMocks();
  const { notifyViolation } = await loadNotifications();
  currentPrefs = { ...defaultNotificationPreferences(), watchlistOnly: true };

  await notifyViolation({
    violation: {
      slotId: 'slot-1',
      type: 'stuck',
      message: 'Worker idle',
      nudgeSent: null,
      timestamp: '2026-12-06T00:00:00Z',
    },
  });
  assert.equal(scheduled.length, 0);

  watchedItems = [{ slotId: 'slot-1' }];
  await notifyViolation({
    violation: {
      slotId: 'slot-1',
      type: 'stuck',
      message: 'Worker idle',
      nudgeSent: null,
      timestamp: '2026-12-06T00:00:00Z',
    },
  });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.content.data?.route, '/slot/slot-1');
});

test('notifyCopilotReply deduplicates by eventId, routes to Co-Pilot tab, and honors copilot category', async () => {
  await resetMocks();
  const { notifyCopilotReply } = await loadNotifications();
  currentPrefs = { ...defaultNotificationPreferences(), watchlistOnly: true };

  // Co-Pilot replies bypass watchlistOnly and route to /(tabs)/copilot.
  await notifyCopilotReply({
    title: 'Co-Pilot replied',
    body: 'Build is green.',
    sessionId: 'sess-1',
    eventId: 'copilot:reply:sess-1:t1',
  });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.content.data?.route, '/(tabs)/copilot');

  // Duplicate eventId is suppressed.
  await notifyCopilotReply({
    title: 'Co-Pilot replied',
    body: 'Build is green.',
    sessionId: 'sess-1',
    eventId: 'copilot:reply:sess-1:t1',
  });
  assert.equal(scheduled.length, 1);

  // Disabling copilot category suppresses delivery.
  currentPrefs = {
    ...defaultNotificationPreferences(),
    categories: { ...defaultNotificationPreferences().categories, copilot: false },
  };
  await notifyCopilotReply({
    title: 'Co-Pilot replied',
    body: 'Another update',
    sessionId: 'sess-1',
    eventId: 'copilot:reply:sess-1:t2',
  });
  assert.equal(scheduled.length, 1);
});

test('sendTestNotification schedules a test notification and reports permission status', async () => {
  await resetMocks();
  const { sendTestNotification } = await loadNotifications();
  const ok = await sendTestNotification();
  assert.deepEqual(ok, { delivered: true, permissionStatus: 'granted' });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]?.content.title, 'Farmslot Test Alert');
  assert.equal(hapticsFired.length, 1);

  permissionStatus = 'denied';
  const denied = await sendTestNotification();
  assert.deepEqual(denied, { delivered: false, permissionStatus: 'denied' });
  assert.equal(scheduled.length, 1);
});

test('notification dedupe maps prune expired entries once size exceeds 200', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  await resetMocks();
  const {
    getNotificationDedupeSizesForTest,
    notifyCopilotReply,
    notifyDecision,
    notifyRunCompleted,
    notifyViolation,
  } = await loadNotifications();

  for (let i = 0; i < 205; i++) {
    await notifyDecision(makeDecision({ id: `dec-old-${i}` }));
    await notifyRunCompleted(makeRun({ id: `run-old-${i}`, status: 'done' }));
    await notifyCopilotReply({
      title: 'Co-Pilot',
      body: 'Reply',
      sessionId: 'sess-1',
      eventId: `evt-old-${i}`,
    });
    await notifyViolation({
      violation: {
        slotId: `slot-${i}`,
        type: 'stuck',
        message: `msg-${i}`,
        nudgeSent: null,
        timestamp: '2026-12-06T00:00:00Z',
      },
    });
  }
  // Within the 10-minute dedupe window, entries remain retained.
  assert.deepEqual(getNotificationDedupeSizesForTest(), {
    monitor: 205,
    decision: 205,
    run: 205,
    copilot: 205,
  });

  // Advance past the 10-minute dedupe window and send one fresh notification per bucket.
  t.mock.timers.tick(10 * 60 * 1000 + 1);
  await notifyDecision(makeDecision({ id: 'dec-fresh' }));
  await notifyRunCompleted(makeRun({ id: 'run-fresh', status: 'done' }));
  await notifyCopilotReply({
    title: 'Co-Pilot',
    body: 'Fresh',
    sessionId: 'sess-1',
    eventId: 'evt-fresh',
  });
  await notifyViolation({
    violation: {
      slotId: 'slot-fresh',
      type: 'stuck',
      message: 'fresh',
      nudgeSent: null,
      timestamp: '2026-12-06T00:00:00Z',
    },
  });

  // Expired entries are pruned, leaving only the freshly recorded entries.
  assert.deepEqual(getNotificationDedupeSizesForTest(), {
    monitor: 1,
    decision: 1,
    run: 1,
    copilot: 1,
  });
});
