import { html, nothing, type TemplateResult } from 'lit';

import {
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  type NativeDisplayMode,
  type NativeQuietTurnRow,
  normalizeNativeDisplayMode,
  type QuietTurnEntryItem,
} from '@farmslot/protocol/native-session-models/display-mode';

export {
  buildNativeDisplayRowsForMode,
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  type NativeDisplayMode,
  nativeDisplayModeDescription,
  nativeDisplayModeLabel,
  type NativeModeDisplayRow,
  type NativeQuietTurnRow,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  type QuietTurnEntryItem,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  resolveToolExpandedForMode,
} from '@farmslot/protocol/native-session-models/display-mode';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function readNativeDisplayMode(storage?: StorageLike | null): NativeDisplayMode {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!target) return 'standard';
  try {
    return normalizeNativeDisplayMode(target.getItem(NATIVE_DISPLAY_MODE_STORAGE_KEY));
  } catch {
    return 'standard';
  }
}

export function writeNativeDisplayMode(
  mode: NativeDisplayMode,
  storage?: StorageLike | null,
): boolean {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!target) return false;
  try {
    target.setItem(NATIVE_DISPLAY_MODE_STORAGE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

export function renderQuietTurnPill(options: {
  item: NativeQuietTurnRow;
  expanded: boolean;
  onToggle: (turnKey: string) => void;
  renderHiddenEntry: (entry: QuietTurnEntryItem) => TemplateResult;
}): TemplateResult {
  const { item, expanded, onToggle, renderHiddenEntry } = options;
  return html`<article
    class="quiet-turn-row ${item.streaming ? 'streaming' : 'settled'}"
    data-sequence=${item.key}
    data-testid="native-quiet-turn-row"
  >
    <button
      type="button"
      class="quiet-turn-pill ${item.streaming ? 'streaming' : 'settled'}"
      data-testid="native-quiet-turn-pill"
      data-streaming=${item.streaming ? 'true' : 'false'}
      aria-expanded=${expanded ? 'true' : 'false'}
      @click=${() => onToggle(item.turnKey)}
    >
      ${item.streaming
        ? html`<span class="thinking-pulse" aria-hidden="true"></span>`
        : html`<span class="quiet-turn-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>`}
      <span class="quiet-turn-label">${item.label}</span>
    </button>
    ${expanded
      ? html`<div class="quiet-turn-details" data-testid="native-quiet-turn-details">
          ${item.entries.map((entry) => renderHiddenEntry(entry))}
        </div>`
      : nothing}
  </article>`;
}
