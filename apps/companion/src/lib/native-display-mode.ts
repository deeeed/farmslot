import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeTimelineRow } from '@farmslot/protocol/client-cache';
import {
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  type NativeDisplayMode,
  normalizeNativeDisplayMode,
  projectQuietTimelineRows,
} from '@farmslot/protocol/native-session-models/display-mode';

export {
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  type NativeDisplayMode,
  nativeDisplayModeDescription,
  nativeDisplayModeLabel,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
} from '@farmslot/protocol/native-session-models/display-mode';

export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export async function loadNativeDisplayMode(storage: AsyncStorageLike): Promise<NativeDisplayMode> {
  try {
    return normalizeNativeDisplayMode(await storage.getItem(NATIVE_DISPLAY_MODE_STORAGE_KEY));
  } catch {
    return 'standard';
  }
}

export async function saveNativeDisplayMode(
  storage: AsyncStorageLike,
  mode: NativeDisplayMode,
): Promise<void> {
  try {
    await storage.setItem(NATIVE_DISPLAY_MODE_STORAGE_KEY, mode);
  } catch {
    // Best-effort persistence: never block UX if storage is unavailable.
  }
}

export interface NativeQuietTurnItem {
  kind: 'quiet-turn';
  key: number;
  turnKey: string;
  streaming: boolean;
  label: string;
  stepCount: number;
  toolCount: number;
  thinkingCount: number;
  autoApprovalCount: number;
  entries: Array<Extract<NativeTimelineRow, { kind: 'entry' }>>;
}

/**
 * Collapse each assistant turn's hidden thinking + tool + checklist plan + changes + settled
 * approval + work rows into a single crisp `quiet-turn` pill. When `expandedQuietTurns` contains
 * a turn's `turnKey`, its hidden entries are expanded inline immediately beneath that pill.
 */
export function buildQuietTimelineRows(
  rows: readonly NativeTimelineRow[],
  expandedQuietTurns: ReadonlySet<string>,
  sessionState?: NativeSessionInfo['state'],
): Array<NativeTimelineRow | NativeQuietTurnItem> {
  const projected = projectQuietTimelineRows(rows, {
    sessionState,
    inspectVerb: 'Tap',
    maxPhaseTitleLength: 34,
  });
  const result: Array<NativeTimelineRow | NativeQuietTurnItem> = [];
  for (const item of projected) {
    if (item.kind === 'entry') {
      result.push(item.row);
      continue;
    }
    const entries = item.entries.map((entryItem) => entryItem.row);
    const pill: NativeQuietTurnItem = {
      kind: 'quiet-turn',
      key: item.key,
      turnKey: item.turnKey,
      streaming: item.streaming,
      label: item.label,
      stepCount: item.stepCount,
      toolCount: item.toolCount,
      thinkingCount: item.thinkingCount,
      autoApprovalCount: item.autoApprovalCount,
      entries,
    };
    result.push(pill);
    if (expandedQuietTurns.has(pill.turnKey)) {
      for (const hiddenEntry of entries) {
        result.push(hiddenEntry);
      }
    }
  }
  return result;
}
