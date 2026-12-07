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
export const REVIEW_NAV_WIDTH_KEY = 'farmslot:evidence-review-nav-width';
export const NATIVE_WORKSPACE_NAV_WIDTH_KEY = 'farmslot:native-workspace-nav-width';

const DEFAULT_REVIEW_NAV_WIDTH = 340;
const DEFAULT_NATIVE_WORKSPACE_NAV_WIDTH = 240;
const VALID_EDITOR_IDS = new Set<string>(PREFERRED_EDITOR_IDS);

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
