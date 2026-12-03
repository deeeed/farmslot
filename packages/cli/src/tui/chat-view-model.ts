// chat-view-model.ts — pure view-model helpers for `farmslot chat` TUI.
// No React, no Ink, no terminal I/O: fully unit-testable in isolation.

import type {
  CopilotRuntimeSession,
  CopilotRuntimeStatus,
  NativeApprovalMode,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import {
  canStartCopilotRuntime,
  type ChatTurnSummary,
  copilotEffectiveRunnerModel,
  copilotExecutionNodeId,
  formatInteractiveCardsPlainText,
  isActiveNativeSession,
  isCopilotRuntimeReady,
  matchesCopilotNativeSession,
  projectChatTurns,
} from '../commands/chat-model.js';

import type { ChatTurnTelemetry } from './chat-telemetry.js';

export type ChatDisplayMode = 'quiet' | 'standard' | 'verbose';

export function cycleChatDisplayMode(current: ChatDisplayMode): ChatDisplayMode {
  if (current === 'quiet') return 'standard';
  if (current === 'standard') return 'verbose';
  return 'quiet';
}

export interface ChatSlashCommandSpec {
  name: string;
  description: string;
  argumentHint?: string;
  arguments?: readonly { value: string; label: string; description?: string }[];
}

export const CHAT_SLASH_COMMANDS: readonly ChatSlashCommandSpec[] = [
  { name: 'quiet', description: 'Collapse tool calls to a single summary line' },
  { name: 'standard', description: 'Show per-tool summaries (default)' },
  { name: 'verbose', description: 'Show thinking preview, tool outputs, and changed files' },
  { name: 'steer', description: 'Steer the currently running turn', argumentHint: '<message>' },
  { name: 'interrupt', description: 'Interrupt the active turn' },
  { name: 'stop', description: 'Alias for /interrupt' },
  { name: 'start', description: 'Start a stopped Co-Pilot session in safe mode' },
  {
    name: 'rename',
    description: 'Set or clear the session display name',
    argumentHint: '<name|--clear>',
    arguments: [{ value: '--clear', label: '--clear', description: 'Remove custom session name' }],
  },
  {
    name: 'approval-mode',
    description: 'Change tool approval mode (idle session only)',
    argumentHint: 'ask|bypass',
    arguments: [
      { value: 'ask', label: 'ask', description: 'Require approval before sensitive tools' },
      { value: 'bypass', label: 'bypass', description: 'Auto-approve tools in this session' },
    ],
  },
  {
    name: 'open',
    description: 'Open latest visual HTML card, media item, or navigate target in browser',
    argumentHint: '[index]',
  },
  {
    name: 'card',
    description: 'Interact with the latest open interactive card',
    argumentHint: '[option|y|n|submit]',
    arguments: [
      { value: 'confirm', label: 'confirm', description: 'Confirm or dispatch active card' },
      { value: 'cancel', label: 'cancel', description: 'Cancel or dismiss active card' },
      { value: 'submit', label: 'submit', description: 'Submit multi-select choice card' },
    ],
  },
  { name: 'diff', description: 'Toggle unified diff hunks on the latest diff card' },
  {
    name: 'model',
    description: 'Show current runner/model and available models for this session',
    argumentHint: '[list]',
    arguments: [{ value: 'list', label: 'list', description: 'List available runner models' }],
  },
  { name: 'sessions', description: 'Switch back to the session picker' },
  { name: 'help', description: 'Show available slash commands' },
  { name: 'detach', description: 'Detach client (session keeps running on gateway)' },
  { name: 'quit', description: 'Alias for /detach' },
  { name: 'exit', description: 'Alias for /detach' },
];

export type ChatSlashAction =
  | { kind: 'display-mode'; mode: ChatDisplayMode }
  | { kind: 'approval-mode'; approvalMode: NativeApprovalMode }
  | { kind: 'steer'; text: string }
  | { kind: 'stop' }
  | { kind: 'start-copilot' }
  | { kind: 'rename'; name: string | null }
  | { kind: 'open'; index?: number }
  | { kind: 'card'; arg: string }
  | { kind: 'diff' }
  | { kind: 'model'; arg: string }
  | { kind: 'detach' }
  | { kind: 'sessions' }
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'send'; text: string };

/** Parse composer input into a local slash command or a regular message send. */
export function parseChatComposerInput(raw: string): ChatSlashAction {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'error', message: 'Enter a message or slash command.' };
  if (!trimmed.startsWith('/')) return { kind: 'send', text: trimmed };

  const spaceIdx = trimmed.indexOf(' ');
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  switch (cmd) {
    case '/quiet':
      return { kind: 'display-mode', mode: 'quiet' };
    case '/standard':
      return { kind: 'display-mode', mode: 'standard' };
    case '/verbose':
      return { kind: 'display-mode', mode: 'verbose' };
    case '/approval-mode':
      if (arg !== 'ask' && arg !== 'bypass') {
        return { kind: 'error', message: 'Usage: /approval-mode ask|bypass (idle session only)' };
      }
      return { kind: 'approval-mode', approvalMode: arg };
    case '/stop':
    case '/interrupt':
      return { kind: 'stop' };
    case '/start':
      return { kind: 'start-copilot' };
    case '/detach':
    case '/quit':
    case '/exit':
      return { kind: 'detach' };
    case '/sessions':
      return { kind: 'sessions' };
    case '/help':
      return { kind: 'help' };
    case '/steer':
      if (!arg) return { kind: 'error', message: 'Usage: /steer <message>' };
      return { kind: 'steer', text: arg };
    case '/rename':
      if (!arg) return { kind: 'error', message: 'Usage: /rename <name> or /rename --clear' };
      if (arg === '--clear') return { kind: 'rename', name: null };
      return { kind: 'rename', name: arg };
    case '/open':
      if (!arg) return { kind: 'open' };
      if (/^\d+$/.test(arg) && Number(arg) >= 1) {
        return { kind: 'open', index: Number(arg) };
      }
      return { kind: 'error', message: 'Usage: /open [index]' };
    case '/card':
      return { kind: 'card', arg };
    case '/diff':
      return { kind: 'diff' };
    case '/model':
      return { kind: 'model', arg };
    default:
      // Unknown leading slash is sent verbatim so runner slash commands still pass through.
      return { kind: 'send', text: trimmed };
  }
}

export type ChatQuestionItem = NonNullable<
  NonNullable<NativeSessionEvent['request']>['questions']
>[number];

/**
 * Parse and validate an operator's answer for a single question inside a
 * `question.requested` prompt before any `native.session.respond` RPC is sent.
 */
export function parseQuestionAnswerInput(
  question: ChatQuestionItem,
  raw: string,
): { ok: true; values: string[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter an answer or option number.' };
  }
  const tokens = question.multiSelect
    ? trimmed
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    : [trimmed];
  if (tokens.length === 0) {
    return { ok: false, error: 'Select at least one option or enter an answer.' };
  }
  const values: string[] = [];
  for (const token of tokens) {
    if (/^\d+$/.test(token) && question.options.length > 0) {
      const idx = Number(token);
      if (idx < 1 || idx > question.options.length) {
        return {
          ok: false,
          error: `Option ${idx} is out of range (expected 1-${question.options.length}).`,
        };
      }
      const label = question.options[idx - 1]!.label;
      if (!values.includes(label)) values.push(label);
    } else if (!values.includes(token)) {
      values.push(token);
    }
  }
  return { ok: true, values };
}

export interface ChatHeaderViewModel {
  title: string;
  shortId: string;
  runnerModel: string;
  executionNodeId: string;
  status: NativeSessionInfo['state'];
  displayMode: ChatDisplayMode;
  slotId?: string;
  taskBadge?: string;
  contextFill?: NativeContextFillMetrics;
  costLabel?: string;
  telemetry?: ChatTurnTelemetry;
  isCopilot?: true;
  copilotStatus?: CopilotRuntimeStatus;
}

export function buildChatHeaderViewModel(
  session: NativeSessionInfo,
  events: readonly NativeSessionEvent[],
  options: {
    displayMode: ChatDisplayMode;
    slotId?: string;
    taskLabel?: string;
    retainedContextFill?: NativeContextFillMetrics | null;
    telemetry?: ChatTurnTelemetry;
    isCopilot?: boolean;
    copilotStatus?: CopilotRuntimeStatus;
  },
): ChatHeaderViewModel {
  const model = session.observedModel ?? session.model;
  const runnerModel = model ? `${session.runner}/${model}` : session.runner;
  const contextFill = resolveNativeSessionContextFill(session, events, options.retainedContextFill);
  let costLabel: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const usage = events[i]?.usage;
    if (usage?.cost && Number.isFinite(usage.cost.amount) && usage.cost.amount > 0) {
      costLabel = `$${usage.cost.amount < 0.01 ? usage.cost.amount.toFixed(4) : usage.cost.amount.toFixed(2)}`;
      break;
    }
    if (usage?.costUsd !== undefined && Number.isFinite(usage.costUsd) && usage.costUsd > 0) {
      costLabel = `$${usage.costUsd < 0.01 ? usage.costUsd.toFixed(4) : usage.costUsd.toFixed(2)}`;
      break;
    }
  }
  const title = options.isCopilot
    ? session.name && session.name.toLowerCase() !== 'copilot'
      ? session.name
      : 'copilot'
    : (session.name ?? session.id.slice(0, 8));
  const rawTaskBadge =
    options.taskLabel?.trim() ||
    (session.workerLeaseId ? `lease:${session.workerLeaseId.slice(0, 8)}` : undefined) ||
    (session.workerManaged ? 'worker' : undefined);
  return {
    title,
    shortId: session.id.slice(0, 8),
    runnerModel,
    executionNodeId: session.executionNodeId,
    status: session.state,
    displayMode: options.displayMode,
    ...(options.slotId ? { slotId: options.slotId } : {}),
    ...(rawTaskBadge ? { taskBadge: rawTaskBadge } : {}),
    ...(contextFill ? { contextFill } : {}),
    ...(costLabel ? { costLabel } : {}),
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    ...(options.isCopilot ? { isCopilot: true as const } : {}),
    ...(options.isCopilot && options.copilotStatus ? { copilotStatus: options.copilotStatus } : {}),
  };
}

export interface ChatPickerEntry {
  key: string;
  session?: NativeSessionInfo;
  isCopilot: boolean;
  copilot?: CopilotRuntimeSession;
  label: string;
  statusLabel: string;
  runnerModel: string;
  executionNodeId: string;
  cwd: string;
  slotId?: string;
  isActive: boolean;
  canStartCopilot: boolean;
}

/**
 * Build ordered session picker rows with Co-Pilot pinned first (including when stopped or
 * not yet started) and without duplicating its backing native session.
 */
export function buildChatPickerEntries(
  sessions: readonly NativeSessionInfo[],
  options: {
    executionNodeId?: string;
    slotFilter?: string;
    slotBySessionKey?: ReadonlyMap<string, string>;
    copilot?: CopilotRuntimeSession;
  } = {},
): ChatPickerEntry[] {
  const { executionNodeId, slotFilter, slotBySessionKey, copilot } = options;
  let scoped = executionNodeId
    ? sessions.filter((s) => s.executionNodeId === executionNodeId)
    : [...sessions];
  if (slotFilter && slotBySessionKey) {
    scoped = scoped.filter(
      (s) => slotBySessionKey.get(`${s.executionNodeId}:${s.id}`) === slotFilter,
    );
  }

  const includeCopilot =
    Boolean(copilot) &&
    (!executionNodeId || copilotExecutionNodeId(copilot!) === executionNodeId) &&
    !slotFilter;

  const matchedCopilot = includeCopilot
    ? sessions.find((s) => matchesCopilotNativeSession(s, copilot))
    : undefined;

  const entries: ChatPickerEntry[] = [];
  if (includeCopilot && copilot) {
    const active =
      isCopilotRuntimeReady(copilot) &&
      Boolean(matchedCopilot && isActiveNativeSession(matchedCopilot));
    const copilotNode = copilotExecutionNodeId(copilot);
    const effective = copilotEffectiveRunnerModel(copilot);
    const runner = matchedCopilot && active ? matchedCopilot.runner : effective.runner;
    const model =
      matchedCopilot && active
        ? (matchedCopilot.observedModel ?? matchedCopilot.model)
        : effective.model;
    const label =
      matchedCopilot?.name && matchedCopilot.name.toLowerCase() !== 'copilot'
        ? `[copilot] ${matchedCopilot.name}`
        : '[copilot]';
    const statusLabel = active
      ? matchedCopilot?.state === 'waiting'
        ? 'copilot · waiting'
        : 'copilot · running'
      : `copilot · ${copilot.status}`;
    const slotId = matchedCopilot
      ? slotBySessionKey?.get(`${matchedCopilot.executionNodeId}:${matchedCopilot.id}`)
      : undefined;
    entries.push({
      key: matchedCopilot
        ? `copilot:${matchedCopilot.executionNodeId}:${matchedCopilot.id}`
        : `copilot:${copilotNode}:${copilot.runtimeId}`,
      ...(matchedCopilot ? { session: matchedCopilot } : {}),
      isCopilot: true,
      copilot,
      label,
      statusLabel,
      runnerModel: model ? `${runner}/${model}` : runner,
      executionNodeId: copilotNode,
      cwd: matchedCopilot?.cwd ?? copilot.checkout.path,
      ...(slotId ? { slotId } : {}),
      isActive: active,
      canStartCopilot: !active && canStartCopilotRuntime(copilot),
    });
  }

  const nonCopilot = matchedCopilot
    ? scoped.filter(
        (s) =>
          !(s.id === matchedCopilot.id && s.executionNodeId === matchedCopilot.executionNodeId),
      )
    : scoped;
  const ordered = [
    ...nonCopilot.filter(isActiveNativeSession),
    ...nonCopilot.filter((s) => !isActiveNativeSession(s)),
  ];

  for (const s of ordered) {
    const model = s.observedModel ?? s.model;
    const slotId = slotBySessionKey?.get(`${s.executionNodeId}:${s.id}`);
    entries.push({
      key: `${s.executionNodeId}:${s.id}`,
      session: s,
      isCopilot: false,
      label: s.name ?? s.id.slice(0, 8),
      statusLabel: s.state,
      runnerModel: model ? `${s.runner}/${model}` : s.runner,
      executionNodeId: s.executionNodeId,
      cwd: s.cwd,
      ...(slotId ? { slotId } : {}),
      isActive: isActiveNativeSession(s),
      canStartCopilot: false,
    });
  }

  return entries;
}

export interface ChatTranscriptRow {
  key: string;
  kind: 'user' | 'assistant' | 'tool' | 'thinking' | 'meta' | 'error';
  text: string;
}

function splitLines(prefix: string, body: string, maxLines?: number): string[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const sliced = maxLines && lines.length > maxLines ? [...lines.slice(0, maxLines), '…'] : lines;
  return sliced.map((line, idx) => (idx === 0 ? `${prefix}${line}` : `  ${line}`));
}

export function buildChatTranscriptRows(
  events: readonly NativeSessionEvent[],
  displayMode: ChatDisplayMode,
  runnerLabel = 'assistant',
): ChatTranscriptRow[] {
  const turns: ChatTurnSummary[] = projectChatTurns(events);
  const rows: ChatTranscriptRow[] = [];
  let rowSeq = 0;

  for (const turn of turns) {
    if (turn.userText) {
      for (const line of splitLines('You: ', turn.userText)) {
        rows.push({ key: `r-${++rowSeq}`, kind: 'user', text: line });
      }
    }

    if (displayMode === 'verbose' && turn.thinkingText?.trim()) {
      for (const line of splitLines('Thinking: ', turn.thinkingText.trim(), 4)) {
        rows.push({ key: `r-${++rowSeq}`, kind: 'thinking', text: line });
      }
    }

    if (turn.tools.length > 0) {
      if (displayMode === 'quiet') {
        const running = turn.tools.filter((t) => t.status === 'running').length;
        const summary =
          running > 0
            ? `[${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'} · ${running} running]`
            : `[${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'} · done]`;
        rows.push({ key: `r-${++rowSeq}`, kind: 'tool', text: `  ${summary}` });
      } else {
        for (const tool of turn.tools) {
          const detail = tool.title ?? tool.command ?? tool.paths?.[0] ?? '';
          const pill = detail
            ? `[${tool.name}:${tool.status}] ${detail}`
            : `[${tool.name}:${tool.status}]`;
          rows.push({ key: `r-${++rowSeq}`, kind: 'tool', text: `  ${pill}` });
          if (displayMode === 'verbose' && tool.outputPreview) {
            rows.push({
              key: `r-${++rowSeq}`,
              kind: 'meta',
              text: `    ↳ ${tool.outputPreview.replace(/\s+/g, ' ').slice(0, 140)}`,
            });
          }
        }
      }
    }

    if (turn.assistantText.trim()) {
      const formatted = formatInteractiveCardsPlainText(turn.assistantText.trim());
      for (const line of splitLines(`${runnerLabel}: `, formatted)) {
        rows.push({ key: `r-${++rowSeq}`, kind: 'assistant', text: line });
      }
    }

    if (displayMode === 'verbose' && turn.changes?.files.length) {
      rows.push({
        key: `r-${++rowSeq}`,
        kind: 'meta',
        text: `  Changed files: ${turn.changes.files.map((f) => f.path).join(', ')}`,
      });
    }

    for (const err of turn.errors) {
      rows.push({ key: `r-${++rowSeq}`, kind: 'error', text: `  error: ${err}` });
    }
  }

  return rows;
}

/**
 * Wrap transcript rows to the rendered terminal width so scroll bounds match
 * actual terminal rows instead of undercounting long wrapped lines.
 */
export function wrapTranscriptRows(
  rows: readonly ChatTranscriptRow[],
  columns: number,
): ChatTranscriptRow[] {
  const width = Math.max(20, columns);
  const wrapped: ChatTranscriptRow[] = [];
  for (const row of rows) {
    if (row.text.length <= width) {
      wrapped.push(row);
      continue;
    }
    let part = 0;
    for (let offset = 0; offset < row.text.length; offset += width) {
      wrapped.push({
        key: `${row.key}:w${part++}`,
        kind: row.kind,
        text: row.text.slice(offset, offset + width),
      });
    }
  }
  return wrapped;
}
