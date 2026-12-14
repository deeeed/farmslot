import { safeLsGet, safeLsSet } from './storage.js';

export const PREFERRED_EDITOR_IDS = ['cursor', 'vscode'] as const;
export type PreferredEditorId = (typeof PREFERRED_EDITOR_IDS)[number];

export const PREFERRED_DISPATCH_TRANSPORTS = ['native', 'tmux'] as const;
export type PreferredDispatchTransport = (typeof PREFERRED_DISPATCH_TRANSPORTS)[number];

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
export const DISPATCH_TRANSPORT_PREF_KEY = 'farmslot:preferred-dispatch-transport';
export const DISPATCH_TRANSPORT_PREF_CHANGED = 'farmslot:preferred-dispatch-transport-changed';
export const DISPATCH_ADVANCED_OPEN_PREF_KEY = 'farmslot:dispatch-advanced-open';
export const ACCOUNT_PROFILES_PREF_KEY = 'farmslot:show-account-profiles';
export const ACCOUNT_PROFILES_PREF_CHANGED = 'farmslot-account-profiles-pref-changed';
export const REVIEW_NAV_WIDTH_KEY = 'farmslot:evidence-review-nav-width';
export const NATIVE_WORKSPACE_NAV_WIDTH_KEY = 'farmslot:native-workspace-nav-width';

const DEFAULT_REVIEW_NAV_WIDTH = 340;
const DEFAULT_NATIVE_WORKSPACE_NAV_WIDTH = 240;
const VALID_EDITOR_IDS = new Set<string>(PREFERRED_EDITOR_IDS);
const VALID_DISPATCH_TRANSPORTS = new Set<string>(PREFERRED_DISPATCH_TRANSPORTS);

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

export function dispatchTransportStorageKey(scopeKey?: string): string {
  return scopedStorageKey(DISPATCH_TRANSPORT_PREF_KEY, scopeKey);
}

export function resolveDispatchPreferenceScope(
  principalId?: string,
  workspaceKey?: string,
): string | undefined {
  return principalId?.trim() || workspaceKey?.trim() || undefined;
}

export function readPreferredDispatchTransportSource(scopeKey?: string): {
  transport: PreferredDispatchTransport | null;
  scope: 'scoped' | 'client' | 'none';
} {
  const scoped = scopeKey?.trim()
    ? safeLsGet(scopedStorageKey(DISPATCH_TRANSPORT_PREF_KEY, scopeKey))
    : null;
  if (scoped && VALID_DISPATCH_TRANSPORTS.has(scoped)) {
    return { transport: scoped as PreferredDispatchTransport, scope: 'scoped' };
  }
  const fallback = safeLsGet(DISPATCH_TRANSPORT_PREF_KEY);
  if (fallback && VALID_DISPATCH_TRANSPORTS.has(fallback)) {
    return { transport: fallback as PreferredDispatchTransport, scope: 'client' };
  }
  return { transport: null, scope: 'none' };
}

export function readPreferredDispatchTransport(
  scopeKey?: string,
): PreferredDispatchTransport | null {
  return readPreferredDispatchTransportSource(scopeKey).transport;
}

export function writePreferredDispatchTransport(
  transport: PreferredDispatchTransport,
  scopeKey?: string,
): boolean {
  if (!VALID_DISPATCH_TRANSPORTS.has(transport)) return false;
  const saved = safeLsSet(scopedStorageKey(DISPATCH_TRANSPORT_PREF_KEY, scopeKey), transport);
  if (saved && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent(DISPATCH_TRANSPORT_PREF_CHANGED, {
        detail: { transport, scopeKey: scopeKey?.trim() || undefined },
      }),
    );
  }
  return saved;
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
