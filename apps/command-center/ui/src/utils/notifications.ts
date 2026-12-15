import {
  defaultNotificationPreferences,
  isNotificationSnoozed,
  type NotificationCategory,
  type NotificationPreferences,
  sanitizeNotificationPreferences,
  shouldDeliverNotification,
} from '@farmslot/protocol';

import { safeLsGet, safeLsSet } from './storage.js';
import { navigateHash } from './url-state.js';
// Browser Notification API wrapper for farmslot alerts

let permissionGranted = false;
export const NOTIFICATION_PREFS_KEY = 'farmslot-notification-prefs-v1';
const ATTENTION_PREFS_KEY = 'farmslot-attention-alerts';
export const NOTIFICATION_PREFERENCES_CHANGED = 'farmslot-notification-preferences-changed';
export const ATTENTION_PREFERENCES_CHANGED = 'farmslot-attention-preferences-changed';
export const OPEN_COPILOT_OVERLAY_EVENT = 'farmslot-open-copilot-overlay';

export type NotificationPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export function formatSnoozeUntil(untilMs: number): string {
  if (!Number.isFinite(untilMs)) return '';
  return new Date(untilMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export const NOTIFICATION_PERMISSION_META: Readonly<
  Record<NotificationPermissionState, { label: string; tone: 'ok' | 'fail' | 'warn' }>
> = {
  granted: { label: 'Granted', tone: 'ok' },
  denied: { label: 'Blocked', tone: 'fail' },
  default: { label: 'Not enabled', tone: 'warn' },
  unsupported: { label: 'Unsupported', tone: 'warn' },
};

export interface AttentionAlertPreferences {
  attentionEnabled: boolean;
  sound: boolean;
  backgroundNotifications: boolean;
}

export interface NotifyOptions {
  body?: string;
  tag?: string;
  route?: string;
  attention?: boolean;
  /** Snapshot lifecycle already deduplicates this condition. */
  dedupe?: boolean;
  category?: NotificationCategory;
  isWatched?: boolean;
  /** Bypass category/snooze/focus suppression for explicit user test alerts. */
  force?: boolean;
}

export interface TestNotificationResult {
  delivered: 'os' | 'sound-only' | 'unsupported';
  permission: NotificationPermissionState;
}

const DEFAULT_ATTENTION_PREFS: AttentionAlertPreferences = {
  attentionEnabled: true,
  sound: true,
  backgroundNotifications: true,
};

const SUPPRESS_MS = 5_000; // suppress duplicate triggers within 5s
const recentTags = new Map<string, number>();

function dispatchPreferenceEvents(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(NOTIFICATION_PREFERENCES_CHANGED));
  window.dispatchEvent(new Event(ATTENTION_PREFERENCES_CHANGED));
}

export function normalizeAttentionAlertPreferences(value: unknown): AttentionAlertPreferences {
  if (!value || typeof value !== 'object') return { ...DEFAULT_ATTENTION_PREFS };
  const candidate = value as Partial<AttentionAlertPreferences>;
  return {
    attentionEnabled: candidate.attentionEnabled !== false,
    sound: candidate.sound !== false,
    backgroundNotifications: candidate.backgroundNotifications !== false,
  };
}

export function getNotificationPreferences(): NotificationPreferences {
  try {
    const raw = safeLsGet(NOTIFICATION_PREFS_KEY);
    if (raw !== null) {
      return sanitizeNotificationPreferences(JSON.parse(raw));
    }
    const legacyRaw = safeLsGet(ATTENTION_PREFS_KEY);
    if (legacyRaw !== null) {
      return sanitizeNotificationPreferences(JSON.parse(legacyRaw));
    }
    return defaultNotificationPreferences();
  } catch (error) {
    console.warn('[notifications] failed to read notification preferences:', error);
    return defaultNotificationPreferences();
  }
}

export function setNotificationPreferences(
  preferences: NotificationPreferences,
): NotificationPreferences {
  const sanitized = sanitizeNotificationPreferences(preferences);
  safeLsSet(NOTIFICATION_PREFS_KEY, JSON.stringify(sanitized));
  const legacy: AttentionAlertPreferences = {
    attentionEnabled: sanitized.enabled,
    sound: sanitized.sound,
    backgroundNotifications: sanitized.backgroundNotifications,
  };
  safeLsSet(ATTENTION_PREFS_KEY, JSON.stringify(legacy));
  dispatchPreferenceEvents();
  return sanitized;
}

export function getAttentionAlertPreferences(): AttentionAlertPreferences {
  const prefs = getNotificationPreferences();
  return {
    attentionEnabled: prefs.enabled,
    sound: prefs.sound,
    backgroundNotifications: prefs.backgroundNotifications,
  };
}

export function setAttentionAlertPreferences(preferences: AttentionAlertPreferences): void {
  const current = getNotificationPreferences();
  const normalized = normalizeAttentionAlertPreferences(preferences);
  setNotificationPreferences({
    ...current,
    enabled: normalized.attentionEnabled,
    sound: normalized.sound,
    backgroundNotifications: normalized.backgroundNotifications,
  });
}

export function snoozeNotifications(
  durationMs: number,
  nowMs = Date.now(),
): NotificationPreferences {
  const current = getNotificationPreferences();
  const snoozedUntilMs =
    Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(nowMs + durationMs) : null;
  return setNotificationPreferences({
    ...current,
    snoozedUntilMs,
  });
}

export function clearNotificationSnooze(): NotificationPreferences {
  const current = getNotificationPreferences();
  return setNotificationPreferences({
    ...current,
    snoozedUntilMs: null,
  });
}

export function getNotificationPermissionState(): NotificationPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  const permission = Notification.permission;
  if (permission === 'granted') {
    permissionGranted = true;
    return 'granted';
  }
  if (permission === 'denied') {
    permissionGranted = false;
    return 'denied';
  }
  permissionGranted = false;
  return 'default';
}

function playAttentionSound(): void {
  if (typeof window === 'undefined') return;
  // Contexts are intentionally short-lived so no audio resource survives an alert.
  // Gateway event dedupe makes overlapping contexts exceptional.
  const AudioContextCtor = window.AudioContext;
  if (!AudioContextCtor) return;
  const context = new AudioContextCtor();
  const gain = context.createGain();
  gain.gain.setValueAtTime(0.0001, context.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.28);
  gain.connect(context.destination);
  for (const [frequency, offset] of [
    [660, 0],
    [880, 0.12],
  ] as const) {
    const oscillator = context.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start(context.currentTime + offset);
    oscillator.stop(context.currentTime + offset + 0.14);
  }
  void context.resume().then(
    () => window.setTimeout(() => void context.close(), 500),
    (error) => {
      console.warn('[notifications] attention sound was blocked:', error);
      void context.close();
    },
  );
}

export async function requestPermission(): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission === 'granted') {
    permissionGranted = true;
    dispatchPreferenceEvents();
    return true;
  }
  if (Notification.permission === 'denied') {
    permissionGranted = false;
    dispatchPreferenceEvents();
    return false;
  }
  const result = await Notification.requestPermission();
  permissionGranted = result === 'granted';
  dispatchPreferenceEvents();
  return permissionGranted;
}

function shouldPlaySound(preferences: NotificationPreferences, options?: NotifyOptions): boolean {
  if (!preferences.sound) return false;
  if (options?.attention || options?.force) return true;
  if (!options?.category) return false;
  // Quiet informational run completions only chime when the tab is unfocused.
  if (options.category === 'runCompleted') {
    return typeof document === 'undefined' || !document.hasFocus();
  }
  return true;
}

function handleNotificationClick(route: string): void {
  if (typeof window === 'undefined') return;
  window.focus();
  if (route === '#copilot-overlay') {
    window.dispatchEvent(new CustomEvent(OPEN_COPILOT_OVERLAY_EVENT));
    return;
  }
  navigateHash(route);
}

const NOTIFICATION_ICON_SELECTORS = [
  'link[rel="apple-touch-icon"]',
  'link[rel="icon"][href$=".ico"]',
  'link[rel="icon"]',
] as const;

function resolveNotificationIconUrl(): string {
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    for (const selector of NOTIFICATION_ICON_SELECTORS) {
      const link = document.querySelector<HTMLLinkElement>(selector);
      if (link?.href) return link.href;
    }
  }
  return '/favicon.ico';
}

export function notify(title: string, options?: NotifyOptions): void {
  const preferences = getNotificationPreferences();

  if (!options?.force) {
    if (options?.category) {
      const decision = shouldDeliverNotification(preferences, {
        category: options.category,
        isWatched: options.isWatched,
      });
      if (!decision.deliver) return;
    } else if (!preferences.enabled || isNotificationSnoozed(preferences)) {
      return;
    }
  }

  // Deduplicate by tag within suppress window unless explicitly disabled or forced.
  const shouldDedupeTag = Boolean(options?.tag && options.dedupe !== false && !options?.force);
  if (shouldDedupeTag && options?.tag) {
    const last = recentTags.get(options.tag);
    if (last && Date.now() - last < SUPPRESS_MS) return;
    recentTags.set(options.tag, Date.now());
  }

  if (shouldPlaySound(preferences, options)) {
    playAttentionSound();
  }

  const permission = getNotificationPermissionState();
  const hasPermission = permissionGranted || permission === 'granted';
  if (!hasPermission) return;

  if (!options?.force) {
    if (!preferences.backgroundNotifications) return;
    if (typeof document !== 'undefined' && document.hasFocus()) return;
  }

  if (typeof window === 'undefined' || !('Notification' in window)) return;

  const n = new Notification(title, {
    body: options?.body,
    tag: options?.tag,
    icon: resolveNotificationIconUrl(),
  });

  if (options?.route) {
    const targetRoute = options.route;
    n.onclick = () => {
      handleNotificationClick(targetRoute);
      n.close();
    };
  }
}

export async function sendTestNotification(): Promise<TestNotificationResult> {
  const permission = getNotificationPermissionState();
  const prefs = getNotificationPreferences();

  if (permission === 'granted') {
    notify('Farmslot test alert', {
      body: 'Browser notifications and sound alerts are working.',
      tag: `farmslot-test-${Date.now()}`,
      route: '#config/settings',
      force: true,
      dedupe: false,
    });
    return { delivered: 'os', permission };
  }

  if (prefs.sound) {
    playAttentionSound();
  }
  return {
    delivered: permission === 'unsupported' ? 'unsupported' : 'sound-only',
    permission,
  };
}
