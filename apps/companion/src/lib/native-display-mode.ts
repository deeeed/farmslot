import type { NativeSessionEvent, NativeSessionInfo, NativeSessionTool } from '@farmslot/protocol';
import {
  isAutomaticApprovalResolution,
  isRoutineTurnCompletedStatus,
  isSettledNonDeniedApprovalResolution,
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
  autoApprovalCount: number;
  entries: Array<Extract<NativeTimelineRow, { kind: 'entry' }>>;
}

function isTerminalTurnStatus(event: NativeSessionEvent): boolean {
  return event.type === 'turn.completed' || event.type === 'session.closed';
}

function isHiddenQuietEntry(entry: NativeTimelineEntry): boolean {
  if (entry.kind === 'thinking' || entry.kind === 'tool' || entry.kind === 'changes') {
    return true;
  }
  if (entry.kind === 'plan') {
    return entry.event.plan?.kind === 'checklist';
  }
  return isSettledNonDeniedApprovalResolution(entry);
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
}): {
  label: string;
  toolCount: number;
  thinkingCount: number;
  autoApprovalCount: number;
  stepCount: number;
} {
  const { entries, rows, workLabel, terminalEvent, streaming } = input;
  let toolCount = 0;
  let thinkingCount = 0;
  let autoApprovalCount = 0;
  let planCount = 0;
  let changesCount = 0;
  for (const { row } of entries) {
    if (row.entry.kind === 'tool') toolCount += 1;
    else if (row.entry.kind === 'thinking') thinkingCount += 1;
    else if (isAutomaticApprovalResolution(row.entry)) autoApprovalCount += 1;
    else if (row.entry.kind === 'plan') planCount += 1;
    else if (row.entry.kind === 'changes') changesCount += 1;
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
          autoApprovalCount,
          stepCount,
        };
      }
      if (item.row.entry.kind === 'thinking' && isThinkingRowStreaming(rows, item.rowIndex)) {
        const suffix = toolCount > 0 ? ` · ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : '';
        return {
          label: `Working · Thinking…${suffix}`,
          toolCount,
          thinkingCount,
          autoApprovalCount,
          stepCount,
        };
      }
    }
    if (toolCount > 0) {
      return {
        label: `Working · ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`,
        toolCount,
        thinkingCount,
        autoApprovalCount,
        stepCount,
      };
    }
    if (thinkingCount > 0) {
      return {
        label: 'Working · Thinking…',
        toolCount,
        thinkingCount,
        autoApprovalCount,
        stepCount,
      };
    }
    return {
      label: planCount > 0 ? 'Working · Updating plan…' : 'Working…',
      toolCount,
      thinkingCount,
      autoApprovalCount,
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
  if (stepCount > 0) {
    const stepsWord = stepCount === 1 ? 'step' : 'steps';
    return {
      label: elapsed
        ? `${verb} ${elapsed} · ${stepCount} ${stepsWord}`
        : `${stepCount} ${stepsWord} hidden · Tap to inspect`,
      toolCount,
      thinkingCount,
      autoApprovalCount,
      stepCount,
    };
  }
  const detailText =
    autoApprovalCount > 0 && planCount === 0 && changesCount === 0
      ? `${autoApprovalCount} ${autoApprovalCount === 1 ? 'auto-approval' : 'auto-approvals'}`
      : changesCount > 0 && planCount === 0 && autoApprovalCount === 0
        ? 'Changes'
        : planCount > 0 && changesCount === 0 && autoApprovalCount === 0
          ? 'Plan'
          : `${entries.length} ${entries.length === 1 ? 'detail' : 'details'}`;
  return {
    label: elapsed ? `${verb} ${elapsed} · ${detailText}` : `${detailText} hidden · Tap to inspect`,
    toolCount,
    thinkingCount,
    autoApprovalCount,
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
 * Collapse each assistant turn's hidden thinking + tool + checklist plan + changes + settled
 * approval + work rows into a single crisp `quiet-turn` pill. When `expandedQuietTurns` contains
 * a turn's `turnKey`, its hidden entries are expanded inline immediately beneath that pill.
 */
export function buildQuietTimelineRows(
  rows: readonly NativeTimelineRow[],
  expandedQuietTurns: ReadonlySet<string>,
  sessionState?: NativeSessionInfo['state'],
): Array<NativeTimelineRow | NativeQuietTurnItem> {
  const staged: Array<NativeTimelineRow | NativeQuietTurnItem | null> = [];
  let activeTurn: PendingQuietTurn | null = null;
  let lastFinalizedTurn: PendingQuietTurn | null = null;

  const emitTurn = (turn: PendingQuietTurn) => {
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
      autoApprovalCount: summary.autoApprovalCount,
      entries: turn.entries.map((item) => item.row),
    };
  };

  const finalizeTurn = (): PendingQuietTurn | null => {
    if (!activeTurn) return null;
    const turn = activeTurn;
    activeTurn = null;
    if (!turn.entries.length) return null;
    emitTurn(turn);
    return turn;
  };

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.kind === 'work') {
      if (activeTurn) {
        activeTurn.workLabel = row.label;
      } else if (lastFinalizedTurn && !lastFinalizedTurn.workLabel) {
        lastFinalizedTurn.workLabel = row.label;
        emitTurn(lastFinalizedTurn);
      }
      continue;
    }

    const entry = row.entry;
    if (entry.kind === 'user') {
      // Keep steered user messages visible without splitting an active live turn;
      // clear lastFinalizedTurn so a late turn.changes never mutates an older pill across a prompt.
      lastFinalizedTurn = null;
      staged.push(row);
      continue;
    }

    if (entry.kind === 'status' && isTerminalTurnStatus(entry.event)) {
      if (activeTurn) {
        activeTurn.terminalEvent = entry.event;
        activeTurn.settled = true;
        lastFinalizedTurn = finalizeTurn() ?? lastFinalizedTurn;
      } else if (lastFinalizedTurn && !lastFinalizedTurn.terminalEvent) {
        lastFinalizedTurn.terminalEvent = entry.event;
        lastFinalizedTurn.settled = true;
        emitTurn(lastFinalizedTurn);
      }
      if (!isRoutineTurnCompletedStatus(entry)) {
        staged.push(row);
      }
      continue;
    }

    if (isHiddenQuietEntry(entry)) {
      if (
        !activeTurn &&
        entry.kind === 'changes' &&
        lastFinalizedTurn &&
        lastFinalizedTurn.generation === entry.event.generation &&
        (lastFinalizedTurn.commandId !== undefined
          ? lastFinalizedTurn.commandId === entry.event.commandId
          : entry.event.commandId === undefined)
      ) {
        lastFinalizedTurn.entries.push({ row, rowIndex: index });
        emitTurn(lastFinalizedTurn);
        continue;
      }
      const switchedTurn =
        activeTurn &&
        (activeTurn.generation !== entry.event.generation ||
          (activeTurn.commandId !== undefined &&
            entry.event.commandId !== undefined &&
            activeTurn.commandId !== entry.event.commandId));
      if (switchedTurn && activeTurn) {
        activeTurn.settled = true;
        lastFinalizedTurn = finalizeTurn() ?? lastFinalizedTurn;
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

    if (entry.kind === 'assistant' && activeTurn && activeTurn.entries.length > 0) {
      // Close the pre-reply activity phase before the assistant reply so any post-reply tools
      // or background subagent activity render in a fresh live pill beneath the reply.
      activeTurn.settled = true;
      lastFinalizedTurn = finalizeTurn() ?? lastFinalizedTurn;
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
