export * from './copilot-notification-tracker.js';

export type NotificationCategory =
  | 'decisions'
  | 'copilot'
  | 'watched'
  | 'runCompleted'
  | 'runFailed'
  | 'violations';

export type NotificationCategoryMap = Record<NotificationCategory, boolean>;

export interface NotificationPreferences {
  enabled: boolean;
  sound: boolean;
  haptics: boolean;
  backgroundNotifications: boolean;
  watchlistOnly: boolean;
  snoozedUntilMs: number | null;
  categories: NotificationCategoryMap;
}

export interface NotificationCategoryDefinition {
  readonly id: NotificationCategory;
  readonly label: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
}

export interface NotificationSnoozePreset {
  readonly id: '30m' | '1h' | '8h';
  readonly label: string;
  readonly durationMs: number;
}

export type NotificationSuppressionReason = 'disabled' | 'snoozed' | 'category-off' | 'not-watched';

export interface NotificationDeliveryContext {
  readonly category: NotificationCategory;
  readonly isWatched?: boolean;
  readonly nowMs?: number;
}

export interface NotificationDeliveryDecision {
  readonly deliver: boolean;
  readonly reason?: NotificationSuppressionReason;
}

export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = [
  'decisions',
  'copilot',
  'watched',
  'runCompleted',
  'runFailed',
  'violations',
];

export const NOTIFICATION_CATEGORY_DEFINITIONS: readonly NotificationCategoryDefinition[] = [
  {
    id: 'decisions',
    label: 'Decisions & gates',
    description: 'Human approval gates, review requests, and blocked decisions',
    defaultEnabled: true,
  },
  {
    id: 'copilot',
    label: 'Co-Pilot replies & cards',
    description: 'Completed Co-Pilot replies and new interactive cards',
    defaultEnabled: true,
  },
  {
    id: 'watched',
    label: 'Watched sessions',
    description: 'Activity on pinned or watched runs and native sessions',
    defaultEnabled: true,
  },
  {
    id: 'runCompleted',
    label: 'Run completions',
    description: 'Runs that finish cleanly',
    defaultEnabled: true,
  },
  {
    id: 'runFailed',
    label: 'Run failures',
    description: 'Runs that fail or abort',
    defaultEnabled: true,
  },
  {
    id: 'violations',
    label: 'Monitor alerts',
    description: 'Monitor violations and stalled-slot warnings',
    defaultEnabled: true,
  },
];

export const NOTIFICATION_SNOOZE_PRESETS: readonly NotificationSnoozePreset[] = [
  { id: '30m', label: '30m', durationMs: 30 * 60 * 1000 },
  { id: '1h', label: '1h', durationMs: 60 * 60 * 1000 },
  { id: '8h', label: '8h', durationMs: 8 * 60 * 60 * 1000 },
];

const NOTIFICATION_CATEGORY_SET: ReadonlySet<string> = new Set<string>(NOTIFICATION_CATEGORIES);

const WATCHLIST_EXEMPT_CATEGORIES: ReadonlySet<NotificationCategory> =
  new Set<NotificationCategory>(['decisions', 'copilot']);

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && NOTIFICATION_CATEGORY_SET.has(value);
}

export function defaultNotificationCategories(): NotificationCategoryMap {
  return {
    decisions: true,
    copilot: true,
    watched: true,
    runCompleted: true,
    runFailed: true,
    violations: true,
  };
}

export function defaultNotificationPreferences(): NotificationPreferences {
  return {
    enabled: true,
    sound: true,
    haptics: true,
    backgroundNotifications: true,
    watchlistOnly: false,
    snoozedUntilMs: null,
    categories: defaultNotificationCategories(),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readSnoozedUntilMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.floor(value);
}

export function sanitizeNotificationPreferences(raw: unknown): NotificationPreferences {
  const defaults = defaultNotificationPreferences();
  if (!isPlainRecord(raw)) {
    return defaults;
  }

  // Migrate legacy shapes:
  // - Command Center: { attentionEnabled, sound, backgroundNotifications }
  // - Companion: { enabled, sound, haptics }
  const enabled =
    typeof raw.enabled === 'boolean'
      ? raw.enabled
      : typeof raw.attentionEnabled === 'boolean'
        ? raw.attentionEnabled
        : defaults.enabled;

  const categories = defaultNotificationCategories();
  if (isPlainRecord(raw.categories)) {
    for (const category of NOTIFICATION_CATEGORIES) {
      const candidate = raw.categories[category];
      if (typeof candidate === 'boolean') {
        categories[category] = candidate;
      }
    }
  }

  return {
    enabled,
    sound: readBoolean(raw.sound, defaults.sound),
    haptics: readBoolean(raw.haptics, defaults.haptics),
    backgroundNotifications: readBoolean(
      raw.backgroundNotifications,
      defaults.backgroundNotifications,
    ),
    watchlistOnly: readBoolean(raw.watchlistOnly, defaults.watchlistOnly),
    snoozedUntilMs: readSnoozedUntilMs(raw.snoozedUntilMs),
    categories,
  };
}

export function isNotificationSnoozed(
  prefs: Pick<NotificationPreferences, 'snoozedUntilMs'>,
  nowMs = Date.now(),
): boolean {
  return (
    typeof prefs.snoozedUntilMs === 'number' &&
    Number.isFinite(prefs.snoozedUntilMs) &&
    prefs.snoozedUntilMs > nowMs
  );
}

export function shouldDeliverNotification(
  prefs: Readonly<NotificationPreferences>,
  context: NotificationDeliveryContext,
): NotificationDeliveryDecision {
  if (!prefs.enabled) {
    return { deliver: false, reason: 'disabled' };
  }
  if (isNotificationSnoozed(prefs, context.nowMs ?? Date.now())) {
    return { deliver: false, reason: 'snoozed' };
  }
  if (!prefs.categories[context.category]) {
    return { deliver: false, reason: 'category-off' };
  }
  if (
    prefs.watchlistOnly &&
    !WATCHLIST_EXEMPT_CATEGORIES.has(context.category) &&
    context.isWatched !== true
  ) {
    return { deliver: false, reason: 'not-watched' };
  }
  return { deliver: true };
}
