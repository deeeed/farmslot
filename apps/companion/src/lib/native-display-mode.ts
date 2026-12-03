import type { NativeSessionEvent, NativeSessionInfo, NativeSessionTool } from '@farmslot/protocol';
import {
  nativeFoldWatched,
  nativeThinkingBlock,
  type NativeTimelineEntry,
  type NativeTimelineRow,
} from '@farmslot/protocol/client-cache';

import {
  formatThinkingDuration,
  isThinkingRowStreaming,
  isToolEntryInProgress,
  isToolRowLive,
  resolveThinkingOpen,
} from './native-streaming-ui';

export type NativeDisplayMode = 'quiet' | 'standard' | 'verbose';

export const NATIVE_DISPLAY_MODE_STORAGE_KEY = 'farmslot:native-display-mode';

const DISPLAY_MODE_CYCLE: readonly NativeDisplayMode[] = ['standard', 'quiet', 'verbose'];

const DISPLAY_MODE_LABELS: Record<NativeDisplayMode, string> = {
  quiet: 'Quiet',
  standard: 'Standard',
  verbose: 'Verbose',
};

export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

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

/**
 * Resolve thinking card expansion under the active display mode.
 * Explicit manual toggles always win; in verbose mode thinking cards default open.
 */
export function resolveThinkingOpenForMode(
  entryKey: number,
  streaming: boolean,
  overrides: Readonly<Record<string, boolean>>,
  mode: NativeDisplayMode,
): boolean {
  const manual = overrides[String(entryKey)];
  if (manual !== undefined) return manual;
  if (mode === 'verbose') return true;
  return resolveThinkingOpen(entryKey, streaming, overrides);
}

/**
 * Resolve work-fold expansion under the active display mode.
 * Explicit user toggles win; verbose defaults open.
 */
export function resolveFoldOpenForMode(
  foldKey: number,
  fold: Extract<NativeTimelineRow, { kind: 'work' }> | undefined,
  watchedTools: ReadonlySet<number>,
  overrides: Readonly<Record<string, boolean>>,
  mode: NativeDisplayMode,
): boolean {
  const manual = overrides[String(foldKey)];
  if (manual !== undefined) return manual;
  if (mode === 'verbose') return true;
  return fold ? nativeFoldWatched(fold, watchedTools) : true;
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
  entries: Array<Extract<NativeTimelineRow, { kind: 'entry' }>>;
}

function isTerminalTurnStatus(event: NativeSessionEvent): boolean {
  return event.type === 'turn.completed' || event.type === 'session.closed';
}

function isHiddenQuietEntry(entry: NativeTimelineEntry): boolean {
  return entry.kind === 'thinking' || entry.kind === 'tool';
}

function isClosedSessionState(state: NativeSessionInfo['state'] | undefined): boolean {
  return Boolean(state && ['closed', 'failed', 'idle'].includes(state));
}

function compactPhaseTitle(raw: string | undefined): string {
  const trimmed = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  return trimmed.length > 34 ? `${trimmed.slice(0, 33)}…` : trimmed;
}

function toolPhaseLabel(tool: NativeSessionTool | undefined, fallbackText: string): string {
  const label = compactPhaseTitle(tool?.title || fallbackText);
  if (label) return label;
  switch (tool?.kind) {
    case 'file-read':
      return 'Reading files';
    case 'search':
      return 'Searching codebase';
    case 'file-edit':
      return 'Editing files';
    case 'command':
      return 'Running command';
    default:
      return 'Running tool';
  }
}

function parseWorkOutcomeAndElapsed(workLabel: string | undefined): {
  verb: 'Worked' | 'Stopped' | 'Failed';
  elapsed?: string;
} {
  if (!workLabel) return { verb: 'Worked' };
  const match = /^(Worked for|Stopped after|Failed after)\s+([^·]+?)(?:\s·|$)/.exec(
    workLabel.trim(),
  );
  if (!match) return { verb: 'Worked' };
  const prefix = match[1];
  const elapsed = match[2]?.trim();
  const verb =
    prefix === 'Stopped after' ? 'Stopped' : prefix === 'Failed after' ? 'Failed' : 'Worked';
  return { verb, elapsed: elapsed || undefined };
}

function deriveElapsedFromEntries(
  entries: ReadonlyArray<{ row: Extract<NativeTimelineRow, { kind: 'entry' }>; rowIndex: number }>,
  terminalEvent?: NativeSessionEvent,
): string | undefined {
  if (!entries.length) return undefined;
  const firstMs = Date.parse(entries[0]!.row.entry.event.at);
  const lastAt = terminalEvent?.at ?? entries[entries.length - 1]!.row.entry.event.at;
  const lastMs = Date.parse(lastAt);
  if (Number.isFinite(firstMs) && Number.isFinite(lastMs) && lastMs > firstMs) {
    return formatThinkingDuration(lastMs - firstMs);
  }
  let thinkingMs = 0;
  for (const { row } of entries) {
    if (row.entry.kind === 'thinking') {
      const block = nativeThinkingBlock(row.entry, true);
      if (block?.durationMs && block.durationMs > 0) thinkingMs += block.durationMs;
    }
  }
  return thinkingMs > 0 ? formatThinkingDuration(thinkingMs) : undefined;
}

function formatQuietTurnLabel(input: {
  entries: ReadonlyArray<{ row: Extract<NativeTimelineRow, { kind: 'entry' }>; rowIndex: number }>;
  rows: readonly NativeTimelineRow[];
  workLabel?: string;
  terminalEvent?: NativeSessionEvent;
  streaming: boolean;
}): { label: string; toolCount: number; thinkingCount: number; stepCount: number } {
  const { entries, rows, workLabel, terminalEvent, streaming } = input;
  let toolCount = 0;
  let thinkingCount = 0;
  for (const { row } of entries) {
    if (row.entry.kind === 'tool') toolCount += 1;
    else if (row.entry.kind === 'thinking') thinkingCount += 1;
  }
  const stepCount = toolCount + thinkingCount;

  if (streaming) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const item = entries[i]!;
      if (item.row.entry.kind === 'tool' && isToolEntryInProgress(item.row.entry)) {
        const phase = toolPhaseLabel(item.row.entry.event.tool, item.row.entry.text);
        const suffix = toolCount > 1 ? ` · ${toolCount} tools` : '';
        return {
          label: `Working · ${phase}${phase.endsWith('…') ? '' : '…'}${suffix}`,
          toolCount,
          thinkingCount,
          stepCount,
        };
      }
      if (item.row.entry.kind === 'thinking' && isThinkingRowStreaming(rows, item.rowIndex)) {
        const suffix = toolCount > 0 ? ` · ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : '';
        return {
          label: `Working · Thinking…${suffix}`,
          toolCount,
          thinkingCount,
          stepCount,
        };
      }
    }
    if (toolCount > 0) {
      return {
        label: `Working · ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`,
        toolCount,
        thinkingCount,
        stepCount,
      };
    }
    return {
      label: 'Working · Thinking…',
      toolCount,
      thinkingCount,
      stepCount,
    };
  }

  const parsed = parseWorkOutcomeAndElapsed(workLabel);
  const elapsed = parsed.elapsed ?? deriveElapsedFromEntries(entries, terminalEvent);
  const verb =
    terminalEvent?.type === 'session.closed' || terminalEvent?.status === 'interrupted'
      ? 'Stopped'
      : terminalEvent?.status === 'failed'
        ? 'Failed'
        : parsed.verb;
  const stepsWord = stepCount === 1 ? 'step' : 'steps';
  if (elapsed) {
    return {
      label: `${verb} ${elapsed} · ${stepCount} ${stepsWord}`,
      toolCount,
      thinkingCount,
      stepCount,
    };
  }
  return {
    label: `${stepCount} ${stepsWord} hidden · Tap to inspect`,
    toolCount,
    thinkingCount,
    stepCount,
  };
}

interface PendingQuietTurn {
  insertIndex: number;
  firstKey: number;
  generation: NativeSessionEvent['generation'];
  commandId?: string;
  entries: Array<{ row: Extract<NativeTimelineRow, { kind: 'entry' }>; rowIndex: number }>;
  workLabel?: string;
  terminalEvent?: NativeSessionEvent;
  settled: boolean;
}

/**
 * Collapse each assistant turn's hidden thinking + tool + work rows into a single crisp
 * `quiet-turn` pill. When `expandedQuietTurns` contains a turn's `turnKey`, its hidden
 * thinking & tool entries are expanded inline immediately beneath that pill.
 */
export function buildQuietTimelineRows(
  rows: readonly NativeTimelineRow[],
  expandedQuietTurns: ReadonlySet<string>,
  sessionState?: NativeSessionInfo['state'],
): Array<NativeTimelineRow | NativeQuietTurnItem> {
  const staged: Array<NativeTimelineRow | NativeQuietTurnItem | null> = [];
  let activeTurn: PendingQuietTurn | null = null;

  const finalizeTurn = () => {
    if (!activeTurn) return;
    const turn = activeTurn;
    activeTurn = null;
    if (!turn.entries.length) return;
    const hasStreamingEntry = turn.entries.some(({ row, rowIndex }) => {
      if (row.entry.kind === 'thinking') return isThinkingRowStreaming(rows, rowIndex);
      if (row.entry.kind === 'tool') return isToolRowLive(rows, rowIndex, sessionState);
      return false;
    });
    const sessionLive = sessionState === 'running' || sessionState === 'waiting';
    const streaming =
      !turn.settled && !isClosedSessionState(sessionState) && (sessionLive || hasStreamingEntry);
    const summary = formatQuietTurnLabel({
      entries: turn.entries,
      rows,
      workLabel: turn.workLabel,
      terminalEvent: turn.terminalEvent,
      streaming,
    });
    staged[turn.insertIndex] = {
      kind: 'quiet-turn',
      key: turn.firstKey,
      turnKey: `quiet-turn:${turn.firstKey}`,
      streaming,
      label: summary.label,
      stepCount: summary.stepCount,
      toolCount: summary.toolCount,
      thinkingCount: summary.thinkingCount,
      entries: turn.entries.map((item) => item.row),
    };
  };

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.kind === 'work') {
      if (activeTurn) activeTurn.workLabel = row.label;
      continue;
    }

    const entry = row.entry;
    if (entry.kind === 'user') {
      // Keep steered user messages visible without splitting an active live turn;
      // new turns settle via `turn.completed` / `session.closed` or a commandId/generation switch.
      staged.push(row);
      continue;
    }

    if (entry.kind === 'status' && isTerminalTurnStatus(entry.event)) {
      if (activeTurn) {
        activeTurn.terminalEvent = entry.event;
        activeTurn.settled = true;
        finalizeTurn();
      }
      staged.push(row);
      continue;
    }

    if (isHiddenQuietEntry(entry)) {
      const switchedTurn =
        activeTurn &&
        (activeTurn.generation !== entry.event.generation ||
          (activeTurn.commandId !== undefined &&
            entry.event.commandId !== undefined &&
            activeTurn.commandId !== entry.event.commandId));
      if (switchedTurn && activeTurn) {
        activeTurn.settled = true;
        finalizeTurn();
      }
      let turn: PendingQuietTurn | null = activeTurn;
      if (!turn) {
        const insertIndex = staged.length;
        staged.push(null);
        turn = {
          insertIndex,
          firstKey: row.key,
          generation: entry.event.generation,
          commandId: entry.event.commandId,
          entries: [],
          settled: Boolean(row.ended || row.fold !== undefined),
        };
        activeTurn = turn;
      }
      if (!turn.commandId && entry.event.commandId) {
        turn.commandId = entry.event.commandId;
      }
      if (row.ended || row.fold !== undefined) {
        turn.settled = true;
      }
      turn.entries.push({ row, rowIndex: index });
      continue;
    }

    staged.push(row);
  }

  finalizeTurn();

  const result: Array<NativeTimelineRow | NativeQuietTurnItem> = [];
  for (const item of staged) {
    if (!item) continue;
    result.push(item);
    if (item.kind === 'quiet-turn' && expandedQuietTurns.has(item.turnKey)) {
      for (const hiddenEntry of item.entries) {
        result.push(hiddenEntry);
      }
    }
  }
  return result;
}
