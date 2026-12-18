import {
  DEFAULT_SESSION_TRANSPORT,
  Methods,
  type SessionTransport,
  type SessionTransportSettings,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { safeLsGet, safeLsSet } from './storage.js';

export const PREFERRED_EDITOR_IDS = ['cursor', 'vscode'] as const;
export type PreferredEditorId = (typeof PREFERRED_EDITOR_IDS)[number];

export interface PreferredEditorOption {
  id: PreferredEditorId;
  label: string;
  scheme: string;
}

export const PREFERRED_EDITORS: readonly PreferredEditorOption[] = [
  { id: 'cursor', label: 'Cursor', scheme: 'cursor' },
  { id: 'vscode', label: 'VS Code', scheme: 'vscode' },
];

export const EDITOR_PREF_KEY = 'farmslot:preferred-editor';
export const DISPATCH_ADVANCED_OPEN_PREF_KEY = 'farmslot:dispatch-advanced-open';
export const ACCOUNT_PROFILES_PREF_KEY = 'farmslot:show-account-profiles';
export const ACCOUNT_PROFILES_PREF_CHANGED = 'farmslot-account-profiles-pref-changed';
export const SESSIONS_WORKBENCH_PREF_KEY = 'farmslot:sessions-workbench';
export const SESSIONS_WORKBENCH_PREF_CHANGED = 'farmslot-sessions-workbench-changed';
export const REVIEW_NAV_WIDTH_KEY = 'farmslot:evidence-review-nav-width';
export const NATIVE_WORKSPACE_NAV_WIDTH_KEY = 'farmslot:native-workspace-nav-width';

const DEFAULT_REVIEW_NAV_WIDTH = 340;
const DEFAULT_NATIVE_WORKSPACE_NAV_WIDTH = 240;
const VALID_EDITOR_IDS = new Set<string>(PREFERRED_EDITOR_IDS);

function scopedStorageKey(baseKey: string, scopeKey?: string): string {
  const normalized = scopeKey?.trim();
  return normalized ? `${baseKey}:${normalized}` : baseKey;
}

export const COMPOSER_PREF_KEY = 'farmslot:chat-composer';
export const COMPOSER_PREF_CHANGED = 'farmslot:chat-composer-changed';
export type ComposerShortcut = 'default' | 'Enter' | 'Shift+Enter';
export type ComposerDelivery = 'steer' | 'queue';

export function readComposerPreferences(scopeKey?: string) {
  const shortcut = safeLsGet(scopedStorageKey(`${COMPOSER_PREF_KEY}:shortcut`, scopeKey));
  const delivery = safeLsGet(scopedStorageKey(`${COMPOSER_PREF_KEY}:delivery`, scopeKey));
  return {
    shortcut: shortcut === 'Enter' || shortcut === 'Shift+Enter' ? shortcut : 'default',
    delivery: delivery === 'queue' ? 'queue' : 'steer',
  } as const;
}

export function writeComposerPreference(
  preference: { shortcut: ComposerShortcut } | { delivery: ComposerDelivery },
  scopeKey?: string,
): boolean {
  const key = 'shortcut' in preference ? 'shortcut' : 'delivery';
  const value = 'shortcut' in preference ? preference.shortcut : preference.delivery;
  const saved = safeLsSet(scopedStorageKey(`${COMPOSER_PREF_KEY}:${key}`, scopeKey), value);
  if (saved) window.dispatchEvent(new CustomEvent(COMPOSER_PREF_CHANGED));
  return saved;
}

export function resolveDispatchPreferenceScope(
  principalId?: string,
  workspaceKey?: string,
): string | undefined {
  return principalId?.trim() || workspaceKey?.trim() || undefined;
}

export function readDispatchAdvancedOpen(scopeKey?: string): boolean | null {
  const scoped = scopeKey?.trim()
    ? safeLsGet(scopedStorageKey(DISPATCH_ADVANCED_OPEN_PREF_KEY, scopeKey))
    : null;
  const raw = scoped ?? safeLsGet(DISPATCH_ADVANCED_OPEN_PREF_KEY);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

export function writeDispatchAdvancedOpen(open: boolean, scopeKey?: string): boolean {
  return safeLsSet(
    scopedStorageKey(DISPATCH_ADVANCED_OPEN_PREF_KEY, scopeKey),
    open ? 'true' : 'false',
  );
}

export function accountProfilesStorageKey(scopeKey?: string): string {
  return scopedStorageKey(ACCOUNT_PROFILES_PREF_KEY, scopeKey);
}

export function readShowAccountProfiles(scopeKey?: string): boolean {
  const scoped = scopeKey?.trim()
    ? safeLsGet(scopedStorageKey(ACCOUNT_PROFILES_PREF_KEY, scopeKey))
    : null;
  if (scoped === 'true') return true;
  if (scoped === 'false') return false;
  return safeLsGet(ACCOUNT_PROFILES_PREF_KEY) === 'true';
}

export function writeShowAccountProfiles(enabled: boolean, scopeKey?: string): boolean {
  const saved = safeLsSet(
    scopedStorageKey(ACCOUNT_PROFILES_PREF_KEY, scopeKey),
    enabled ? 'true' : 'false',
  );
  if (saved && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(ACCOUNT_PROFILES_PREF_CHANGED, {
        detail: { enabled, scopeKey: scopeKey?.trim() || undefined },
      }),
    );
  }
  return saved;
}

export function readSessionsWorkbenchEnabled(): boolean {
  return safeLsGet(SESSIONS_WORKBENCH_PREF_KEY) === 'true';
}

export function writeSessionsWorkbenchEnabled(enabled: boolean): boolean {
  const saved = safeLsSet(SESSIONS_WORKBENCH_PREF_KEY, enabled ? 'true' : 'false');
  if (saved && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(SESSIONS_WORKBENCH_PREF_CHANGED, {
        detail: { enabled },
      }),
    );
  }
  return saved;
}

export function readPreferredEditor(): PreferredEditorId | null {
  const saved = safeLsGet(EDITOR_PREF_KEY);
  return saved && VALID_EDITOR_IDS.has(saved) ? (saved as PreferredEditorId) : null;
}

export function writePreferredEditor(id: PreferredEditorId): boolean {
  return safeLsSet(EDITOR_PREF_KEY, id);
}

/** The criteria pane's width: 240-720px; CSS also keeps it under 60% of the review. */
export function clampReviewNavWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return DEFAULT_REVIEW_NAV_WIDTH;
  return Math.max(240, Math.min(720, Math.round(width)));
}

export function readReviewNavWidth(): number {
  return clampReviewNavWidth(Number(safeLsGet(REVIEW_NAV_WIDTH_KEY)));
}

export function writeReviewNavWidth(width: number): boolean {
  return safeLsSet(REVIEW_NAV_WIDTH_KEY, String(width));
}

/** Native workspace tree pane width: 150-460px. */
export function clampNativeWorkspaceNavWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return DEFAULT_NATIVE_WORKSPACE_NAV_WIDTH;
  return Math.max(150, Math.min(460, Math.round(width)));
}

export function readNativeWorkspaceNavWidth(): number {
  return clampNativeWorkspaceNavWidth(Number(safeLsGet(NATIVE_WORKSPACE_NAV_WIDTH_KEY)));
}

export function writeNativeWorkspaceNavWidth(width: number): boolean {
  return safeLsSet(NATIVE_WORKSPACE_NAV_WIDTH_KEY, String(clampNativeWorkspaceNavWidth(width)));
}

// Gateway-saved default for new interactive sessions (Farmslot Chat or tmux), shared by every
// client and by the gateway's own launchers (roadmap and backlog refinement).
export const SESSION_TRANSPORT_QUERY = resourceQuery<SessionTransportSettings>(
  Methods.CONFIG_SESSION_TRANSPORT_GET,
);

/** The operator's saved choice; null while unset or unread, so callers apply their own default. */
export function savedSessionTransport(
  settings: SessionTransportSettings | undefined,
): SessionTransport | null {
  return settings?.configured ? settings.defaultTransport : null;
}

export function effectiveSessionTransport(
  settings: SessionTransportSettings | undefined,
): SessionTransport {
  return settings?.defaultTransport ?? DEFAULT_SESSION_TRANSPORT;
}

// Interface & Toolbar density: a preset plus per-control overrides, scoped per principal.
export const UI_DENSITY_PREF_KEY = 'farmslot:ui-density';
export const UI_DENSITY_PREF_CHANGED = 'farmslot:ui-density-changed';
export const UI_DENSITY_PRESETS = ['minimal', 'standard', 'direct'] as const;
export type UiDensityPreset = (typeof UI_DENSITY_PRESETS)[number];
export const UI_TOOLBAR_CONTROLS = [
  'skills',
  'livePlan',
  'linkedWork',
  'workspace',
  'contextMeter',
  'quickSidekick',
  'sidebarShortcuts',
] as const;
export type UiToolbarControl = (typeof UI_TOOLBAR_CONTROLS)[number];
export type UiToolbarControls = Record<UiToolbarControl, boolean>;

export interface UiDensityPreferences {
  preset: UiDensityPreset;
  /** Effective visibility after applying per-control overrides to the preset. */
  controls: UiToolbarControls;
  overrides: Partial<UiToolbarControls>;
}

function presetControls(enabled: boolean, except: Partial<UiToolbarControls> = {}) {
  const controls = Object.fromEntries(
    UI_TOOLBAR_CONTROLS.map((control) => [control, enabled]),
  ) as UiToolbarControls;
  return { ...controls, ...except };
}

/** Minimal tucks optional controls into ✦ Quick Actions and ⌘K; Direct Access pins everything. */
export const UI_DENSITY_PRESET_CONTROLS: Readonly<Record<UiDensityPreset, UiToolbarControls>> = {
  minimal: presetControls(false),
  standard: presetControls(true, { sidebarShortcuts: false }),
  direct: presetControls(true),
};

function isUiDensityPreset(value: unknown): value is UiDensityPreset {
  return (UI_DENSITY_PRESETS as readonly unknown[]).includes(value);
}

function parseOverrides(value: unknown): Partial<UiToolbarControls> {
  if (!value || typeof value !== 'object') return {};
  const overrides: Partial<UiToolbarControls> = {};
  for (const control of UI_TOOLBAR_CONTROLS) {
    const raw = (value as Record<string, unknown>)[control];
    if (typeof raw === 'boolean') overrides[control] = raw;
  }
  return overrides;
}

export function resolveUiDensityPreferences(raw: string | null): UiDensityPreferences {
  let parsed: unknown = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // A corrupt saved value falls back to the Standard preset instead of breaking the shell.
      parsed = null;
    }
  }
  const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  const preset = isUiDensityPreset(record.preset) ? record.preset : 'standard';
  const overrides = parseOverrides(record.overrides);
  return { preset, overrides, controls: { ...UI_DENSITY_PRESET_CONTROLS[preset], ...overrides } };
}

export function readUiDensityPreferences(scopeKey?: string): UiDensityPreferences {
  return resolveUiDensityPreferences(safeLsGet(scopedStorageKey(UI_DENSITY_PREF_KEY, scopeKey)));
}

function writeUiDensity(
  preset: UiDensityPreset,
  overrides: Partial<UiToolbarControls>,
  scopeKey?: string,
): boolean {
  const saved = safeLsSet(
    scopedStorageKey(UI_DENSITY_PREF_KEY, scopeKey),
    JSON.stringify({ preset, overrides }),
  );
  if (saved && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(UI_DENSITY_PREF_CHANGED));
  }
  return saved;
}

/** Choosing a preset resets per-control overrides. */
export function writeUiDensityPreset(preset: UiDensityPreset, scopeKey?: string): boolean {
  return writeUiDensity(preset, {}, scopeKey);
}

export function writeUiToolbarControl(
  control: UiToolbarControl,
  enabled: boolean,
  scopeKey?: string,
): boolean {
  const current = readUiDensityPreferences(scopeKey);
  const overrides = { ...current.overrides };
  if (UI_DENSITY_PRESET_CONTROLS[current.preset][control] === enabled) delete overrides[control];
  else overrides[control] = enabled;
  return writeUiDensity(current.preset, overrides, scopeKey);
}

// Native session Chat / Workspace split: the Chat pane's share of the row (Workspace gets the rest).
export const CHAT_WORKSPACE_SPLIT_KEY = 'farmslot:chat-workspace-split';
export const DEFAULT_CHAT_WORKSPACE_SPLIT = 0.5;
export const MIN_CHAT_WORKSPACE_SPLIT = 0.25;
export const MAX_CHAT_WORKSPACE_SPLIT = 0.75;

export function clampChatWorkspaceSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return DEFAULT_CHAT_WORKSPACE_SPLIT;
  const clamped = Math.max(MIN_CHAT_WORKSPACE_SPLIT, Math.min(MAX_CHAT_WORKSPACE_SPLIT, ratio));
  return Math.round(clamped * 1000) / 1000;
}

export function readChatWorkspaceSplitRatio(scopeKey?: string): number {
  const raw = safeLsGet(scopedStorageKey(CHAT_WORKSPACE_SPLIT_KEY, scopeKey));
  return clampChatWorkspaceSplitRatio(raw === null ? Number.NaN : Number(raw));
}

export function writeChatWorkspaceSplitRatio(ratio: number, scopeKey?: string): boolean {
  return safeLsSet(
    scopedStorageKey(CHAT_WORKSPACE_SPLIT_KEY, scopeKey),
    String(clampChatWorkspaceSplitRatio(ratio)),
  );
}
