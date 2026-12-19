import {
  readSettingsTarget,
  type SettingKey,
  type SettingsSectionId,
  viewStateSearchParams,
} from '@farmslot/protocol';

export const SETTINGS_SPOTLIGHT_MS = 2_500;
/** How long a link waits for a section whose gateway data is still loading. */
export const SETTINGS_SPOTLIGHT_WAIT_MS = 1_500;
/** Keeps a top-aligned section clear of the compact header. */
const TOP_INSET = 120;

/** Companion-only rows and cards that a link or the settings search can land on. */
export type CompanionSettingAnchorId =
  | 'daily-preferences'
  | 'connection'
  | 'sources'
  | 'gateway-profiles'
  | 'subscriptions'
  | 'microphone'
  | 'voice-dictation'
  | 'terminal-prefix'
  | 'voice-models'
  | 'system';

export type SettingAnchorId = SettingKey | SettingsSectionId | CompanionSettingAnchorId;

/** Command Center-only sections open Daily Preferences, where Companion keeps its own choices. */
const SECTION_ANCHORS: Readonly<Record<SettingsSectionId, SettingAnchorId>> = {
  dispatch: 'dispatch',
  'chat-composer': 'daily-preferences',
  'external-files': 'external-files',
  notifications: 'notifications',
  features: 'features',
  'quick-asks': 'quick-asks',
  interface: 'daily-preferences',
};

/** Settings with a Companion row. Others are Command Center-only and open their section. */
const ROW_ANCHORS: Partial<Readonly<Record<SettingKey, SettingAnchorId>>> = {
  'dispatch.sessionTransport': 'dispatch.sessionTransport',
  'notifications.enabled': 'notifications.enabled',
  // Enabled and Sound are chips of one Alert delivery row.
  'notifications.sound': 'notifications.enabled',
  'notifications.watchlistOnly': 'notifications.watchlistOnly',
};

export type SettingsRouteParam = string | string[] | undefined;

/** Anchors to try for a link, most precise first; empty when the link names no known target. */
export function settingAnchorCandidates(
  section: SettingsRouteParam,
  setting: SettingsRouteParam,
): readonly SettingAnchorId[] {
  const target = readSettingsTarget(viewStateSearchParams({ section, setting }));
  if (!target) return [];
  const row = target.setting && ROW_ANCHORS[target.setting];
  return [
    ...new Set<SettingAnchorId>([
      ...(row ? [row] : []),
      SECTION_ANCHORS[target.section],
      'daily-preferences',
    ]),
  ];
}

/** The first candidate, or once the wait is over the most precise one on screen. */
export function pickSettingAnchor(
  candidates: readonly SettingAnchorId[],
  isMounted: (id: SettingAnchorId) => boolean,
  waited: boolean,
): SettingAnchorId | undefined {
  return (waited ? candidates : candidates.slice(0, 1)).find(isMounted);
}

export interface SpotlightScrollInput {
  scrollY: number;
  viewportTop: number;
  viewportHeight: number;
  anchorTop: number;
  anchorHeight: number;
}

/** Centre a row in the viewport; align an anchor too tall to centre below the header. */
export function spotlightScrollOffset(input: SpotlightScrollInput): number {
  const contentTop = input.scrollY + input.anchorTop - input.viewportTop;
  const centred = (input.viewportHeight - input.anchorHeight) / 2;
  return Math.max(0, Math.round(contentTop - Math.max(TOP_INSET, centred)));
}
