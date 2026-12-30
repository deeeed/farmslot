import { viewNullableTextField } from './view-state.js';

/** Settings sections a deep link can open. `interface` is Command Center's Interface & Toolbar tab. */
export const SETTINGS_SECTION_IDS = [
  'dispatch',
  'chat-composer',
  'external-files',
  'notifications',
  'features',
  'quick-asks',
  'interface',
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

/** Every deep-linkable setting and the section that owns it. */
export const SETTING_SECTIONS = {
  'chat.composer.shortcut': 'chat-composer',
  'chat.composer.delivery': 'chat-composer',
  'chat.chapters.enabled': 'chat-composer',
  'chat.chapters.model': 'chat-composer',
  'chat.quota.autoResume': 'chat-composer',
  'chat.voice.engine': 'chat-composer',
  'dispatch.sessionTransport': 'dispatch',
  'ui.showAccountProfiles': 'dispatch',
  'ui.density': 'interface',
  'notifications.enabled': 'notifications',
  'notifications.sound': 'notifications',
  'notifications.background': 'notifications',
  'notifications.watchlistOnly': 'notifications',
} as const satisfies Readonly<Record<string, SettingsSectionId>>;

export type SettingKey = keyof typeof SETTING_SECTIONS;

export function isSettingsSectionId(value: unknown): value is SettingsSectionId {
  return SETTINGS_SECTION_IDS.some((id) => id === value);
}

export function isSettingKey(value: unknown): value is SettingKey {
  return typeof value === 'string' && Object.hasOwn(SETTING_SECTIONS, value);
}

export const SETTING_KEYS: readonly SettingKey[] =
  Object.keys(SETTING_SECTIONS).filter(isSettingKey);

export interface SettingsTarget {
  section: SettingsSectionId;
  setting?: SettingKey;
}

/**
 * Strictly resolve an authored target. A setting names its own section, so an unknown value or a
 * section that does not own the setting resolves to `null`.
 */
export function resolveSettingsTarget(section: unknown, setting: unknown): SettingsTarget | null {
  if (setting === undefined) return isSettingsSectionId(section) ? { section } : null;
  if (!isSettingKey(setting)) return null;
  const owner = SETTING_SECTIONS[setting];
  return section === undefined || section === owner ? { section: owner, setting } : null;
}

export const SETTINGS_VIEW_FIELDS = {
  section: viewNullableTextField('section'),
  setting: viewNullableTextField('setting'),
};

/** Read a link leniently: a known setting wins, and an unknown one still opens its section. */
export function readSettingsTarget(params: URLSearchParams): SettingsTarget | null {
  return (
    resolveSettingsTarget(undefined, SETTINGS_VIEW_FIELDS.setting.read(params)) ??
    resolveSettingsTarget(SETTINGS_VIEW_FIELDS.section.read(params), undefined)
  );
}

const GENERAL_ROUTE = 'config/settings';
const INTERFACE_ROUTE = 'config/interface';

/** Command Center route that renders a section: `interface` is its own Settings tab. */
export function settingsSectionRoute(section: SettingsSectionId): string {
  return section === 'interface' ? INTERFACE_ROUTE : GENERAL_ROUTE;
}

/** The settings target of a Command Center route; other routes own their `section` parameter. */
export function settingsTargetForRoute(
  route: string,
  params: URLSearchParams,
): SettingsTarget | null {
  return route === 'config' || route === GENERAL_ROUTE || route === INTERFACE_ROUTE
    ? readSettingsTarget(params)
    : null;
}

/** Canonical Command Center hash. A setting implies its section, so `section` is then omitted. */
export function settingsTargetHash({ section, setting }: SettingsTarget): string {
  const params = new URLSearchParams();
  if (setting) SETTINGS_VIEW_FIELDS.setting.write(params, setting);
  else SETTINGS_VIEW_FIELDS.section.write(params, section);
  return `#${settingsSectionRoute(section)}?${params}`;
}
