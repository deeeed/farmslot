import * as Haptics from 'expo-haptics';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { AppState, type AppStateStatus } from 'react-native';

import {
  type NativeSessionQuotaStoppedPayload,
  type PendingDecision,
  type Run,
  shouldDeliverNotification,
} from '@farmslot/protocol';

import { selectNotificationPreferences, useAttentionPrefsStore } from '../store/attention-prefs';
import { useWatchlistStore } from '../store/watchlist';

import {
  monitorViolationBody,
  monitorViolationDedupeKey,
  type MonitorViolationInput,
  monitorViolationTitle,
  normalizeMonitorViolation,
} from './notification-format';

let initialized = false;
const MONITOR_NOTIFICATION_DEDUPE_MS = 10 * 60 * 1000;
const DEDUPE_PRUNE_THRESHOLD = 200;
const recentMonitorNotificationAt = new Map<string, number>();
const recentDecisionNotificationAt = new Map<string, number>();
const recentRunNotificationAt = new Map<string, number>();
const recentCopilotNotificationAt = new Map<string, number>();
let currentAppState: AppStateStatus | string = AppState.currentState ?? 'unknown';

export interface CopilotReplyNotificationInput {
  title: string;
  body: string;
  sessionId: string;
  eventId?: string;
  route?: string;
}

export interface TestNotificationDeliveryResult {
  delivered: boolean;
  permissionStatus: string;
}

function pruneExpiredEntries(bucket: Map<string, number>, windowMs: number, now: number): void {
  if (bucket.size <= DEDUPE_PRUNE_THRESHOLD) return;
  for (const [entryKey, recordedAt] of bucket) {
    if (now - recordedAt >= windowMs) {
      bucket.delete(entryKey);
    }
  }
}

function recordIfFresh(
  bucket: Map<string, number>,
  key: string,
  windowMs: number,
  now = Date.now(),
): boolean {
  const previous = bucket.get(key);
  if (previous !== undefined && now - previous < windowMs) return false;
  bucket.set(key, now);
  pruneExpiredEntries(bucket, windowMs, now);
  return true;
}

function shouldNotifyMonitorViolation(
  violation: NonNullable<ReturnType<typeof normalizeMonitorViolation>>,
  now = Date.now(),
): boolean {
  return recordIfFresh(
    recentMonitorNotificationAt,
    monitorViolationDedupeKey(violation),
    MONITOR_NOTIFICATION_DEDUPE_MS,
    now,
  );
}

export function resetNotificationStateForTest(appState: AppStateStatus = 'background'): void {
  recentMonitorNotificationAt.clear();
  recentDecisionNotificationAt.clear();
  recentRunNotificationAt.clear();
  recentCopilotNotificationAt.clear();
  currentAppState = appState;
}

export function getNotificationDedupeSizesForTest(): {
  monitor: number;
  decision: number;
  run: number;
  copilot: number;
} {
  return {
    monitor: recentMonitorNotificationAt.size,
    decision: recentDecisionNotificationAt.size,
    run: recentRunNotificationAt.size,
    copilot: recentCopilotNotificationAt.size,
  };
}

export function decisionDeepLinkRoute(decision: PendingDecision): string {
  const runId = decision.runMeta?.runId?.trim();
  if (runId) {
    return `/run/${encodeURIComponent(runId)}`;
  }
  return `/decision/${encodeURIComponent(decision.id)}`;
}

export async function initNotifications() {
  if (initialized) return;
  initialized = true;

  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });

  const { status } = await Notifications.requestPermissionsAsync();
  if (status !== 'granted') return;

  AppState.addEventListener('change', (state) => {
    currentAppState = state;
  });

  // Handle notification tap → navigate
  Notifications.addNotificationResponseReceivedListener((response) => {
    const data = response.notification.request.content.data;
    // Remote PR notifications select their gateway profile in PRPushRegistration.
    if (data?.notificationId && data?.profileId) return;
    if (typeof data?.route === 'string' && data.route) {
      router.push(data.route);
    }
  });
}

export async function notifyDecision(decision: PendingDecision) {
  const preferences = selectNotificationPreferences(useAttentionPrefsStore.getState());
  const delivery = shouldDeliverNotification(preferences, { category: 'decisions' });
  if (!delivery.deliver) return;

  if (!recordIfFresh(recentDecisionNotificationAt, decision.id, MONITOR_NOTIFICATION_DEDUPE_MS)) {
    return;
  }

  if (preferences.haptics && currentAppState === 'active') {
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  }
  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Decision Required',
      body: decision.title,
      data: { route: decisionDeepLinkRoute(decision) },
      sound: preferences.sound,
    },
    trigger: null,
  });
}

export async function notifyViolation(payload: MonitorViolationInput) {
  const violation = normalizeMonitorViolation(payload);
  if (!violation) return;

  const preferences = selectNotificationPreferences(useAttentionPrefsStore.getState());
  const watchlistItems = useWatchlistStore.getState().items;
  const isWatched = watchlistItems.some((item) => item.slotId === violation.slotId);
  const delivery = shouldDeliverNotification(preferences, {
    category: 'violations',
    isWatched,
  });
  if (!delivery.deliver || !shouldNotifyMonitorViolation(violation)) return;

  if (preferences.haptics && currentAppState === 'active') {
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  }
  if (currentAppState === 'active') return;

  await Notifications.scheduleNotificationAsync({
    content: {
      title: monitorViolationTitle(violation),
      body: monitorViolationBody(violation),
      data: { route: `/slot/${encodeURIComponent(violation.slotId)}` },
      sound: preferences.sound,
    },
    trigger: null,
  });
}

export type RunCompletionNotice = Pick<
  Run,
  'id' | 'flowType' | 'ticketOrPr' | 'status' | 'slotId'
> & {
  metrics?: Pick<Run['metrics'], 'outcome'>;
};

export async function notifyRunCompleted(run: RunCompletionNotice) {
  const failed = run.status === 'failed';
  const category = failed ? 'runFailed' : 'runCompleted';
  const preferences = selectNotificationPreferences(useAttentionPrefsStore.getState());
  const watchlistState = useWatchlistStore.getState();
  const isWatched =
    watchlistState.isRunWatched(run.id) ||
    Boolean(run.slotId && watchlistState.items.some((item) => item.slotId === run.slotId));

  const delivery = shouldDeliverNotification(preferences, {
    category,
    isWatched,
  });
  if (!delivery.deliver) return;

  const dedupeKey = `${run.id}:${run.status}`;
  if (!recordIfFresh(recentRunNotificationAt, dedupeKey, MONITOR_NOTIFICATION_DEDUPE_MS)) {
    return;
  }

  if (preferences.haptics && currentAppState === 'active') {
    await Haptics.notificationAsync(
      failed ? Haptics.NotificationFeedbackType.Error : Haptics.NotificationFeedbackType.Success,
    );
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title: failed ? 'Run Failed' : 'Run Completed',
      body: `${run.flowType}: ${run.ticketOrPr} — ${run.metrics?.outcome ?? run.status}`,
      data: { route: `/run/${encodeURIComponent(run.id)}` },
      sound: preferences.sound,
    },
    trigger: null,
  });
}

export async function notifyCopilotReply(input: CopilotReplyNotificationInput) {
  const preferences = selectNotificationPreferences(useAttentionPrefsStore.getState());
  const delivery = shouldDeliverNotification(preferences, { category: 'copilot' });
  if (!delivery.deliver) return;

  const dedupeKey = input.eventId || `${input.sessionId}:${input.title}:${input.body}`;
  if (!recordIfFresh(recentCopilotNotificationAt, dedupeKey, MONITOR_NOTIFICATION_DEDUPE_MS)) {
    return;
  }

  if (preferences.haptics && currentAppState === 'active') {
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title: input.title,
      body: input.body,
      data: { route: input.route ?? '/(tabs)/copilot' },
      sound: preferences.sound,
    },
    trigger: null,
  });
}

export async function notifyQuotaStopped(stopped: NativeSessionQuotaStoppedPayload) {
  const preferences = selectNotificationPreferences(useAttentionPrefsStore.getState());
  if (!shouldDeliverNotification(preferences, { category: 'copilot' }).deliver) return;
  const { sessionId, executionNodeId, message } = stopped;
  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Rate-limited chat stopped',
      body: message,
      data: {
        route: `/native?sessionId=${encodeURIComponent(sessionId)}&executionNodeId=${encodeURIComponent(executionNodeId)}`,
      },
      sound: preferences.sound,
    },
    trigger: null,
  });
}

export async function sendTestNotification(): Promise<TestNotificationDeliveryResult> {
  const preferences = selectNotificationPreferences(useAttentionPrefsStore.getState());
  if (preferences.haptics) {
    await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }

  let permission = await Notifications.getPermissionsAsync();
  if (permission.status !== 'granted') {
    permission = await Notifications.requestPermissionsAsync();
  }
  if (permission.status !== 'granted') {
    return { delivered: false, permissionStatus: permission.status };
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Farmslot Test Alert',
      body: 'Companion notifications are active.',
      data: { route: '/(tabs)/settings' },
      sound: preferences.sound,
    },
    trigger: null,
  });
  return { delivered: true, permissionStatus: permission.status };
}
