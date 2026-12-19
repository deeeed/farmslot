import type { SettingKey } from './surfaces/settings-view-state.js';

/**
 * The closed list of personal UI preferences the gateway keeps per identity, with every value each
 * accepts; the first value is the default. Gateway configuration, approval and safety policy, and
 * device layout never belong here.
 */
export const OPERATOR_PREF_VALUES = {
  'chat.composer.delivery': ['queue', 'steer'],
  'chat.composer.shortcut': ['default', 'Enter', 'Shift+Enter'],
  'ui.showAccountProfiles': [false, true],
} as const satisfies Partial<Record<SettingKey, readonly (string | boolean)[]>>;

export type OperatorPrefKey = keyof typeof OPERATOR_PREF_VALUES;

export type OperatorUiPreferences = {
  [K in OperatorPrefKey]: (typeof OPERATOR_PREF_VALUES)[K][number];
};

/** One setting and a value it accepts. */
export type OperatorPrefChange = {
  [K in OperatorPrefKey]: { setting: K; value: OperatorUiPreferences[K] };
}[OperatorPrefKey];

export const DEFAULT_OPERATOR_UI_PREFERENCES: Readonly<OperatorUiPreferences> = {
  'chat.composer.delivery': 'queue',
  'chat.composer.shortcut': 'default',
  'ui.showAccountProfiles': false,
};

/** The caller's own preferences, named by the exact identity generation they belong to. */
export interface OperatorPrefsRecord {
  principalId: string;
  principalGeneration: number;
  /** Every preference, with defaults for the ones never saved. */
  preferences: OperatorUiPreferences;
  /** Preferences this identity has saved. */
  configured: OperatorPrefKey[];
}

export type OperatorPrefsGetResult = OperatorPrefsRecord;

export interface OperatorPrefsSetParams {
  preferences: Partial<OperatorUiPreferences>;
  /** Keep every preference already saved, so moving an old device choice never replaces one. */
  onlyIfUnset?: boolean;
}

export type OperatorPrefsSetResult = OperatorPrefsRecord;

/** `operator.prefs.updated`: sent only to connections of the identity it names. */
export type OperatorPrefsUpdatedPayload = OperatorPrefsRecord;

export function isOperatorPrefKey(value: unknown): value is OperatorPrefKey {
  return typeof value === 'string' && Object.hasOwn(OPERATOR_PREF_VALUES, value);
}

export const OPERATOR_PREF_KEYS: readonly OperatorPrefKey[] =
  Object.keys(OPERATOR_PREF_VALUES).filter(isOperatorPrefKey);

function isOperatorPrefValue<K extends OperatorPrefKey>(
  key: K,
  value: unknown,
): value is OperatorUiPreferences[K] {
  const accepted: readonly unknown[] = OPERATOR_PREF_VALUES[key];
  return accepted.includes(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict: every key is a known preference holding a value it accepts. */
export function isOperatorPrefs(value: unknown): value is Partial<OperatorUiPreferences> {
  return (
    isPlainRecord(value) &&
    Object.entries(value).every(([key, entry]) =>
      isOperatorPrefChange({ setting: key, value: entry }),
    )
  );
}

export function isOperatorPrefChange(change: {
  setting: unknown;
  value: unknown;
}): change is OperatorPrefChange {
  return isOperatorPrefKey(change.setting) && isOperatorPrefValue(change.setting, change.value);
}

/** The single-setting update that applies `change`. */
export function operatorPrefUpdate(change: OperatorPrefChange): Partial<OperatorUiPreferences> {
  const update = { [change.setting]: change.value };
  if (!isOperatorPrefs(update)) throw new Error(`Invalid value for ${change.setting}`);
  return update;
}

function savedOrDefault<K extends OperatorPrefKey>(
  saved: Record<string, unknown>,
  key: K,
): OperatorUiPreferences[K] {
  const value = Object.hasOwn(saved, key) ? saved[key] : undefined;
  return isOperatorPrefValue(key, value) ? value : DEFAULT_OPERATOR_UI_PREFERENCES[key];
}

/** Lenient read of saved data: a missing or unknown value falls back to its default. */
export function resolveOperatorPrefs(saved: unknown): OperatorUiPreferences {
  const source = isPlainRecord(saved) ? saved : {};
  return {
    'chat.composer.delivery': savedOrDefault(source, 'chat.composer.delivery'),
    'chat.composer.shortcut': savedOrDefault(source, 'chat.composer.shortcut'),
    'ui.showAccountProfiles': savedOrDefault(source, 'ui.showAccountProfiles'),
  };
}

/** A gateway reply or event. Preferences a newer gateway adds are ignored. */
export function parseOperatorPrefsRecord(value: unknown): OperatorPrefsRecord | null {
  if (
    !isPlainRecord(value) ||
    typeof value.principalId !== 'string' ||
    typeof value.principalGeneration !== 'number' ||
    !isPlainRecord(value.preferences) ||
    !Array.isArray(value.configured)
  )
    return null;
  return {
    principalId: value.principalId,
    principalGeneration: value.principalGeneration,
    preferences: resolveOperatorPrefs(value.preferences),
    configured: value.configured.filter(isOperatorPrefKey),
  };
}

const OPERATOR_PREF_LABELS: Readonly<Record<OperatorPrefKey, string>> = {
  'chat.composer.delivery': 'While a turn is running',
  'chat.composer.shortcut': 'Send shortcut',
  'ui.showAccountProfiles': 'Show multi-account runner profiles',
};

export function operatorPrefLabel(key: OperatorPrefKey): string {
  return OPERATOR_PREF_LABELS[key];
}

export function operatorPrefValueLabel(value: string | boolean): string {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  return value.charAt(0).toUpperCase() + value.slice(1);
}
