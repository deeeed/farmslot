// chat-model.ts — pure target resolution, turn projection, wait evaluation, and
// interactive-card compact formatting for `farmslot chat` CLI and Ink TUI.

import {
  type CopilotRuntimeSession,
  type CopilotRuntimeStatus,
  type NativeCommandReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionTool,
  type NativeTurnChanges,
  type NativeTurnUsage,
  parseInteractiveCards,
  resolveCommandCenterCardTarget,
  VISUAL_CARD_DEFAULT_HEIGHT,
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
  isCopilot?: true;
  copilotStatus?: CopilotRuntimeStatus;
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
  startedAt?: string;
  completedAt?: string;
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
  /** Gateway Co-Pilot runtime snapshot from `copilot.status`, when available. */
  copilot?: CopilotRuntimeSession;
  /** Allow resolving the reserved `copilot` target even while stopped (for history reads/rename). */
  allowStoppedCopilot?: boolean;
}

export function isActiveNativeSession(session: Pick<NativeSessionInfo, 'state'>): boolean {
  return session.state !== 'closed' && session.state !== 'failed';
}

export function isCopilotTargetAlias(target: string): boolean {
  return target.trim().toLowerCase() === 'copilot';
}

export function copilotExecutionNodeId(
  copilot: Pick<CopilotRuntimeSession, 'nativeSession'>,
): string {
  return copilot.nativeSession?.executionNodeId ?? 'local';
}

/**
 * True only when the gateway has confirmed Co-Pilot bootstrap and transitioned to `running`.
 * Interrupted `starting` or `reconnecting` states still require an explicit Start/reconnect
 * before user prompts may be sent.
 */
export function isCopilotRuntimeReady(copilot: Pick<CopilotRuntimeSession, 'status'>): boolean {
  return copilot.status === 'running';
}

export function canStartCopilotRuntime(copilot: Pick<CopilotRuntimeSession, 'status'>): boolean {
  return (
    copilot.status !== 'running' && copilot.status !== 'stopping' && copilot.status !== 'ambiguous'
  );
}

export function isCopilotStatusUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  if (code === 'METHOD_NOT_FOUND' || code === 'UNKNOWN_METHOD') {
    return true;
  }
  // Honor structured error codes: never fall back to legacy name lookup when the
  // gateway returned a different failure code whose message happens to contain generic text.
  if (code) return false;
  const message = err instanceof Error ? err.message : String(err);
  return /^unknown method:\s*copilot\.status$/i.test(message.trim());
}

export function isObservationChangedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  if (code === 'RESOURCE_OBSERVATION_CHANGED') return true;
  const message = err instanceof Error ? err.message : String(err);
  return /RESOURCE_OBSERVATION_CHANGED/i.test(message);
}

export function copilotStatusUnavailableError(err: unknown): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  const existing = err as { code?: string };
  return Object.assign(
    new Error(`Unable to verify Co-Pilot status from gateway: ${base.message}`),
    {
      code: 'CHAT_COPILOT_STATUS_UNAVAILABLE',
      userAction:
        'Retry once the gateway responds to `copilot.status`, or pass an explicit session UUID to target a standalone session.',
      ...(existing.code ? { details: { causeCode: existing.code } } : {}),
    },
  );
}

export function copilotEffectiveRunnerModel(
  copilot: Pick<CopilotRuntimeSession, 'runner' | 'model' | 'activeFallback'>,
): { runner: string; model?: string } {
  const runner = copilot.activeFallback?.runner ?? copilot.runner;
  const model = copilot.activeFallback?.model ?? copilot.model;
  return {
    runner,
    ...(model && model !== 'unknown' ? { model } : {}),
  };
}

export function matchesCopilotNativeSession(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  copilot: Pick<CopilotRuntimeSession, 'nativeSession'> | undefined,
): boolean {
  if (!copilot?.nativeSession?.sessionId) return false;
  return (
    session.id === copilot.nativeSession.sessionId &&
    session.executionNodeId === copilotExecutionNodeId(copilot)
  );
}

export function copilotStoppedError(
  copilot: CopilotRuntimeSession,
  options: { forRead?: boolean; allowStartFlag?: boolean } = {},
): Error {
  const { runner, model } = copilotEffectiveRunnerModel(copilot);
  const runnerLabel = model ? `${runner}/${model}` : runner;
  const hasHistory = Boolean(copilot.nativeSession?.sessionId);
  const reason = copilot.terminalReason ?? copilot.providerStatus?.reason;
  const reasonSuffix = reason ? ` (${reason})` : '';

  if (options.forRead && !hasHistory) {
    return Object.assign(
      new Error(
        `Co-Pilot has not been started yet (status: ${copilot.status}, ${runnerLabel})${reasonSuffix}.`,
      ),
      {
        code: 'CHAT_COPILOT_NOT_STARTED',
        userAction:
          copilot.status === 'ambiguous'
            ? 'Resolve the legacy Co-Pilot terminal session before starting native Co-Pilot.'
            : "Start Co-Pilot with `farmslot chat copilot --start` or `farmslot rpc copilot.start '{}'`.",
        details: {
          copilotStatus: copilot.status,
          runner,
          ...(model ? { model } : {}),
          safetyTier: copilot.safetyTier,
          hasHistory: false,
          ...(reason ? { terminalReason: reason } : {}),
        },
      },
    );
  }

  let userAction: string;
  if (copilot.status === 'ambiguous') {
    userAction =
      'Resolve the ambiguous legacy Co-Pilot tmux session before starting Co-Pilot via `copilot.start`.';
  } else if (copilot.status === 'stopping') {
    userAction = 'Wait for Co-Pilot to finish stopping, then run `farmslot chat copilot --start`.';
  } else {
    const startHints = options.allowStartFlag
      ? 'Start it with `farmslot chat copilot --start`, pass `--start` to `farmslot chat send copilot --start --message "..."`, or run `farmslot rpc copilot.start \'{}\'`.'
      : "Start it with `farmslot chat copilot --start` or `farmslot rpc copilot.start '{}'`.";
    const historyHint = hasHistory ? ' Read saved history with `farmslot chat read copilot`.' : '';
    userAction = `${startHints}${historyHint}`;
  }

  return Object.assign(
    new Error(`Co-Pilot is currently ${copilot.status} (${runnerLabel})${reasonSuffix}.`),
    {
      code: 'CHAT_COPILOT_STOPPED',
      userAction,
      details: {
        copilotStatus: copilot.status,
        runner,
        ...(model ? { model } : {}),
        safetyTier: copilot.safetyTier,
        hasHistory,
        ...(reason ? { terminalReason: reason } : {}),
      },
    },
  );
}

export function formatCopilotStartError(err: unknown, copilot?: CopilotRuntimeSession): Error {
  const base = err instanceof Error ? err : new Error(String(err));
  const existing = err as { code?: string; userAction?: string; details?: unknown };
  const message = base.message;
  const needsDangerousConfirm = /dangerous|typedPhrase|typed phrase|confirmation/i.test(message);

  if (needsDangerousConfirm) {
    const binding = copilot?.dangerousLaunch;
    const hint = binding
      ? `Explicit dangerous confirmation is required for ${binding.runner}/${binding.model} on ${binding.checkout} (${binding.branch}). Run \`farmslot rpc copilot.start\` with an explicit \`confirmation\` matching \`copilot.status\`'s \`dangerousLaunch\`, or start in sandboxed mode with \`farmslot rpc copilot.start '{"safetyTier":"sandboxed"}'\`.`
      : `Explicit dangerous confirmation is required. Inspect \`farmslot rpc copilot.status\` and call \`farmslot rpc copilot.start\` with explicit confirmation, or start sandboxed via \`farmslot rpc copilot.start '{"safetyTier":"sandboxed"}'\`.`;
    return Object.assign(new Error(`Unable to start Co-Pilot: ${message}`), {
      code: existing.code ?? 'CHAT_COPILOT_CONFIRMATION_REQUIRED',
      userAction: hint,
      ...(existing.details !== undefined ? { details: existing.details } : {}),
    });
  }

  return Object.assign(new Error(`Unable to start Co-Pilot: ${message}`), {
    code: existing.code ?? 'CHAT_COPILOT_START_FAILED',
    userAction:
      existing.userAction ??
      'Inspect Co-Pilot status with `farmslot rpc copilot.status` and retry `farmslot chat copilot --start`.',
    ...(existing.details !== undefined ? { details: existing.details } : {}),
  });
}

export function chatSessionScopeKey(executionNodeId: string | undefined, cwd: string): string {
  return `${executionNodeId ?? 'local'}:${cwd.replace(/\/+$/, '') || '/'}`;
}

function copilotStatusToNativeState(status: CopilotRuntimeStatus): NativeSessionInfo['state'] {
  if (status === 'running') return 'running';
  if (status === 'starting' || status === 'reconnecting') return 'starting';
  if (status === 'failed' || status === 'ambiguous') return 'failed';
  return 'closed';
}

export function summarizeChatSession(
  session: NativeSessionInfo,
  slotByScope?: ReadonlyMap<string, string>,
  copilot?: CopilotRuntimeSession,
): ChatSessionSummary {
  const slotId = slotByScope?.get(chatSessionScopeKey(session.executionNodeId, session.cwd));
  const isCopilot = matchesCopilotNativeSession(session, copilot);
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
    ...(isCopilot && copilot ? { isCopilot: true as const, copilotStatus: copilot.status } : {}),
  };
}

export function summarizeCopilotRuntime(
  copilot: CopilotRuntimeSession,
  matchedSession?: NativeSessionInfo,
  slotByScope?: ReadonlyMap<string, string>,
): ChatSessionSummary {
  if (matchedSession) {
    return {
      ...summarizeChatSession(matchedSession, slotByScope),
      isCopilot: true,
      copilotStatus: copilot.status,
    };
  }
  const executionNodeId = copilotExecutionNodeId(copilot);
  const cwd = copilot.checkout.path;
  const slotId = slotByScope?.get(chatSessionScopeKey(executionNodeId, cwd));
  const { runner, model } = copilotEffectiveRunnerModel(copilot);
  return {
    id: copilot.nativeSession?.sessionId ?? copilot.runtimeId,
    runner,
    ...(model ? { model } : {}),
    executionNodeId,
    cwd,
    status: copilotStatusToNativeState(copilot.status),
    ...(slotId ? { slotId } : {}),
    mode: 'default',
    approvalMode: copilot.safetyTier === 'dangerous' ? 'bypass' : 'ask',
    isCopilot: true,
    copilotStatus: copilot.status,
  };
}

export function buildChatSessionList(
  sessions: readonly NativeSessionInfo[],
  options: {
    all?: boolean;
    executionNodeId?: string;
    copilot?: CopilotRuntimeSession;
    slotByScope?: ReadonlyMap<string, string>;
  } = {},
): ChatSessionSummary[] {
  const includeCopilot =
    Boolean(options.copilot) &&
    (!options.executionNodeId ||
      copilotExecutionNodeId(options.copilot!) === options.executionNodeId);

  const matchedCopilot = includeCopilot
    ? sessions.find((session) => matchesCopilotNativeSession(session, options.copilot))
    : undefined;

  const copilotSummary = includeCopilot
    ? summarizeCopilotRuntime(options.copilot!, matchedCopilot, options.slotByScope)
    : undefined;

  const scoped = options.executionNodeId
    ? sessions.filter((session) => session.executionNodeId === options.executionNodeId)
    : sessions;

  const withoutCopilot = matchedCopilot
    ? scoped.filter(
        (session) =>
          !(
            session.id === matchedCopilot.id &&
            session.executionNodeId === matchedCopilot.executionNodeId
          ),
      )
    : scoped;

  const visible = options.all ? withoutCopilot : withoutCopilot.filter(isActiveNativeSession);
  const summaries = visible.map((session) => summarizeChatSession(session, options.slotByScope));
  return copilotSummary ? [copilotSummary, ...summaries] : summaries;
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
 * 0. Reserved `copilot` alias (case-insensitive) deterministically targets the gateway Co-Pilot
 *    runtime whenever exposed by the gateway (never hijacked by a manually named session).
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

  // 0. Reserved `copilot` alias resolves deterministically to the gateway Co-Pilot runtime.
  if (isCopilotTargetAlias(query) && options.copilot) {
    const copilotNode = copilotExecutionNodeId(options.copilot);
    if (options.executionNodeId && options.executionNodeId !== copilotNode) {
      throw Object.assign(
        new Error(
          `Co-Pilot runs on execution node '${copilotNode}', not '${options.executionNodeId}'.`,
        ),
        {
          code: 'CHAT_TARGET_NOT_FOUND',
          userAction: `Omit --node or pass --node ${copilotNode} to target Co-Pilot.`,
        },
      );
    }
    const unavailable = options.unavailableExecutionNodes ?? [];
    const copilotNodeUnavailable = unavailable.find((n) => n.executionNodeId === copilotNode);
    if (copilotNodeUnavailable) {
      throw Object.assign(
        new Error(
          `Cannot resolve Co-Pilot because execution node '${copilotNode}' is unavailable: ${copilotNodeUnavailable.message}.`,
        ),
        {
          code: 'CHAT_INVENTORY_INCOMPLETE',
          userAction: 'Inspect node availability with `farmslot chat list` and retry.',
          details: { target: query, unavailableExecutionNodes: unavailable },
        },
      );
    }
    const matched = sessions.find((session) =>
      matchesCopilotNativeSession(session, options.copilot),
    );
    if (isCopilotRuntimeReady(options.copilot) && matched && isActiveNativeSession(matched)) {
      return matched;
    }
    if (options.allowStoppedCopilot && matched) {
      return matched;
    }
    throw copilotStoppedError(options.copilot);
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
        startedAt: event.at,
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
        existing.completedAt = event.at;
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
          completedAt: event.at,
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
  copilot?: CopilotRuntimeSession,
): ChatWaitOutcome | null {
  const pendingRequests = summarizePendingRequests(snapshot.pendingRequests);
  const turns = projectChatTurns(snapshot.events, snapshot.commands);
  const targetTurn = commandId
    ? [...turns].reverse().find((turn) => turn.commandId === commandId)
    : turns.at(-1);
  const lastAssistantText = targetTurn?.assistantText?.trim() || undefined;
  const session = summarizeChatSession(snapshot.session, slotByScope, copilot);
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
      switch (card.kind) {
        case 'choice':
          for (const q of card.questions) {
            lines.push(`  ? ${q.prompt}`);
            for (const opt of q.options) {
              lines.push(`    - ${opt.label}${opt.description ? `: ${opt.description}` : ''}`);
            }
          }
          break;
        case 'confirm':
          if (card.severity) lines.push(`  Severity: ${card.severity}`);
          for (const step of card.steps ?? []) {
            lines.push(`  - ${step}`);
          }
          break;
        case 'dispatch': {
          const meta = [
            card.project ? `Project: ${card.project}` : '',
            card.flow ? `Flow: ${card.flow}` : '',
            card.slot ? `Slot: ${card.slot}` : card.machine ? `Machine: ${card.machine}` : '',
            card.runner
              ? `Runner: ${card.model ? `${card.runner}/${card.model}` : card.runner}`
              : '',
          ].filter(Boolean);
          if (card.task) lines.push(`  Task: ${card.task}`);
          if (meta.length > 0) lines.push(`  ${meta.join(' · ')}`);
          break;
        }
        case 'review-gate': {
          const meta = [
            `Run: ${card.runId}`,
            ...(card.ticket ? [`Ticket: ${card.ticket}`] : []),
            ...(card.statusBadge ? [`Status: ${card.statusBadge}`] : []),
            ...(card.costLabel ? [`Cost: ${card.costLabel}`] : []),
          ];
          lines.push(`  ${meta.join(' · ')}`);
          for (const claim of card.claims ?? []) {
            lines.push(`  [${claim.verdict}] ${claim.label}`);
          }
          if (card.actions.length > 0) {
            lines.push(
              `  Actions: ${card.actions.map((a, idx) => `[${idx + 1}] ${a.label}`).join(' · ')}`,
            );
          }
          break;
        }
        case 'diff':
          lines.push(
            `  Summary: ${card.summary.filesChanged} file${card.summary.filesChanged === 1 ? '' : 's'} (+${card.summary.additions}/-${card.summary.deletions})`,
          );
          for (const f of card.files) {
            lines.push(`  ${f.path} (+${f.additions ?? 0}/-${f.deletions ?? 0})`);
          }
          break;
        case 'visual': {
          if (card.summary) lines.push(`  ${card.summary}`);
          const height = card.height ?? VISUAL_CARD_DEFAULT_HEIGHT;
          const kb = (Buffer.byteLength(card.html, 'utf8') / 1024).toFixed(1);
          lines.push(`  Visual HTML (${height}px, ${kb} KB) — open in browser via /open`);
          break;
        }
        case 'media':
          for (const item of card.items) {
            const caption = item.caption ? ` — ${item.caption}` : '';
            lines.push(
              `  [${item.kind}] ${item.label}${caption} (${item.runId}/${item.artifactPath})`,
            );
          }
          break;
        case 'navigate':
          for (const link of card.links) {
            const route = resolveCommandCenterCardTarget(link.target);
            const desc = link.description ? ` — ${link.description}` : '';
            lines.push(`  -> ${link.label} (${route})${desc}`);
          }
          break;
      }
      return lines.join('\n');
    })
    .join('\n')
    .trim();
}
