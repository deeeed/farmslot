// chat-model.ts — pure target resolution, turn projection, wait evaluation, and
// interactive-card compact formatting for `farmslot chat` CLI and Ink TUI.

import {
  type NativeCommandReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionTool,
  type NativeTurnChanges,
  type NativeTurnUsage,
  parseInteractiveCards,
} from '@farmslot/protocol';
import type { NativeConversationSnapshot } from '@farmslot/protocol/client-cache';

export interface ChatSessionSummary {
  id: string;
  name?: string;
  runner: string;
  model?: string;
  executionNodeId: string;
  cwd: string;
  status: NativeSessionInfo['state'];
  slotId?: string;
  mode: NativeSessionInfo['mode'];
  approvalMode?: NativeSessionInfo['approvalMode'];
}

export interface ChatPendingRequestSummary {
  requestId: string;
  type: 'approval.requested' | 'question.requested';
  title: string;
  detail?: string;
  tool?: NativeSessionTool;
  questions?: NonNullable<NativeSessionEvent['request']>['questions'];
  at: string;
}

export interface ChatToolCallSummary {
  nativeId?: string;
  name: string;
  title?: string;
  kind?: NativeSessionTool['kind'];
  command?: string;
  paths?: string[];
  status: string;
  outputPreview?: string;
}

export interface ChatTurnSummary {
  commandId?: string;
  userText?: string;
  assistantText: string;
  thinkingText?: string;
  tools: ChatToolCallSummary[];
  errors: string[];
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  usage?: NativeTurnUsage;
  changes?: NativeTurnChanges;
  startedAt?: string;
  completedAt?: string;
}

export interface ChatWaitOutcome {
  outcome: 'settled' | 'blocked' | 'failed' | 'interrupted' | 'closed';
  session: ChatSessionSummary;
  commandId?: string;
  receipt?: NativeCommandReceipt;
  pendingRequests: ChatPendingRequestSummary[];
  lastAssistantText?: string;
  cursor: number;
}

export interface ResolveChatTargetOptions {
  executionNodeId?: string;
  /** Prefer active non-archived sessions when resolving by name (default: true). */
  preferActive?: boolean;
  /** Nodes that failed to report sessions during inventory lookup. */
  unavailableExecutionNodes?: ReadonlyArray<{ executionNodeId: string; message: string }>;
}

export function isActiveNativeSession(session: Pick<NativeSessionInfo, 'state'>): boolean {
  return session.state !== 'closed' && session.state !== 'failed';
}

export function chatSessionScopeKey(executionNodeId: string | undefined, cwd: string): string {
  return `${executionNodeId ?? 'local'}:${cwd.replace(/\/+$/, '') || '/'}`;
}

export function summarizeChatSession(
  session: NativeSessionInfo,
  slotByScope?: ReadonlyMap<string, string>,
): ChatSessionSummary {
  const slotId = slotByScope?.get(chatSessionScopeKey(session.executionNodeId, session.cwd));
  return {
    id: session.id,
    ...(session.name ? { name: session.name } : {}),
    runner: session.runner,
    ...(session.observedModel || session.model
      ? { model: session.observedModel ?? session.model }
      : {}),
    executionNodeId: session.executionNodeId,
    cwd: session.cwd,
    status: session.state,
    ...(slotId ? { slotId } : {}),
    mode: session.mode,
    ...(session.approvalMode ? { approvalMode: session.approvalMode } : {}),
  };
}

function formatCandidate(session: NativeSessionInfo): string {
  const label = session.name
    ? `${session.name} (${session.id.slice(0, 8)})`
    : session.id.slice(0, 8);
  return `${label} [${session.runner} @ ${session.executionNodeId}, ${session.state}]`;
}

function ambiguousTargetError(target: string, matches: NativeSessionInfo[]): Error {
  const candidates = matches.map((s) => ({
    id: s.id,
    ...(s.name ? { name: s.name } : {}),
    runner: s.runner,
    executionNodeId: s.executionNodeId,
    status: s.state,
  }));
  return Object.assign(
    new Error(
      `Ambiguous chat target '${target}' matches ${matches.length} sessions: ${matches
        .map(formatCandidate)
        .join(', ')}.`,
    ),
    {
      code: 'CHAT_TARGET_AMBIGUOUS',
      userAction:
        'Pass the full session UUID, a longer unique prefix, an exact unique session name, or filter with --node <id>. List sessions with `farmslot chat list`.',
      details: { target, candidates },
    },
  );
}

/**
 * Resolve a user-supplied session target fail-closed:
 * 1. Exact full session UUID (globally authoritative even if another node is unreachable).
 * 2. When inventory is incomplete (unavailable nodes without an explicit `--node` filter),
 *    refuse alias/prefix resolution so we never silently route to a reachable sibling session.
 * 3. Exact custom `name` (active preferred) and unique UUID prefix checked together; if an
 *    alias and a UUID prefix identify different sessions, fail closed as ambiguous.
 */
export function resolveChatTarget(
  sessions: readonly NativeSessionInfo[],
  target: string,
  options: ResolveChatTargetOptions = {},
): NativeSessionInfo {
  const query = target.trim();
  if (!query) {
    throw Object.assign(
      new Error('Chat target must be a nonempty session name, UUID, or prefix.'),
      {
        code: 'INVALID_PARAMS',
        userAction: 'List sessions with `farmslot chat list` and pass a session name or UUID.',
      },
    );
  }
  const pool = options.executionNodeId
    ? sessions.filter((session) => session.executionNodeId === options.executionNodeId)
    : [...sessions];

  // 1. Exact full UUID match is authoritative.
  const exactId = pool.filter((session) => session.id === query);
  if (exactId.length === 1) return exactId[0]!;
  if (exactId.length > 1) throw ambiguousTargetError(query, exactId);

  // 2. Refuse alias/prefix lookup against a partial inventory unless scoped to one reachable node.
  const unavailable = options.unavailableExecutionNodes ?? [];
  if (unavailable.length > 0 && !options.executionNodeId) {
    const names = unavailable.map((node) => node.executionNodeId).join(', ');
    throw Object.assign(
      new Error(
        `Cannot resolve chat target '${query}' from partial inventory; execution node(s) unavailable: ${names}.`,
      ),
      {
        code: 'CHAT_INVENTORY_INCOMPLETE',
        userAction:
          'Pass the exact full session UUID or scope to a specific reachable node with `--node <id>`. Inspect availability with `farmslot chat list`.',
        details: { target: query, unavailableExecutionNodes: unavailable },
      },
    );
  }

  // 3. Evaluate exact custom name matches and UUID prefix matches together so an alias matching
  //    another session's short UUID prefix fails closed instead of silently picking one.
  const exactNameAll = pool.filter((session) => session.name === query);
  let nameCandidates = exactNameAll;
  if (exactNameAll.length > 1 && options.preferActive !== false) {
    const activeNamed = exactNameAll.filter(isActiveNativeSession);
    if (activeNamed.length >= 1) nameCandidates = activeNamed;
  }

  const lower = query.toLowerCase();
  const prefixCandidates = pool.filter((session) => session.id.toLowerCase().startsWith(lower));

  const combined = new Map<string, NativeSessionInfo>();
  for (const session of [...nameCandidates, ...prefixCandidates]) {
    combined.set(`${session.executionNodeId}:${session.id}`, session);
  }
  const matches = [...combined.values()];
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw ambiguousTargetError(query, matches);

  throw Object.assign(new Error(`No native session matches '${query}'.`), {
    code: 'CHAT_TARGET_NOT_FOUND',
    userAction:
      'List active sessions with `farmslot chat list` (or `--all` for closed sessions) and pass a session name, UUID, or unique prefix.',
  });
}

/**
 * Strip ANSI escape sequences and C0/C1 control characters from untrusted runner
 * text before writing human-readable output to a terminal. JSON envelopes keep raw text.
 */
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

/** Describe what a send/steer gateway receipt actually confirmed, without overclaiming. */
export function describeSendReceipt(
  receipt: Pick<NativeCommandReceipt, 'state' | 'queued' | 'steered' | 'accepted' | 'outcome'>,
): string {
  if (receipt.state === 'failed') {
    return receipt.outcome ? `failed (${receipt.outcome})` : 'failed';
  }
  if (receipt.steered) {
    return receipt.accepted ? 'steered running turn' : `steer unconfirmed (${receipt.state})`;
  }
  if (receipt.queued) return 'queued for next turn';
  if (receipt.accepted) return 'accepted';
  return `submitted (${receipt.state})`;
}

export function summarizePendingRequests(
  pendingRequests: readonly NativeSessionEvent[],
): ChatPendingRequestSummary[] {
  const out: ChatPendingRequestSummary[] = [];
  for (const event of pendingRequests) {
    if (
      (event.type !== 'approval.requested' && event.type !== 'question.requested') ||
      !event.request
    ) {
      continue;
    }
    out.push({
      requestId: event.request.id,
      type: event.type,
      title: event.request.title,
      ...(event.request.detail ? { detail: event.request.detail } : {}),
      ...(event.request.tool ? { tool: event.request.tool } : {}),
      ...(event.request.questions ? { questions: event.request.questions } : {}),
      at: event.at,
    });
  }
  return out;
}

function previewOutput(output: unknown, maxChars = 240): string | undefined {
  if (output === undefined || output === null) return undefined;
  const raw = typeof output === 'string' ? output : JSON.stringify(output);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

/**
 * Group normalized native session events into structured per-turn summaries
 * suitable for both `farmslot chat read --json` and terminal rendering.
 */
export function projectChatTurns(
  events: readonly NativeSessionEvent[],
  commands: readonly NativeCommandReceipt[] = [],
): ChatTurnSummary[] {
  const turns: ChatTurnSummary[] = [];
  const byCommandId = new Map<string, ChatTurnSummary>();
  const byTurnId = new Map<string, ChatTurnSummary>();
  const toolIndexByTurn = new WeakMap<ChatTurnSummary, Map<string, ChatToolCallSummary>>();

  const receiptByCommandId = new Map<string, NativeCommandReceipt>();
  for (const receipt of commands) {
    receiptByCommandId.set(receipt.commandId, receipt);
  }

  const ensureTurn = (event: NativeSessionEvent): ChatTurnSummary => {
    const turnId = event.turnId;
    if (turnId) {
      const existingByTurn = byTurnId.get(turnId);
      if (existingByTurn) {
        if (event.commandId && !byCommandId.has(event.commandId)) {
          byCommandId.set(event.commandId, existingByTurn);
        }
        return existingByTurn;
      }
    }
    const key = event.commandId;
    if (key) {
      const existing = byCommandId.get(key);
      if (existing) {
        if (turnId && !byTurnId.has(turnId)) byTurnId.set(turnId, existing);
        return existing;
      }
      // If a steered command joins the currently active turn, attach it there instead of
      // splitting into a separate assistant-less turn.
      const receipt = receiptByCommandId.get(key);
      if (receipt?.steered && turns.length > 0 && turns[turns.length - 1]!.status === 'running') {
        const activeTurn = turns[turns.length - 1]!;
        byCommandId.set(key, activeTurn);
        if (turnId && !byTurnId.has(turnId)) byTurnId.set(turnId, activeTurn);
        return activeTurn;
      }
    } else if (turns.length > 0 && turns[turns.length - 1]!.status === 'running') {
      return turns[turns.length - 1]!;
    }
    const created: ChatTurnSummary = {
      ...(key ? { commandId: key } : {}),
      assistantText: '',
      tools: [],
      errors: [],
      status: 'running',
      startedAt: event.at,
    };
    turns.push(created);
    if (key) byCommandId.set(key, created);
    if (turnId) byTurnId.set(turnId, created);
    return created;
  };

  const getToolMap = (turn: ChatTurnSummary): Map<string, ChatToolCallSummary> => {
    let map = toolIndexByTurn.get(turn);
    if (!map) {
      map = new Map();
      toolIndexByTurn.set(turn, map);
    }
    return map;
  };

  for (const event of events) {
    if (event.type === 'session.started' || event.type === 'session.closed') continue;
    if (event.type === 'command.submitted') {
      const turn = ensureTurn(event);
      if (event.text !== undefined) {
        turn.userText = turn.userText ? `${turn.userText}\n[steer] ${event.text}` : event.text;
      }
      if (!turn.startedAt) turn.startedAt = event.at;
      continue;
    }
    if (event.type === 'command.accepted' || event.type === 'turn.started') {
      const turn = ensureTurn(event);
      if (!turn.startedAt) turn.startedAt = event.at;
      continue;
    }
    if (event.type === 'text.delta') {
      const turn = ensureTurn(event);
      turn.assistantText += event.text ?? '';
      continue;
    }
    if (event.type === 'thinking.delta') {
      const turn = ensureTurn(event);
      turn.thinkingText = (turn.thinkingText ?? '') + (event.text ?? '');
      continue;
    }
    if (event.type === 'tool.started') {
      const turn = ensureTurn(event);
      const tool: ChatToolCallSummary = {
        ...(event.nativeId ? { nativeId: event.nativeId } : {}),
        name: event.tool?.name ?? 'tool',
        ...(event.tool?.title ? { title: event.tool.title } : {}),
        ...(event.tool?.kind ? { kind: event.tool.kind } : {}),
        ...(event.tool?.command ? { command: event.tool.command } : {}),
        ...(event.tool?.paths ? { paths: event.tool.paths } : {}),
        status: event.tool?.status ?? 'running',
        ...(event.tool?.output !== undefined
          ? { outputPreview: previewOutput(event.tool.output) }
          : {}),
      };
      turn.tools.push(tool);
      if (event.nativeId) getToolMap(turn).set(event.nativeId, tool);
      continue;
    }
    if (event.type === 'tool.output.delta') {
      const turn = ensureTurn(event);
      const existing = event.nativeId ? getToolMap(turn).get(event.nativeId) : turn.tools.at(-1);
      if (existing && event.chunk) {
        const merged = `${existing.outputPreview ?? ''}${event.chunk}`;
        existing.outputPreview = previewOutput(merged);
      }
      continue;
    }
    if (event.type === 'tool.completed') {
      const turn = ensureTurn(event);
      const existing = event.nativeId ? getToolMap(turn).get(event.nativeId) : undefined;
      if (existing) {
        existing.status = event.tool?.status ?? 'completed';
        if (event.tool?.title && !existing.title) existing.title = event.tool.title;
        const output = previewOutput(event.tool?.output);
        if (output !== undefined) existing.outputPreview = output;
      } else {
        turn.tools.push({
          ...(event.nativeId ? { nativeId: event.nativeId } : {}),
          name: event.tool?.name ?? 'tool',
          ...(event.tool?.title ? { title: event.tool.title } : {}),
          ...(event.tool?.kind ? { kind: event.tool.kind } : {}),
          ...(event.tool?.command ? { command: event.tool.command } : {}),
          ...(event.tool?.paths ? { paths: event.tool.paths } : {}),
          status: event.tool?.status ?? 'completed',
          ...(event.tool?.output !== undefined
            ? { outputPreview: previewOutput(event.tool.output) }
            : {}),
        });
      }
      continue;
    }
    if (event.type === 'turn.usage') {
      const turn = ensureTurn(event);
      if (event.usage) turn.usage = event.usage;
      continue;
    }
    if (event.type === 'turn.changes') {
      const turn = ensureTurn(event);
      if (event.changes) turn.changes = event.changes;
      continue;
    }
    if (event.type === 'turn.completed') {
      const turn = ensureTurn(event);
      turn.status = event.status ?? 'completed';
      turn.completedAt = event.at;
      if (event.usage) turn.usage = event.usage;
      continue;
    }
    if (event.type === 'error') {
      const turn = ensureTurn(event);
      if (event.text) turn.errors.push(event.text);
    }
  }

  for (const turn of turns) {
    if (turn.status === 'running' && turn.commandId) {
      const receipt = receiptByCommandId.get(turn.commandId);
      if (receipt?.state === 'completed') turn.status = 'completed';
      else if (receipt?.state === 'failed') {
        turn.status = receipt.outcome === 'interrupted' ? 'interrupted' : 'failed';
      }
    }
  }

  return turns;
}

/**
 * Evaluate whether a live conversation snapshot satisfies a `farmslot chat wait`
 * or `farmslot chat send --wait` condition. Returns `null` to keep waiting.
 */
export function evaluateChatWaitState(
  snapshot: Pick<
    NativeConversationSnapshot,
    'session' | 'events' | 'commands' | 'pendingRequests' | 'cursor'
  >,
  commandId?: string,
  slotByScope?: ReadonlyMap<string, string>,
): ChatWaitOutcome | null {
  const pendingRequests = summarizePendingRequests(snapshot.pendingRequests);
  const turns = projectChatTurns(snapshot.events, snapshot.commands);
  const targetTurn = commandId
    ? [...turns].reverse().find((turn) => turn.commandId === commandId)
    : turns.at(-1);
  const lastAssistantText = targetTurn?.assistantText?.trim() || undefined;
  const session = summarizeChatSession(snapshot.session, slotByScope);
  const receipt = commandId
    ? snapshot.commands.find((cmd) => cmd.commandId === commandId)
    : undefined;

  // When waiting for a specific commandId, check that command's own terminal evidence FIRST so a
  // subsequent queued turn's pending request never masks an already-finished command, and preserve
  // interrupted / failed outcomes accurately.
  if (commandId) {
    const completedEvent = snapshot.events.find(
      (event) => event.type === 'turn.completed' && event.commandId === commandId,
    );
    if (completedEvent) {
      const outcome: ChatWaitOutcome['outcome'] =
        completedEvent.status === 'failed'
          ? 'failed'
          : completedEvent.status === 'interrupted'
            ? 'interrupted'
            : receipt?.state === 'failed'
              ? receipt.outcome === 'interrupted'
                ? 'interrupted'
                : 'failed'
              : 'settled';
      return {
        outcome,
        session,
        commandId,
        ...(receipt ? { receipt } : {}),
        pendingRequests: [],
        ...(lastAssistantText ? { lastAssistantText } : {}),
        cursor: snapshot.cursor,
      };
    }
    if (receipt && (receipt.state === 'completed' || receipt.state === 'failed')) {
      const outcome: ChatWaitOutcome['outcome'] =
        receipt.state === 'completed'
          ? 'settled'
          : receipt.outcome === 'interrupted'
            ? 'interrupted'
            : 'failed';
      return {
        outcome,
        session,
        commandId,
        receipt,
        pendingRequests: [],
        ...(lastAssistantText ? { lastAssistantText } : {}),
        cursor: snapshot.cursor,
      };
    }
  }

  if (pendingRequests.length > 0) {
    return {
      outcome: 'blocked',
      session,
      ...(commandId ? { commandId } : {}),
      ...(receipt ? { receipt } : {}),
      pendingRequests,
      ...(lastAssistantText ? { lastAssistantText } : {}),
      cursor: snapshot.cursor,
    };
  }

  if (snapshot.session.state === 'failed') {
    return {
      outcome: 'failed',
      session,
      ...(commandId ? { commandId } : {}),
      ...(receipt ? { receipt } : {}),
      pendingRequests: [],
      ...(lastAssistantText ? { lastAssistantText } : {}),
      cursor: snapshot.cursor,
    };
  }

  if (snapshot.session.state === 'closed') {
    return {
      outcome: 'closed',
      session,
      ...(commandId ? { commandId } : {}),
      ...(receipt ? { receipt } : {}),
      pendingRequests: [],
      ...(lastAssistantText ? { lastAssistantText } : {}),
      cursor: snapshot.cursor,
    };
  }

  if (commandId) {
    return null;
  }

  // Generic wait (no specific commandId): settled when session is idle and no
  // command in the current generation is still pending/unknown/accepted.
  const hasInFlight = snapshot.commands.some(
    (cmd) =>
      cmd.generation === snapshot.session.generation &&
      (cmd.state === 'pending' || cmd.state === 'unknown' || cmd.state === 'accepted'),
  );
  if (snapshot.session.state === 'idle' && !hasInFlight) {
    const lastCompleted = [...snapshot.events]
      .reverse()
      .find((event) => event.type === 'turn.completed');
    const lastReceipt = [...snapshot.commands]
      .reverse()
      .find((cmd) => cmd.generation === snapshot.session.generation);
    const outcome: ChatWaitOutcome['outcome'] =
      lastCompleted?.status === 'failed' || lastReceipt?.state === 'failed'
        ? lastCompleted?.status === 'interrupted' || lastReceipt?.outcome === 'interrupted'
          ? 'interrupted'
          : 'failed'
        : lastCompleted?.status === 'interrupted'
          ? 'interrupted'
          : 'settled';
    return {
      outcome,
      session,
      ...(lastReceipt ? { commandId: lastReceipt.commandId, receipt: lastReceipt } : {}),
      pendingRequests: [],
      ...(lastAssistantText ? { lastAssistantText } : {}),
      cursor: snapshot.cursor,
    };
  }

  return null;
}

/**
 * Render assistant text containing ADR-073 `farmslot-card` fenced blocks into
 * compact, readable plain text for terminal surfaces.
 */
export function formatInteractiveCardsPlainText(text: string): string {
  if (!text.includes('farmslot-card')) return text;
  const segments = parseInteractiveCards(text);
  return segments
    .map((segment) => {
      if (segment.type === 'markdown') return segment.text;
      const card = segment.card;
      const header = `[Card: ${card.kind}] ${card.title}`;
      const lines = [header];
      if (card.detail) lines.push(`  ${card.detail}`);
      if (card.kind === 'choice' && 'questions' in card && Array.isArray(card.questions)) {
        for (const q of card.questions) {
          lines.push(`  ? ${q.prompt}`);
          for (const opt of q.options) {
            lines.push(`    - ${opt.label}${opt.description ? `: ${opt.description}` : ''}`);
          }
        }
      } else if (card.kind === 'confirm' && 'steps' in card && Array.isArray(card.steps)) {
        for (const step of card.steps) {
          lines.push(`  - ${step}`);
        }
      } else if (card.kind === 'dispatch' && 'task' in card) {
        lines.push(`  Task: ${card.task}`);
      } else if (card.kind === 'diff' && 'files' in card && Array.isArray(card.files)) {
        for (const f of card.files) {
          lines.push(`  ${f.path} (+${f.additions ?? 0}/-${f.deletions ?? 0})`);
        }
      }
      return lines.join('\n');
    })
    .join('\n')
    .trim();
}
