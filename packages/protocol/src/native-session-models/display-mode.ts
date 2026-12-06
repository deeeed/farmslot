import {
  nativeFoldWatched,
  type NativeTimelineRow,
  nativeToolDisclosureKey,
} from '../client-cache/index.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';

import {
  type NativeQuietTurnRow,
  projectQuietTimelineRows,
  type QuietProjectedRow,
  type QuietTurnEntryItem,
} from './quiet-turn.js';
import {
  buildNativeDisplayRows,
  lookupBooleanOverride,
  type NativeBooleanOverrides,
  type NativeDisplayRow,
  resolveThinkingOpen,
} from './streaming.js';

export type { NativeQuietTurnRow, QuietProjectedRow, QuietTurnEntryItem };
export { projectQuietTimelineRows };

export type NativeDisplayMode = 'quiet' | 'standard' | 'verbose';

export const NATIVE_DISPLAY_MODE_STORAGE_KEY = 'farmslot:native-display-mode';

const DISPLAY_MODE_CYCLE: readonly NativeDisplayMode[] = ['standard', 'quiet', 'verbose'];

const DISPLAY_MODE_LABELS: Record<NativeDisplayMode, string> = {
  quiet: 'Quiet',
  standard: 'Standard',
  verbose: 'Verbose',
};

const DISPLAY_MODE_DESCRIPTIONS: Record<NativeDisplayMode, string> = {
  quiet: 'Hide thinking and tool steps behind a single expandable turn pill',
  standard: 'Balanced view with collapsible thinking and grouped tool folds',
  verbose: 'Expand thinking blocks and tool steps by default',
};

export type NativeModeDisplayRow = NativeDisplayRow | NativeQuietTurnRow;

export function normalizeNativeDisplayMode(raw: unknown): NativeDisplayMode {
  return raw === 'quiet' || raw === 'standard' || raw === 'verbose' ? raw : 'standard';
}

export function nextNativeDisplayMode(mode: NativeDisplayMode): NativeDisplayMode {
  const index = DISPLAY_MODE_CYCLE.indexOf(mode);
  return DISPLAY_MODE_CYCLE[(index + 1) % DISPLAY_MODE_CYCLE.length] ?? 'standard';
}

export function nativeDisplayModeLabel(mode: NativeDisplayMode): string {
  return DISPLAY_MODE_LABELS[mode];
}

export function nativeDisplayModeDescription(mode: NativeDisplayMode): string {
  return DISPLAY_MODE_DESCRIPTIONS[mode];
}

/**
 * Resolve thinking drawer/card open state under the active display mode.
 * Explicit user toggles always win; in verbose mode thinking blocks default open.
 */
export function resolveThinkingOpenForMode(
  entryKey: number,
  streaming: boolean,
  overrides: NativeBooleanOverrides,
  mode: NativeDisplayMode,
): boolean {
  const manual = lookupBooleanOverride(overrides, entryKey);
  if (manual !== undefined) return manual;
  if (mode === 'verbose') return true;
  return resolveThinkingOpen(entryKey, streaming, overrides);
}

/**
 * Resolve work-fold open state under the active display mode.
 * Explicit user toggles always win; in verbose mode folds default open.
 */
export function resolveFoldOpenForMode(
  foldKey: number,
  fold: Extract<NativeTimelineRow, { kind: 'work' }> | undefined,
  watchedTools: ReadonlySet<number>,
  overrides: NativeBooleanOverrides,
  mode: NativeDisplayMode,
): boolean {
  const manual = lookupBooleanOverride(overrides, foldKey);
  if (manual !== undefined) return manual;
  if (mode === 'verbose') return true;
  return fold ? nativeFoldWatched(fold, watchedTools) : true;
}

/**
 * Resolve whether a tool entry's disclosure is open under the active display mode.
 */
export function resolveToolExpandedForMode(
  entryKey: number,
  mode: NativeDisplayMode,
  expandedMessages: ReadonlySet<string>,
  collapsedVerboseTools: ReadonlySet<string>,
): boolean {
  const disclosureKey = nativeToolDisclosureKey(entryKey);
  if (mode === 'verbose') {
    return !collapsedVerboseTools.has(disclosureKey);
  }
  return expandedMessages.has(disclosureKey);
}

/**
 * Project timeline rows according to the user's selected display mode.
 */
export function buildNativeDisplayRowsForMode(
  rows: readonly NativeTimelineRow[],
  options: {
    mode: NativeDisplayMode;
    expandedMessages?: ReadonlySet<string>;
    sessionState?: NativeSessionInfo['state'];
    inspectVerb?: 'Click' | 'Tap';
    maxPhaseTitleLength?: number;
  },
): NativeModeDisplayRow[] {
  const {
    mode,
    expandedMessages,
    sessionState,
    inspectVerb = 'Click',
    maxPhaseTitleLength = 36,
  } = options;
  if (mode === 'standard') {
    return buildNativeDisplayRows(rows, { expandedMessages });
  }
  if (mode === 'verbose') {
    return buildNativeDisplayRows(rows, {
      collapseAutoApprovals: false,
      expandedMessages: new Set(
        rows.flatMap((row) =>
          row.kind === 'entry' && row.entry.kind === 'tool'
            ? [nativeToolDisclosureKey(row.key)]
            : [],
        ),
      ),
    });
  }
  return projectQuietTimelineRows(rows, {
    sessionState,
    inspectVerb,
    maxPhaseTitleLength,
  });
}
