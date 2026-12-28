import { isAdoptedPRList, type PRTakeoverChange } from './contracts/pr-mine.js';
import type { SettingKey } from './surfaces/settings-view-state.js';
import {
  EMPTY_LAUNCH_MEMORY,
  isLaunchMemory,
  type LaunchMemory,
  mergeLaunchMemory,
} from './launch-memory.js';
import { DEFAULT_LEAD_MODE, isLeadMode, type LeadMode } from './lead-mode.js';

/**
 * Personal UI preferences with a closed list of values, which a `client-setting` card may also
 * propose; the first value is the default. Gateway configuration, approval and safety policy, and
 * device layout never belong here.
 */
export const OPERATOR_PREF_VALUES = {
  'chat.composer.delivery': ['queue', 'steer'],
  'chat.composer.shortcut': ['default', 'Enter', 'Shift+Enter'],
  'ui.showAccountProfiles': [false, true],
} as const satisfies Partial<Record<SettingKey, readonly (string | boolean)[]>>;

export type OperatorPrefChoiceKey = keyof typeof OPERATOR_PREF_VALUES;

/**
 * Model-written chapters send session text to a model, so only the operator's own settings screen
 * changes them: no card may propose them. An empty model means the gateway's own cheap tier.
 */
export interface SessionChapterPreferences {
  'chat.chapters.enabled': boolean;
  /** `provider/model`, or empty. */
  'chat.chapters.model': string;
}

/** Lets the gateway send a message on its own, so no card may propose it. Off unless turned on. */
export interface QuotaResumePreferences {
  'chat.quota.autoResume': boolean;
}

/** Most keyboard shortcut overrides one identity keeps. */
export const MAX_KEYBOARD_SHORTCUT_OVERRIDES = 100;

/**
 * Command Center keyboard shortcuts the operator rebound: action id → chord such as `Mod+Shift+B`,
 * where `Mod` is Cmd on a Mac and Ctrl elsewhere. Only the operator's own settings screen sets it.
 */
export interface KeyboardShortcutPreferences {
  'ui.keyboardShortcuts': Readonly<Record<string, string>>;
}

/**
 * Launching a terminal or chat adds to it; it has no settings row and no card may propose it.
 * Saving it adds the launches it names to the saved ones, so two devices never lose each other's.
 */
export interface LaunchPreferences {
  'launch.memory': LaunchMemory;
}

/** The Lead Mode control in the top bar sets it; it has no settings row and no card may propose it. */
export interface LeadPreferences {
  'lead.mode': LeadMode;
}

/**
 * PRs the person took over on the PRs page, so every device counts them as theirs. The page's own
 * button sets it; it has no settings row and no card may propose it.
 */
export interface MinePreferences {
  'pr.mine.adopted': string[];
}

export type OperatorUiPreferences = {
  [K in OperatorPrefChoiceKey]: (typeof OPERATOR_PREF_VALUES)[K][number];
} & SessionChapterPreferences &
  QuotaResumePreferences &
  KeyboardShortcutPreferences &
  LaunchPreferences &
  LeadPreferences &
  MinePreferences;

/** Every preference the gateway keeps per identity. */
export type OperatorPrefKey = keyof OperatorUiPreferences;

/** One setting and a value it accepts. */
export type OperatorPrefChange = {
  [K in OperatorPrefChoiceKey]: { setting: K; value: OperatorUiPreferences[K] };
}[OperatorPrefChoiceKey];

export const DEFAULT_OPERATOR_UI_PREFERENCES: Readonly<OperatorUiPreferences> = {
  'chat.composer.delivery': 'queue',
  'chat.composer.shortcut': 'default',
  'ui.showAccountProfiles': false,
  'chat.chapters.enabled': false,
  'chat.chapters.model': '',
  'chat.quota.autoResume': false,
  'ui.keyboardShortcuts': {},
  'launch.memory': EMPTY_LAUNCH_MEMORY,
  'lead.mode': DEFAULT_LEAD_MODE,
  'pr.mine.adopted': [],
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
  /** May be left out when `takeovers` is given. */
  preferences?: Partial<OperatorUiPreferences>;
  /** Keep every preference already saved, so moving an old device choice never replaces one. */
  onlyIfUnset?: boolean;
  /**
   * Adds to and removes from the saved `pr.mine.adopted`, so two devices never lose each other's
   * PRs. Only for a gateway with the `prTakeovers` capability.
   */
  takeovers?: PRTakeoverChange;
}

export type OperatorPrefsSetResult = OperatorPrefsRecord;

/** `operator.prefs.updated`: sent only to connections of the identity it names. */
export type OperatorPrefsUpdatedPayload = OperatorPrefsRecord;

export function isOperatorPrefChoiceKey(value: unknown): value is OperatorPrefChoiceKey {
  return typeof value === 'string' && Object.hasOwn(OPERATOR_PREF_VALUES, value);
}

export function isOperatorPrefKey(value: unknown): value is OperatorPrefKey {
  return typeof value === 'string' && Object.hasOwn(DEFAULT_OPERATOR_UI_PREFERENCES, value);
}

export const OPERATOR_PREF_CHOICE_KEYS: readonly OperatorPrefChoiceKey[] =
  Object.keys(OPERATOR_PREF_VALUES).filter(isOperatorPrefChoiceKey);

export const OPERATOR_PREF_KEYS: readonly OperatorPrefKey[] = Object.keys(
  DEFAULT_OPERATOR_UI_PREFERENCES,
).filter(isOperatorPrefKey);

/** A `provider/model` reference; the gateway decides whether it can reach that model. */
export function isChapterModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 200 &&
    /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9@][\w.:@/-]*$/.test(value)
  );
}

const SHORTCUT_ACTION_ID = /^[a-z][A-Za-z0-9.-]{0,63}$/;
const SHORTCUT_KEY = String.raw`[A-Z0-9]|[[\],./;'\\=\x60-]|Left|Right|Up|Down|Escape|Enter|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|F[1-9]|F1[0-2]`;
/** Modifiers in this order, each once, and at least one of Cmd/Ctrl (`Mod`), Control or Alt. */
const SHORTCUT_CHORD = new RegExp(
  `^(?=(?:Mod|Ctrl|Alt)\\+)(?:Mod\\+)?(?:Ctrl\\+)?(?:Alt\\+)?(?:Shift\\+)?(?:${SHORTCUT_KEY})$`,
);

/**
 * A keyboard shortcut chord such as `Mod+Shift+B`: `Mod` is Cmd on a Mac and Ctrl elsewhere, and
 * `Ctrl` the Control key of a Mac. Without Cmd, Control or Alt a key would type text.
 */
export function isKeyboardShortcutChord(value: unknown): value is string {
  return typeof value === 'string' && SHORTCUT_CHORD.test(value);
}

/** Action ids and chords of a keyboard shortcut override; the client decides what they mean. */
export function isKeyboardShortcutOverrides(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_KEYBOARD_SHORTCUT_OVERRIDES &&
    entries.every(([id, chord]) => SHORTCUT_ACTION_ID.test(id) && isKeyboardShortcutChord(chord))
  );
}

function isOperatorPrefValue<K extends OperatorPrefKey>(
  key: K,
  value: unknown,
): value is OperatorUiPreferences[K] {
  if (key === 'chat.chapters.enabled' || key === 'chat.quota.autoResume')
    return typeof value === 'boolean';
  if (key === 'chat.chapters.model') return value === '' || isChapterModel(value);
  if (key === 'ui.keyboardShortcuts') return isKeyboardShortcutOverrides(value);
  if (key === 'launch.memory') return isLaunchMemory(value);
  if (key === 'lead.mode') return isLeadMode(value);
  if (key === 'pr.mine.adopted') return isAdoptedPRList(value);
  if (!isOperatorPrefChoiceKey(key)) return false;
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
    Object.entries(value).every(
      ([key, entry]) => isOperatorPrefKey(key) && isOperatorPrefValue(key, entry),
    )
  );
}

export function isOperatorPrefChange(change: {
  setting: unknown;
  value: unknown;
}): change is OperatorPrefChange {
  return (
    isOperatorPrefChoiceKey(change.setting) && isOperatorPrefValue(change.setting, change.value)
  );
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
    'chat.chapters.enabled': savedOrDefault(source, 'chat.chapters.enabled'),
    'chat.chapters.model': savedOrDefault(source, 'chat.chapters.model'),
    'chat.quota.autoResume': savedOrDefault(source, 'chat.quota.autoResume'),
    'ui.keyboardShortcuts': savedOrDefault(source, 'ui.keyboardShortcuts'),
    'launch.memory': savedOrDefault(source, 'launch.memory'),
    'lead.mode': savedOrDefault(source, 'lead.mode'),
    'pr.mine.adopted': savedOrDefault(source, 'pr.mine.adopted'),
  };
}

/** The saved preferences after `changes`. Every value replaces the saved one but `launch.memory`. */
export function applyOperatorPrefs(
  saved: Partial<OperatorUiPreferences>,
  changes: Partial<OperatorUiPreferences>,
): Partial<OperatorUiPreferences> {
  const next = { ...saved, ...changes };
  const kept = saved['launch.memory'];
  const added = changes['launch.memory'];
  if (kept && added) next['launch.memory'] = mergeLaunchMemory(kept, added);
  return next;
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
  'chat.chapters.enabled': 'Model-written chapter titles',
  'chat.chapters.model': 'Chapter model',
  'chat.quota.autoResume': 'Resume rate-limited chats',
  'ui.keyboardShortcuts': 'Keyboard shortcuts',
  'launch.memory': 'Last machine and recent folders',
  'lead.mode': 'Lead Mode',
  'pr.mine.adopted': 'PRs taken over',
};

export function operatorPrefLabel(key: OperatorPrefKey): string {
  return OPERATOR_PREF_LABELS[key];
}

export function operatorPrefValueLabel(value: string | boolean): string {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  return value.charAt(0).toUpperCase() + value.slice(1);
}
