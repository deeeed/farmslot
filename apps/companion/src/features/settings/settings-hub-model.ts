import { listFeatureFlagsForSurface } from '@farmslot/protocol';

import {
  settingAnchorCandidates,
  type SettingAnchorId,
  type SettingsRouteParam,
} from './settings-spotlight-model';

export const SETTINGS_CATEGORY_IDS = [
  'connection',
  'chat-voice',
  'notifications-features',
  'quotas-accounts',
  'workspace-system',
] as const;

export type SettingsCategoryId = (typeof SETTINGS_CATEGORY_IDS)[number];

export const SETTINGS_CATEGORY_TITLES: Readonly<Record<SettingsCategoryId, string>> = {
  connection: 'Connection & Sources',
  'chat-voice': 'Chat & Voice',
  'notifications-features': 'Notifications & Features',
  'quotas-accounts': 'Quotas & Accounts',
  'workspace-system': 'Workspace & System',
};

/** The category whose screen renders each anchor. Command Center-only keys open their fallback. */
const ANCHOR_CATEGORY: Readonly<Record<SettingAnchorId, SettingsCategoryId>> = {
  connection: 'connection',
  sources: 'connection',
  'chat.composer.shortcut': 'chat-voice',
  'chat.composer.delivery': 'chat-voice',
  'chat.chapters.enabled': 'chat-voice',
  'chat.chapters.model': 'chat-voice',
  'chat.quota.autoResume': 'chat-voice',
  'chat-composer': 'chat-voice',
  dispatch: 'chat-voice',
  'dispatch.sessionTransport': 'chat-voice',
  'ui.showAccountProfiles': 'chat-voice',
  'ui.density': 'chat-voice',
  interface: 'chat-voice',
  'daily-preferences': 'chat-voice',
  'voice-dictation': 'chat-voice',
  'terminal-prefix': 'chat-voice',
  microphone: 'chat-voice',
  'voice-models': 'chat-voice',
  'quick-asks': 'chat-voice',
  notifications: 'notifications-features',
  'notifications.enabled': 'notifications-features',
  'notifications.sound': 'notifications-features',
  'notifications.background': 'notifications-features',
  'notifications.watchlistOnly': 'notifications-features',
  features: 'notifications-features',
  'gateway-profiles': 'quotas-accounts',
  subscriptions: 'quotas-accounts',
  'external-files': 'workspace-system',
  system: 'workspace-system',
};

export function settingsCategoryForAnchor(anchor: SettingAnchorId): SettingsCategoryId {
  return ANCHOR_CATEGORY[anchor];
}

/** The category a `farmslot://settings?section=…&setting=…` link opens, or null if it names none. */
export function settingsCategoryForLink(
  section: SettingsRouteParam,
  setting: SettingsRouteParam,
): SettingsCategoryId | null {
  const [first] = settingAnchorCandidates(section, setting);
  return first ? settingsCategoryForAnchor(first) : null;
}

export interface SettingsSearchEntry {
  id: string;
  title: string;
  /** Extra words the search matches besides the title. */
  keywords: string;
  anchor: SettingAnchorId;
}

const STATIC_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  {
    id: 'connection',
    title: 'Gateway connection',
    keywords: 'status connected offline sign out update whats new version',
    anchor: 'connection',
  },
  {
    id: 'setup-guide',
    title: 'Intro & setup guide',
    keywords: 'onboarding welcome help tour preview start',
    anchor: 'connection',
  },
  { id: 'sources', title: 'Sources', keywords: 'sync pin unpin farm repos', anchor: 'sources' },
  {
    id: 'gateway-profiles',
    title: 'Gateway Profiles & Auth',
    keywords: 'profiles qr pairing pair credentials url sign in account switch',
    anchor: 'gateway-profiles',
  },
  {
    id: 'subscriptions',
    title: 'Subscriptions & Weekly Quota',
    keywords: 'quota usage limits plan runner accounts',
    anchor: 'subscriptions',
  },
  {
    id: 'session-transport',
    title: 'Default Session Interface',
    keywords: 'sessions dispatch farmslot chat cli terminal tmux transport',
    anchor: 'dispatch.sessionTransport',
  },
  {
    id: 'voice-dictation',
    title: 'Voice Dictation',
    keywords: 'speech stt engine gateway on-device',
    anchor: 'voice-dictation',
  },
  {
    id: 'terminal-prefix',
    title: 'Terminal Prefix',
    keywords: 'tmux prefix keyboard control bar',
    anchor: 'terminal-prefix',
  },
  {
    id: 'microphone',
    title: 'Microphone',
    keywords: 'mic permission voice audio',
    anchor: 'microphone',
  },
  {
    id: 'voice-models',
    title: 'Voice Models & Setup',
    keywords: 'tinyasr sherpa asr model download speech',
    anchor: 'voice-models',
  },
  {
    id: 'quick-asks',
    title: 'Quick Asks',
    keywords: 'prompts shortcuts custom asks',
    anchor: 'quick-asks',
  },
  {
    id: 'alert-delivery',
    title: 'Alert delivery',
    keywords: 'notifications enabled sound haptics push',
    anchor: 'notifications.enabled',
  },
  {
    id: 'watchlist-only',
    title: 'Watchlist only',
    keywords: 'notifications watched runs sessions filter',
    anchor: 'notifications.watchlistOnly',
  },
  {
    id: 'notifications',
    title: 'Notifications',
    keywords: 'snooze categories test notification alerts',
    anchor: 'notifications',
  },
  {
    id: 'features',
    title: 'Features',
    keywords: 'feature flags toggles reset',
    anchor: 'features',
  },
  {
    id: 'external-files',
    title: 'External file folders',
    keywords: 'files folders workspace paths',
    anchor: 'external-files',
  },
  {
    id: 'system',
    title: 'Updates, Diagnostics & About',
    keywords: 'ota update version environment diagnostics privacy about',
    anchor: 'system',
  },
];

/** Every searchable control: static rows plus each Companion feature flag. */
export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  ...STATIC_SEARCH_ENTRIES,
  ...listFeatureFlagsForSurface('companion').map((flag) => ({
    id: `feature-${flag.id}`,
    title: flag.label,
    keywords: 'feature flag toggle',
    anchor: 'features' as const,
  })),
];

export interface SettingsSearchResult extends SettingsSearchEntry {
  category: SettingsCategoryId;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/&/g, ' ').trim();
}

/** Controls matching every word of the query; title prefix matches first, then title matches. */
export function searchSettings(
  query: string,
  entries: readonly SettingsSearchEntry[] = SETTINGS_SEARCH_ENTRIES,
): readonly SettingsSearchResult[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored = entries.flatMap((entry) => {
    const category = settingsCategoryForAnchor(entry.anchor);
    const title = normalize(entry.title);
    const haystack = `${title} ${normalize(entry.keywords)} ${normalize(SETTINGS_CATEGORY_TITLES[category])}`;
    if (!words.every((word) => haystack.includes(word))) return [];
    const rank = title.startsWith(words[0] ?? '')
      ? 0
      : words.some((w) => title.includes(w))
        ? 1
        : 2;
    return [{ result: { ...entry, category }, rank }];
  });
  return scored.sort((a, b) => a.rank - b.rank).map(({ result }) => result);
}

export interface NotificationsFeaturesSummaryInput {
  enabled: boolean;
  snoozed: boolean;
  enabledFeatureCount: number;
}

export function formatNotificationsFeaturesSummary(
  input: NotificationsFeaturesSummaryInput,
): string {
  const alerts = !input.enabled ? 'Alerts off' : input.snoozed ? 'Snoozed' : 'Alerts on';
  const n = input.enabledFeatureCount;
  return `${alerts} · ${n} ${n === 1 ? 'feature' : 'features'}`;
}
