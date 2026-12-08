// chat.ts — `farmslot chat` interactive TUI and structured native session driver (ADR-074).
// All state lives in the gateway; exiting the terminal client never stops a runner session.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

import type { Command } from 'commander';

import {
  type CopilotRuntimeSession,
  type CopilotStartResult,
  type CopilotStatusResult,
  Events,
  Methods,
  type NativeApprovalMode,
  type NativeSessionCatalogResult,
  type NativeSessionCreateParams,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionReadResult,
  type NativeSessionRenameResult,
  type NativeSessionSendResult,
  type NativeSessionSubscribeResult,
  type NativeSessionTargetParams,
  normalizeNativeSessionName,
} from '@farmslot/protocol';
import {
  createNativeConversationCache,
  type ResourceCacheConnection,
} from '@farmslot/protocol/client-cache';

import { bold, cyan, dim, green, magenta, red, yellow } from '../colors.js';
import { type CommandContext, resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayClient, GatewayConnection } from '../gateway-client.js';
import type { OutputContext } from '../output.js';
import { TableRenderer } from '../table.js';

import {
  buildChatSessionList,
  type ChatPendingRequestSummary,
  chatSessionScopeKey,
  type ChatSessionSummary,
  type ChatTurnSummary,
  type ChatWaitOutcome,
  copilotExecutionNodeId,
  copilotStatusUnavailableError,
  copilotStoppedError,
  describeSendReceipt,
  evaluateChatWaitState,
  formatCopilotStartError,
  formatInteractiveCardsPlainText,
  isActiveNativeSession,
  isCopilotRuntimeReady,
  isCopilotStatusUnsupportedError,
  isCopilotTargetAlias,
  isObservationChangedError,
  matchesCopilotNativeSession,
  projectChatTurns,
  resolveChatTarget,
  sanitizeTerminalText,
  summarizeChatSession,
  summarizePendingRequests,
} from './chat-model.js';

const DEFAULT_WAIT_TIMEOUT_SEC = 300;
const DEFAULT_READ_LAST_TURNS = 10;
const MAX_READ_PAGES = 2000;

function writeLine(output: OutputContext, text: string): void {
  output.write(`${text}\n`);
}

export function parsePositiveIntOption(
  raw: string | undefined,
  name: string,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw Object.assign(new Error(`${name} must be a positive integer.`), {
      code: 'INVALID_PARAMS',
      userAction: `Pass a positive integer for ${name} (for example, ${name} ${fallback}).`,
    });
  }
  return parsed;
}

export function resolveMessageInput(options: { message?: string; messageFile?: string }): string {
  const hasMessage = options.message !== undefined;
  const hasFile = options.messageFile !== undefined;
  if (hasMessage === hasFile) {
    throw Object.assign(new Error('Supply exactly one of --message or --message-file.'), {
      code: 'INVALID_PARAMS',
      userAction: 'Pass --message "<text>" or --message-file <path>.',
    });
  }
  let text: string;
  if (hasFile) {
    const filePath = options.messageFile!;
    try {
      text = filePath === '-' ? readFileSync(0, 'utf8') : readFileSync(filePath, 'utf8');
    } catch (err) {
      throw Object.assign(
        new Error(
          `Failed to read --message-file '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
        ),
        {
          code: 'INVALID_PARAMS',
          userAction: 'Check that the message file exists and is readable.',
        },
      );
    }
  } else {
    text = options.message!;
  }
  if (!text.trim()) {
    throw Object.assign(new Error('Message text must not be empty.'), {
      code: 'INVALID_PARAMS',
      userAction: 'Provide non-empty text via --message or --message-file.',
    });
  }
  return text;
}

async function loadSlotScopeMap(client: Pick<GatewayClient, 'call'>): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const catalog = await client.call<NativeSessionCatalogResult>(
      Methods.NATIVE_SESSION_CATALOG,
      {},
    );
    for (const ctx of catalog.contexts ?? []) {
      if (ctx.slotId) {
        map.set(chatSessionScopeKey(ctx.executionNodeId, ctx.cwd), ctx.slotId);
      }
    }
  } catch {
    // Best-effort slot enrichment; never blocks chat operations if catalog is unavailable.
  }
  return map;
}

async function fetchSessions(
  client: Pick<GatewayClient, 'call'>,
  executionNodeId?: string,
): Promise<NativeSessionListResult> {
  return client.call<NativeSessionListResult>(
    Methods.NATIVE_SESSION_LIST,
    executionNodeId ? { executionNodeId } : {},
  );
}

export type CopilotRuntimeLookupResult =
  | { kind: 'ok'; session: CopilotRuntimeSession }
  | { kind: 'unsupported' }
  | { kind: 'error'; error: Error };

/**
 * Query `copilot.status`, distinguishing unsupported gateways from transient/real errors
 * and retrying once on transient `RESOURCE_OBSERVATION_CHANGED` checkout churn.
 */
export async function fetchCopilotRuntimeResult(
  client: Pick<GatewayClient, 'call'>,
): Promise<CopilotRuntimeLookupResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await client.call<CopilotStatusResult>(Methods.COPILOT_STATUS, {});
      if (result?.session) return { kind: 'ok', session: result.session };
      return { kind: 'unsupported' };
    } catch (err) {
      if (isCopilotStatusUnsupportedError(err)) return { kind: 'unsupported' };
      if (attempt === 0 && isObservationChangedError(err)) continue;
      return { kind: 'error', error: err instanceof Error ? err : new Error(String(err)) };
    }
  }
  return { kind: 'error', error: new Error('copilot.status failed') };
}

/**
 * Best-effort `copilot.status` lookup for list/picker enrichment. Intentionally scoped
 * to list/picker and explicit `copilot` alias commands (ordinary standalone-target commands
 * skip it so they never pay for gateway checkout/workload inspection).
 */
export async function fetchCopilotRuntime(
  client: Pick<GatewayClient, 'call'>,
): Promise<CopilotRuntimeSession | undefined> {
  const result = await fetchCopilotRuntimeResult(client);
  return result.kind === 'ok' ? result.session : undefined;
}

/**
 * Fail-closed `copilot.status` lookup when the user explicitly targets the reserved `copilot`
 * alias: falls back to legacy name lookup ONLY when the gateway definitively lacks the RPC,
 * and surfaces timeouts / transient errors instead of routing to a standalone session named `copilot`.
 */
async function resolveCopilotForAlias(
  client: Pick<GatewayClient, 'call'>,
): Promise<CopilotRuntimeSession | undefined> {
  const result = await fetchCopilotRuntimeResult(client);
  if (result.kind === 'ok') return result.session;
  if (result.kind === 'unsupported') return undefined;
  throw copilotStatusUnavailableError(result.error);
}

/**
 * Start or reconnect Co-Pilot using the gateway's safe default contract (`copilot.start({})`):
 * preserves an already-approved matching dangerous launch when valid, otherwise launches sandboxed,
 * and never fabricates or bypasses a dangerous typed-phrase confirmation.
 */
export async function startCopilotSession(
  client: Pick<GatewayClient, 'call'>,
  copilot?: CopilotRuntimeSession,
): Promise<{ session: NativeSessionInfo; copilot: CopilotRuntimeSession }> {
  let result: CopilotStartResult;
  try {
    result = await client.call<CopilotStartResult>(Methods.COPILOT_START, {});
  } catch (err) {
    throw formatCopilotStartError(err, copilot);
  }
  if (!result.nativeSession) {
    throw formatCopilotStartError(
      new Error(
        result.session.terminalReason ??
          'Gateway did not return a Farmslot Chat session for Co-Pilot after start.',
      ),
      result.session,
    );
  }
  return { session: result.nativeSession, copilot: result.session };
}

function assertCopilotNodeMatch(copilot: CopilotRuntimeSession, node: string | undefined): void {
  const copilotNode = copilotExecutionNodeId(copilot);
  if (node && node !== copilotNode) {
    throw Object.assign(
      new Error(`Co-Pilot runs on execution node '${copilotNode}', not '${node}'.`),
      {
        code: 'CHAT_TARGET_NOT_FOUND',
        userAction: `Omit --node or pass --node ${copilotNode} to target Co-Pilot.`,
      },
    );
  }
}

export async function listChatSessions(
  client: Pick<GatewayClient, 'call'>,
  options: { all?: boolean; node?: string } = {},
): Promise<{
  sessions: ChatSessionSummary[];
  unavailableExecutionNodes?: NativeSessionListResult['unavailableExecutionNodes'];
}> {
  const [inventory, slotMap, copilot] = await Promise.all([
    fetchSessions(client, options.node),
    loadSlotScopeMap(client),
    fetchCopilotRuntime(client),
  ]);
  return {
    sessions: buildChatSessionList(inventory.sessions, {
      all: options.all,
      executionNodeId: options.node,
      copilot,
      slotByScope: slotMap,
    }),
    ...(inventory.unavailableExecutionNodes?.length
      ? { unavailableExecutionNodes: inventory.unavailableExecutionNodes }
      : {}),
  };
}

export async function createChatSession(
  client: Pick<GatewayClient, 'call'>,
  options: {
    name?: string;
    node?: string;
    cwd?: string;
    runner?: string;
    model?: string;
    effort?: string;
    mode?: string;
    approvalMode?: string;
  },
): Promise<{ session: NativeSessionInfo; summary: ChatSessionSummary }> {
  let normalizedName: string | undefined;
  if (options.name !== undefined) {
    const parsed = normalizeNativeSessionName(options.name);
    if (!parsed.ok) {
      throw Object.assign(new Error(parsed.error), {
        code: 'INVALID_PARAMS',
        userAction:
          'Choose a single-line session name up to 80 characters with no control characters.',
      });
    }
    normalizedName = parsed.name;
  }
  if (options.mode !== undefined && options.mode !== 'default' && options.mode !== 'plan') {
    throw Object.assign(
      new Error(`Invalid --mode '${options.mode}'. Expected 'default' or 'plan'.`),
      {
        code: 'INVALID_PARAMS',
        userAction: 'Pass --mode default or --mode plan.',
      },
    );
  }
  if (
    options.approvalMode !== undefined &&
    options.approvalMode !== 'ask' &&
    options.approvalMode !== 'bypass'
  ) {
    throw Object.assign(
      new Error(`Invalid --approval-mode '${options.approvalMode}'. Expected 'ask' or 'bypass'.`),
      {
        code: 'INVALID_PARAMS',
        userAction: 'Pass --approval-mode ask or --approval-mode bypass.',
      },
    );
  }

  let runner = options.runner?.trim();
  const slotMap = new Map<string, string>();
  try {
    const catalog = await client.call<NativeSessionCatalogResult>(
      Methods.NATIVE_SESSION_CATALOG,
      {},
    );
    for (const ctx of catalog.contexts ?? []) {
      if (ctx.slotId) {
        slotMap.set(chatSessionScopeKey(ctx.executionNodeId, ctx.cwd), ctx.slotId);
      }
    }
    if (!runner) {
      runner = catalog.runners[0]?.runner;
    }
  } catch {
    // Fall back cleanly if catalog cannot be read.
  }
  if (!runner) runner = 'claude';

  const params: NativeSessionCreateParams = {
    runner,
    cwd: options.cwd ? resolvePath(options.cwd) : process.cwd(),
    ...(options.node ? { executionNodeId: options.node } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.mode ? { mode: options.mode as 'default' | 'plan' } : {}),
    ...(options.approvalMode ? { approvalMode: options.approvalMode as NativeApprovalMode } : {}),
    ...(normalizedName ? { name: normalizedName } : {}),
  };

  const created = await client.call<{ session: NativeSessionInfo }>(
    Methods.NATIVE_SESSION_CREATE,
    params,
  );
  return {
    session: created.session,
    summary: summarizeChatSession(created.session, slotMap),
  };
}

export async function renameChatSession(
  client: Pick<GatewayClient, 'call'>,
  target: string,
  name: string | null,
  options: { node?: string } = {},
): Promise<{ session: ChatSessionSummary }> {
  const parsed = normalizeNativeSessionName(name);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error), {
      code: 'INVALID_PARAMS',
      userAction: 'Pass a single-line name (max 80 chars) or --clear to remove the custom name.',
    });
  }
  const [inventory, slotMap, copilot] = await Promise.all([
    fetchSessions(client, options.node),
    loadSlotScopeMap(client),
    isCopilotTargetAlias(target) ? resolveCopilotForAlias(client) : Promise.resolve(undefined),
  ]);
  const resolved = resolveChatTarget(inventory.sessions, target, {
    executionNodeId: options.node,
    unavailableExecutionNodes: inventory.unavailableExecutionNodes,
    copilot,
    allowStoppedCopilot: true,
  });
  const result = await client.call<NativeSessionRenameResult>(Methods.NATIVE_SESSION_RENAME, {
    sessionId: resolved.id,
    executionNodeId: resolved.executionNodeId,
    name: parsed.name ?? null,
  });
  return { session: summarizeChatSession(result.session, slotMap, copilot) };
}

export async function readChatSession(
  client: Pick<GatewayClient, 'call'>,
  target: string,
  options: { last?: number; node?: string } = {},
): Promise<{
  session: ChatSessionSummary;
  turns: ChatTurnSummary[];
  totalTurns: number;
  pendingRequests: ChatPendingRequestSummary[];
  cursor: number;
  incomplete?: boolean;
}> {
  const [inventory, slotMap, copilot] = await Promise.all([
    fetchSessions(client, options.node),
    loadSlotScopeMap(client),
    isCopilotTargetAlias(target) ? resolveCopilotForAlias(client) : Promise.resolve(undefined),
  ]);
  let targetRef: { sessionId: string; executionNodeId: string };
  if (isCopilotTargetAlias(target) && copilot) {
    assertCopilotNodeMatch(copilot, options.node);
    const copilotNode = copilotExecutionNodeId(copilot);
    const unavailable = inventory.unavailableExecutionNodes?.find(
      (n) => n.executionNodeId === copilotNode,
    );
    if (unavailable) {
      throw Object.assign(
        new Error(
          `Cannot read Co-Pilot because execution node '${copilotNode}' is unavailable: ${unavailable.message}.`,
        ),
        {
          code: 'CHAT_INVENTORY_INCOMPLETE',
          userAction: 'Inspect node availability with `farmslot chat list` and retry.',
        },
      );
    }
    if (!copilot.nativeSession?.sessionId) {
      throw copilotStoppedError(copilot, { forRead: true });
    }
    targetRef = {
      sessionId: copilot.nativeSession.sessionId,
      executionNodeId: copilotNode,
    };
  } else {
    const resolved = resolveChatTarget(inventory.sessions, target, {
      executionNodeId: options.node,
      unavailableExecutionNodes: inventory.unavailableExecutionNodes,
      copilot,
    });
    targetRef = { sessionId: resolved.id, executionNodeId: resolved.executionNodeId };
  }
  const allEvents: NativeSessionEvent[] = [];
  let after: number | undefined;
  let latestPage: NativeSessionReadResult | undefined;
  for (let pageIndex = 0; pageIndex < MAX_READ_PAGES; pageIndex++) {
    const page = await client.call<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, {
      sessionId: targetRef.sessionId,
      executionNodeId: targetRef.executionNodeId,
      ...(after !== undefined ? { after } : {}),
      limit: 500,
    });
    latestPage = page;
    allEvents.push(...page.events);
    if (!page.hasMore || page.events.length === 0 || page.cursor === after) break;
    after = page.cursor;
  }
  if (!latestPage) {
    throw new Error(`Unable to read session ${targetRef.sessionId}`);
  }
  const allTurns = projectChatTurns(allEvents, latestPage.commands);
  const last = options.last ?? DEFAULT_READ_LAST_TURNS;
  const turns = allTurns.slice(-last);
  return {
    session: summarizeChatSession(latestPage.session, slotMap, copilot),
    turns,
    totalTurns: allTurns.length,
    pendingRequests: summarizePendingRequests(latestPage.pendingRequests),
    cursor: latestPage.cursor,
    ...(latestPage.hasMore ? { incomplete: true } : {}),
  };
}

/**
 * Event-driven turn wait over `native.conversation.subscribe` + `createNativeConversationCache`.
 * Never busy-polls. Cleanly unsubscribes and closes the connection on settlement, abort, or timeout.
 */
export async function waitForChatTurn(
  client: Pick<GatewayClient, 'connect'>,
  target: NativeSessionTargetParams,
  options: {
    commandId?: string;
    timeoutSec?: number;
    signal?: AbortSignal;
    slotByScope?: ReadonlyMap<string, string>;
    copilot?: CopilotRuntimeSession;
  } = {},
): Promise<ChatWaitOutcome> {
  const timeoutMs = (options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC) * 1000;
  if (options.signal?.aborted) {
    throw Object.assign(new Error('Wait cancelled.'), {
      code: 'CHAT_WAIT_CANCELLED',
      userAction: `Check session status with \`farmslot chat read ${target.sessionId}\`.`,
    });
  }
  const abortController = new AbortController();
  const onExternalAbort = () => abortController.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let pinnedCommandId = options.commandId;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, timeoutMs);

  let socket: GatewayConnection | undefined;
  let onDelta: ((payload: NativeSessionDeltaPayload) => void) | undefined;
  let outcome: ChatWaitOutcome | undefined;
  let lastError: Error | undefined;
  let wake: (() => void) | undefined;
  const closing = new Set<Promise<unknown>>();
  let serial = 0;
  let state: ResourceCacheConnection = {
    id: 0,
    connected: false,
    authMode: 'token',
    scope: { gatewayUrl: 'cli' },
    capabilities: {
      httpBearerAuth: true,
      voiceInstructionFormatting: true,
      conversationStreaming: 1,
    },
  };

  const controller = createNativeConversationCache(
    {
      async subscribe(subTarget) {
        if (!socket) throw new Error('Gateway connection closed');
        return socket.call<NativeSessionSubscribeResult>(
          Methods.NATIVE_SESSION_SUBSCRIBE,
          subTarget,
        );
      },
      unsubscribe(subscriptionId) {
        if (!socket || !state.connected) return Promise.resolve();
        const pending = socket.call(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId });
        closing.add(pending);
        void pending.then(
          () => closing.delete(pending),
          () => closing.delete(pending),
        );
        return pending;
      },
      onDelta(listener) {
        onDelta = listener;
        return () => {
          onDelta = undefined;
        };
      },
    },
    { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
    () => state,
  );

  const stopObserve = controller.api.observe(target, (observation) => {
    if (outcome || lastError) return;
    if (observation.data) {
      if (!pinnedCommandId) {
        const activeCmd = observation.data.commands.find(
          (cmd) =>
            cmd.generation === observation.data!.session.generation &&
            (cmd.state === 'pending' || cmd.state === 'unknown' || cmd.state === 'accepted'),
        );
        if (activeCmd) pinnedCommandId = activeCmd.commandId;
      }
      const evaluated = evaluateChatWaitState(
        observation.data,
        pinnedCommandId,
        options.slotByScope,
        options.copilot,
      );
      if (evaluated) {
        outcome = evaluated;
        wake?.();
        return;
      }
    }
    if (
      observation.status === 'error' ||
      observation.status === 'unsupported' ||
      (observation.error && observation.status !== 'ready')
    ) {
      lastError = new Error(observation.error?.message ?? 'Farmslot Chat conversation unavailable');
      wake?.();
    }
  });

  try {
    while (!abortController.signal.aborted && !outcome && !lastError) {
      socket = await client.connect(abortController.signal);
      const ended = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const stopEvent = socket.onEvent((frame) => {
        if (frame.event !== Events.NATIVE_SESSION_DELTA) return;
        onDelta?.(frame.payload as NativeSessionDeltaPayload);
      });
      const stopClose = socket.onClose(() => {
        state = { ...state, connected: false };
        controller.connectionChanged(false);
        wake?.();
      });
      const onAbort = () => wake?.();
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      state = { ...state, id: ++serial, connected: true };
      controller.connectionChanged(false);
      if (!abortController.signal.aborted && !outcome && !lastError) {
        await ended;
      }
      stopEvent();
      stopClose();
      abortController.signal.removeEventListener('abort', onAbort);
      if (abortController.signal.aborted || outcome || lastError || state.connected) break;
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
    stopObserve();
    await Promise.allSettled([...closing]);
    await controller.dispose(false);
    socket?.close();
  }

  if (outcome) return outcome;
  if (lastError) throw lastError;
  if (timedOut) {
    throw Object.assign(
      new Error(
        `Timed out after ${options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC}s waiting for session ${target.sessionId} to settle.`,
      ),
      {
        code: 'CHAT_WAIT_TIMEOUT',
        userAction: `Increase --timeout or inspect current state with \`farmslot chat read ${target.sessionId}\`.`,
      },
    );
  }
  throw Object.assign(new Error('Wait cancelled.'), {
    code: 'CHAT_WAIT_CANCELLED',
    userAction: `Check session status with \`farmslot chat read ${target.sessionId}\`.`,
  });
}

export async function sendChatMessage(
  client: Pick<GatewayClient, 'call' | 'connect'>,
  target: string,
  text: string,
  options: {
    delivery?: 'steer';
    wait?: boolean;
    timeoutSec?: number;
    node?: string;
    start?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<{
  session: ChatSessionSummary;
  commandId: string;
  receipt: NativeSessionSendResult;
  wait?: ChatWaitOutcome;
}> {
  const [inventory, slotMap, fetchedCopilot] = await Promise.all([
    fetchSessions(client, options.node),
    loadSlotScopeMap(client),
    isCopilotTargetAlias(target) ? resolveCopilotForAlias(client) : Promise.resolve(undefined),
  ]);
  let activeCopilot = fetchedCopilot;
  let resolved: NativeSessionInfo;
  if (isCopilotTargetAlias(target) && activeCopilot) {
    assertCopilotNodeMatch(activeCopilot, options.node);
    const copilotNode = copilotExecutionNodeId(activeCopilot);
    const unavailable = inventory.unavailableExecutionNodes?.find(
      (n) => n.executionNodeId === copilotNode,
    );
    if (unavailable) {
      throw Object.assign(
        new Error(
          `Cannot target Co-Pilot because execution node '${copilotNode}' is unavailable: ${unavailable.message}.`,
        ),
        {
          code: 'CHAT_INVENTORY_INCOMPLETE',
          userAction: 'Inspect node availability with `farmslot chat list` and retry.',
        },
      );
    }
    const matched = inventory.sessions.find((s) => matchesCopilotNativeSession(s, activeCopilot));
    if (isCopilotRuntimeReady(activeCopilot) && matched && isActiveNativeSession(matched)) {
      resolved = matched;
    } else if (options.start && !options.delivery) {
      if (options.signal?.aborted) {
        throw Object.assign(new Error('Send cancelled before starting Co-Pilot.'), {
          code: 'CHAT_SEND_CANCELLED',
          userAction: 'No prompt was submitted. Re-run the command when ready.',
        });
      }
      const started = await startCopilotSession(client, activeCopilot);
      resolved = started.session;
      activeCopilot = started.copilot;
    } else {
      throw copilotStoppedError(activeCopilot, { allowStartFlag: !options.delivery });
    }
  } else {
    resolved = resolveChatTarget(inventory.sessions, target, {
      executionNodeId: options.node,
      unavailableExecutionNodes: inventory.unavailableExecutionNodes,
      copilot: activeCopilot,
    });
  }
  if (options.signal?.aborted) {
    throw Object.assign(new Error('Send cancelled before submitting prompt to gateway.'), {
      code: 'CHAT_SEND_CANCELLED',
      userAction: 'No prompt was submitted. Re-run the command when ready.',
    });
  }
  const commandId = randomUUID();
  const summary = summarizeChatSession(resolved, slotMap, activeCopilot);
  let receipt: NativeSessionSendResult;
  try {
    receipt = await client.call<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
      sessionId: resolved.id,
      executionNodeId: resolved.executionNodeId,
      commandId,
      text,
      ...(options.delivery ? { delivery: options.delivery } : {}),
    });
  } catch (err) {
    // Preserve the generated commandId when send acknowledgement is lost or uncertain so
    // callers can inspect its status before deciding whether to resend.
    const base = err instanceof Error ? err : new Error(String(err));
    const existing = err as { code?: string; userAction?: string };
    throw Object.assign(new Error(`${base.message} (commandId: ${commandId})`), {
      code: existing.code ?? 'CHAT_SEND_UNCERTAIN',
      userAction:
        existing.userAction ??
        `Check whether command ${commandId} was received via \`farmslot chat read ${resolved.id}\` before resending.`,
      details: { session: summary, commandId },
    });
  }
  if (!options.wait) {
    return { session: summary, commandId, receipt };
  }
  try {
    const wait = await waitForChatTurn(
      client,
      { sessionId: resolved.id, executionNodeId: resolved.executionNodeId },
      {
        commandId,
        timeoutSec: options.timeoutSec,
        signal: options.signal,
        slotByScope: slotMap,
        copilot: activeCopilot,
      },
    );
    return { session: wait.session, commandId, receipt, wait };
  } catch (err) {
    // Never discard the already-committed send receipt when waiting fails or times out.
    const base = err instanceof Error ? err : new Error(String(err));
    const existing = err as { code?: string; userAction?: string; details?: unknown };
    throw Object.assign(
      new Error(
        `${base.message} (prompt was already ${describeSendReceipt(receipt)} with commandId ${commandId})`,
      ),
      {
        code: existing.code ?? 'CHAT_WAIT_FAILED',
        userAction:
          existing.userAction ??
          `Inspect or continue waiting for command ${commandId} with \`farmslot chat wait ${resolved.id}\` or \`farmslot chat read ${resolved.id}\` without resending.`,
        details: {
          session: summary,
          commandId,
          receipt,
          waitError: base.message,
        },
      },
    );
  }
}

function colorSessionStatus(status: NativeSessionInfo['state']): string {
  if (status === 'idle') return green(status);
  if (status === 'running' || status === 'starting') return cyan(status);
  if (status === 'waiting') return yellow(status);
  if (status === 'failed') return red(status);
  return dim(status);
}

function formatSessionStatusCell(s: ChatSessionSummary): { plain: string; styled: string } {
  if (s.isCopilot && s.copilotStatus) {
    const plain =
      s.copilotStatus === 'running' && s.status === 'waiting'
        ? 'copilot · waiting'
        : `copilot · ${s.copilotStatus}`;
    const styled =
      s.copilotStatus === 'running'
        ? s.status === 'waiting'
          ? yellow(plain)
          : green(plain)
        : s.copilotStatus === 'starting' || s.copilotStatus === 'reconnecting'
          ? cyan(plain)
          : s.copilotStatus === 'failed' || s.copilotStatus === 'ambiguous'
            ? red(plain)
            : yellow(plain);
    return { plain, styled };
  }
  return { plain: s.status, styled: colorSessionStatus(s.status) };
}

export function renderSessionTable(sessions: ChatSessionSummary[]): string {
  if (sessions.length === 0) return dim('No Farmslot Chat sessions found.');
  const table = new TableRenderer();
  table
    .addColumn('NAME')
    .addColumn('ID')
    .addColumn('STATUS')
    .addColumn('RUNNER')
    .addColumn('MODEL', { shrinkable: true, minWidth: 10 })
    .addColumn('NODE')
    .addColumn('SLOT')
    .addColumn('CWD', { shrinkable: true, minWidth: 16 });
  for (const s of sessions) {
    const displayName = s.isCopilot
      ? s.name && s.name.toLowerCase() !== 'copilot'
        ? `[copilot] ${s.name}`
        : 'copilot'
      : (s.name ?? '-');
    const displayId = s.isCopilot && s.id === 'gateway-copilot' ? '-' : s.id.slice(0, 8);
    const statusCell = formatSessionStatusCell(s);
    const plain = [
      displayName,
      displayId,
      statusCell.plain,
      s.runner,
      s.model ?? '-',
      s.executionNodeId,
      s.slotId ?? '-',
      s.cwd,
    ];
    table.addRow(plain, [
      s.isCopilot ? bold(magenta(displayName)) : s.name ? bold(cyan(s.name)) : dim('-'),
      dim(displayId),
      statusCell.styled,
      plain[3],
      plain[4],
      plain[5],
      s.slotId ? cyan(s.slotId) : dim('-'),
      plain[7],
    ]);
  }
  return table.render();
}

function renderReadTranscript(result: {
  session: ChatSessionSummary;
  turns: ChatTurnSummary[];
  totalTurns: number;
  pendingRequests: ChatPendingRequestSummary[];
  incomplete?: boolean;
}): string {
  const s = result.session;
  const titleLabel = s.isCopilot
    ? s.name && s.name.toLowerCase() !== 'copilot'
      ? `[copilot] ${s.name}`
      : 'copilot'
    : (s.name ?? s.id.slice(0, 8));
  const statusCell = formatSessionStatusCell(s);
  const header = `${bold(s.isCopilot ? magenta(titleLabel) : titleLabel)} · ${s.runner}${s.model ? ` (${s.model})` : ''} · ${statusCell.styled} · ${dim(s.executionNodeId)}`;
  const lines: string[] = [header, dim(s.cwd), ''];
  if (result.incomplete) {
    lines.push(
      yellow(
        'Warning: journal exceeded page cap; newer events exist beyond this snapshot. Use `farmslot rpc native.session.read` with an explicit cursor.',
      ),
    );
  }
  if (result.turns.length === 0) {
    lines.push(dim('No turns recorded yet.'));
  } else {
    if (result.totalTurns > result.turns.length) {
      lines.push(dim(`Showing last ${result.turns.length} of ${result.totalTurns} turns:`));
    }
    for (const turn of result.turns) {
      if (turn.userText) {
        lines.push(`${bold(cyan('You:'))} ${sanitizeTerminalText(turn.userText)}`);
      }
      for (const tool of turn.tools) {
        const label = sanitizeTerminalText(tool.title ?? tool.command ?? tool.name);
        lines.push(
          `  ${dim(`[${sanitizeTerminalText(tool.name)}:${sanitizeTerminalText(tool.status)}]`)} ${label}`,
        );
      }
      if (turn.assistantText.trim()) {
        lines.push(
          `${bold(green(`${s.runner}:`))} ${sanitizeTerminalText(formatInteractiveCardsPlainText(turn.assistantText.trim()))}`,
        );
      }
      for (const err of turn.errors) {
        lines.push(`  ${red(`error: ${sanitizeTerminalText(err)}`)}`);
      }
      lines.push('');
    }
  }
  if (result.pendingRequests.length > 0) {
    lines.push(yellow(`Pending requests (${result.pendingRequests.length}):`));
    for (const req of result.pendingRequests) {
      lines.push(`  [${req.type}] ${req.requestId}: ${sanitizeTerminalText(req.title)}`);
      if (req.detail) lines.push(`    ${dim(sanitizeTerminalText(req.detail))}`);
    }
  }
  return lines.join('\n').trimEnd();
}

async function launchChatTui(
  ctx: CommandContext,
  initialTarget: string | undefined,
  options: { node?: string; start?: boolean; initialSession?: NativeSessionInfo } = {},
): Promise<void> {
  const notifyTty = process.stderr.isTTY ?? false;
  if (notifyTty) process.stderr.write(`connecting to ${ctx.target.url}…`);
  let connection: GatewayConnection;
  try {
    connection = await ctx.client.connect();
  } finally {
    if (notifyTty) process.stderr.write('\r\x1b[K');
  }
  try {
    let initialSession = options.initialSession;
    let initialFocusCopilot = false;
    let sessions: NativeSessionInfo[] = [];
    let copilot: CopilotRuntimeSession | undefined;
    let unavailableExecutionNodes: NativeSessionListResult['unavailableExecutionNodes'];
    const slotBySessionKey = new Map<string, string>();
    const taskBySessionKey = new Map<string, string>();
    const targetingCopilotAlias = Boolean(initialTarget && isCopilotTargetAlias(initialTarget));
    const loadInitialCopilot = (): Promise<CopilotRuntimeSession | undefined> => {
      if (targetingCopilotAlias) return resolveCopilotForAlias(connection);
      if (!initialTarget) return fetchCopilotRuntime(connection);
      return Promise.resolve(undefined);
    };
    try {
      const [inventory, catalog, copilotRuntime] = await Promise.all([
        connection.call<NativeSessionListResult>(
          Methods.NATIVE_SESSION_LIST,
          options.node ? { executionNodeId: options.node } : {},
        ),
        connection
          .call<NativeSessionCatalogResult>(Methods.NATIVE_SESSION_CATALOG, {})
          .catch(() => undefined),
        loadInitialCopilot(),
      ]);
      sessions = inventory.sessions;
      copilot = copilotRuntime;
      unavailableExecutionNodes = inventory.unavailableExecutionNodes;
      const scopeToSlot = new Map<string, string>();
      const scopeToTask = new Map<string, string>();
      for (const item of catalog?.contexts ?? []) {
        const scopeKey = chatSessionScopeKey(item.executionNodeId, item.cwd);
        if (item.slotId) {
          scopeToSlot.set(scopeKey, item.slotId);
        }
        const ctxTask =
          item.project?.trim() ||
          (item.label && item.label !== item.slotId ? item.label.trim() : '');
        if (ctxTask) {
          scopeToTask.set(scopeKey, ctxTask);
        }
      }
      for (const item of sessions) {
        const scopeKey = chatSessionScopeKey(item.executionNodeId, item.cwd);
        const sessionKey = `${item.executionNodeId}:${item.id}`;
        const slot = scopeToSlot.get(scopeKey);
        if (slot) slotBySessionKey.set(sessionKey, slot);
        const task = scopeToTask.get(scopeKey);
        if (task) taskBySessionKey.set(sessionKey, task);
      }
    } catch (err) {
      if ((err as { code?: string })?.code === 'CHAT_COPILOT_STATUS_UNAVAILABLE') {
        throw err;
      }
      // If we already have initialSession, continue with it.
      if (!initialSession) throw new Error('Unable to list Farmslot Chat sessions from gateway');
    }

    if (!initialSession && initialTarget) {
      if (isCopilotTargetAlias(initialTarget) && copilot) {
        assertCopilotNodeMatch(copilot, options.node);
        const copilotNode = copilotExecutionNodeId(copilot);
        const unavailable = unavailableExecutionNodes?.find(
          (n) => n.executionNodeId === copilotNode,
        );
        if (unavailable) {
          throw Object.assign(
            new Error(
              `Cannot attach to Co-Pilot because execution node '${copilotNode}' is unavailable: ${unavailable.message}.`,
            ),
            {
              code: 'CHAT_INVENTORY_INCOMPLETE',
              userAction: 'Inspect node availability with `farmslot chat list` and retry.',
            },
          );
        }
        const matched = sessions.find((s) => matchesCopilotNativeSession(s, copilot));
        if (isCopilotRuntimeReady(copilot) && matched && isActiveNativeSession(matched)) {
          initialSession = matched;
        } else if (options.start) {
          const started = await startCopilotSession(connection, copilot);
          copilot = started.copilot;
          initialSession = started.session;
          sessions = [
            started.session,
            ...sessions.filter(
              (s) =>
                !(
                  s.id === started.session.id &&
                  s.executionNodeId === started.session.executionNodeId
                ),
            ),
          ];
        } else {
          initialFocusCopilot = true;
          initialSession = matched;
        }
      } else {
        initialSession = resolveChatTarget(sessions, initialTarget, {
          executionNodeId: options.node,
          unavailableExecutionNodes,
          copilot,
        });
      }
    } else if (!initialSession) {
      const copilotInScope =
        Boolean(copilot) && (!options.node || copilotExecutionNodeId(copilot!) === options.node);
      const copilotReadyInScope =
        copilotInScope &&
        isCopilotRuntimeReady(copilot!) &&
        sessions.some((s) => matchesCopilotNativeSession(s, copilot) && isActiveNativeSession(s));
      const copilotStoppedInScope = copilotInScope && !copilotReadyInScope;
      const active = sessions.filter(isActiveNativeSession);
      if (active.length === 1 && !copilotStoppedInScope && !unavailableExecutionNodes?.length) {
        initialSession = active[0];
      }
    }

    const { runChatTui } = await import('../tui/chat-pi-tui.js');
    await runChatTui({
      connection,
      gatewayUrl: ctx.target.url,
      initialSession,
      sessions,
      copilot,
      initialFocusCopilot,
      executionNodeId: options.node,
      slotBySessionKey,
      taskBySessionKey,
    });
  } finally {
    // Closing the terminal client NEVER stops the gateway-owned runner session.
    connection.close();
  }
}

function requireTtyForInteractiveChat(emit: ReturnType<typeof createEmitter>): boolean {
  if (!emit.machine && process.stdin.isTTY) return true;
  emit.fail(
    Object.assign(new Error('Interactive `farmslot chat` TUI requires a TTY terminal.'), {
      code: 'CHAT_TUI_REQUIRES_TTY',
      userAction:
        'Run `farmslot chat [target]` in an interactive terminal, or use structured driver commands: `farmslot chat list --json`, `farmslot chat read <target> --json`, or `farmslot chat send <target> --message "..." --wait --json`.',
    }),
  );
  return false;
}

function selectedNodeOption(cmd: Command): string | undefined {
  const raw = cmd.optsWithGlobals().node;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function registerChatCommand(program: Command): void {
  const chat = program
    .command('chat')
    .description('Interactive Farmslot Chat TUI and structured session driver (ADR-074)')
    .argument('[target]', 'Session name, UUID, unique UUID prefix, or `copilot`')
    .option('--node <id>', 'Filter/target a specific execution node')
    .option('--start', 'Start Co-Pilot in safe mode if stopped when targeting `copilot`')
    .action(
      async (
        target: string | undefined,
        _opts: { node?: string; start?: boolean },
        cmd: Command,
      ) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        if (!requireTtyForInteractiveChat(emit)) return;
        try {
          await launchChatTui(ctx, target, {
            node: selectedNodeOption(cmd),
            start: Boolean(cmd.optsWithGlobals().start),
          });
        } catch (err) {
          emit.fail(err);
        }
      },
    );

  chat
    .command('list')
    .description('List active Farmslot Chat sessions (or all with --all)')
    .option('--all', 'Include closed and failed sessions')
    .action(async (opts: { all?: boolean }, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        const result = await listChatSessions(ctx.client, {
          all: opts.all,
          node: selectedNodeOption(cmd),
        });
        if (emit.machine) {
          emit.ok(result);
          return;
        }
        writeLine(ctx.output, renderSessionTable(result.sessions));
        if (result.unavailableExecutionNodes?.length) {
          writeLine(
            ctx.output,
            yellow(
              `Unavailable nodes: ${result.unavailableExecutionNodes.map((n) => `${n.executionNodeId} (${n.message})`).join(', ')}`,
            ),
          );
        }
      } catch (err) {
        emit.fail(err);
      }
    });

  chat
    .command('new')
    .description('Create a new Farmslot Chat session (optionally named and/or attached)')
    .option('--name <alias>', 'Assign a friendly single-line session name')
    .option('--cwd <dir>', 'Working directory (default: current directory)')
    .option(
      '--runner <runner>',
      'Runner harness (claude, codex, antigravity, cursor, opencode, pi)',
    )
    .option('--model <model>', 'Model id')
    .option('--effort <effort>', 'Reasoning effort')
    .option('--mode <mode>', 'Interaction mode (default | plan)')
    .option('--approval-mode <mode>', 'Tool approval policy (ask | bypass)')
    .option('--attach', 'Attach interactive TUI immediately after creating the session')
    .action(
      async (
        opts: {
          name?: string;
          cwd?: string;
          runner?: string;
          model?: string;
          effort?: string;
          mode?: string;
          approvalMode?: string;
          attach?: boolean;
        },
        cmd: Command,
      ) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        if (opts.attach && !requireTtyForInteractiveChat(emit)) return;
        try {
          const { session, summary } = await createChatSession(ctx.client, {
            ...opts,
            node: selectedNodeOption(cmd),
          });
          if (opts.attach) {
            await launchChatTui(ctx, session.id, {
              node: session.executionNodeId,
              initialSession: session,
            });
            return;
          }
          if (emit.machine) {
            emit.ok({ session: summary });
            return;
          }
          writeLine(
            ctx.output,
            `${green('Created')} ${bold(summary.name ?? summary.id.slice(0, 8))} (${summary.id}) · ${summary.runner}${summary.model ? `/${summary.model}` : ''} @ ${summary.executionNodeId}`,
          );
          writeLine(ctx.output, dim(`Attach with: farmslot chat ${summary.id}`));
        } catch (err) {
          emit.fail(err);
        }
      },
    );

  chat
    .command('rename')
    .description('Set or clear a friendly name on a Farmslot Chat session')
    .argument('<target>', 'Session name, UUID, or unique UUID prefix')
    .argument('[name]', 'New friendly session name (omit when using --clear)')
    .option('--clear', 'Remove the custom session name')
    .action(
      async (target: string, name: string | undefined, opts: { clear?: boolean }, cmd: Command) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        try {
          if (opts.clear && name !== undefined) {
            throw Object.assign(new Error('Cannot pass both a <name> and --clear.'), {
              code: 'INVALID_PARAMS',
              userAction:
                'Use either `farmslot chat rename <target> <name>` or `farmslot chat rename <target> --clear`.',
            });
          }
          if (!opts.clear && name === undefined) {
            throw Object.assign(new Error('Provide a new <name> or pass --clear.'), {
              code: 'INVALID_PARAMS',
              userAction:
                'Use `farmslot chat rename <target> <name>` or `farmslot chat rename <target> --clear`.',
            });
          }
          const result = await renameChatSession(
            ctx.client,
            target,
            opts.clear ? null : (name ?? null),
            { node: selectedNodeOption(cmd) },
          );
          if (emit.machine) {
            emit.ok(result);
            return;
          }
          writeLine(
            ctx.output,
            result.session.name
              ? `${green('Renamed')} ${result.session.id.slice(0, 8)} → ${bold(result.session.name)}`
              : `${green('Cleared name')} on ${result.session.id.slice(0, 8)}`,
          );
        } catch (err) {
          emit.fail(err);
        }
      },
    );

  chat
    .command('send')
    .description('Deliver a prompt atomically to a Farmslot Chat session')
    .argument('<target>', 'Session name, UUID, or unique UUID prefix')
    .option('--message <text>', 'Prompt text to send')
    .option('--message-file <path>', 'Read prompt text from file (or - for stdin)')
    .option('--wait', 'Wait over native.conversation.subscribe until the turn settles or blocks')
    .option(
      '--wait-timeout <sec>',
      `Turn wait deadline in seconds (default: ${DEFAULT_WAIT_TIMEOUT_SEC}; distinct from root --timeout ms)`,
    )
    .action(
      async (
        target: string,
        opts: {
          message?: string;
          messageFile?: string;
          wait?: boolean;
          waitTimeout?: string;
        },
        cmd: Command,
      ) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        const abort = new AbortController();
        const stop = () => abort.abort();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          const text = resolveMessageInput(opts);
          const timeoutSec = parsePositiveIntOption(
            opts.waitTimeout,
            '--wait-timeout',
            DEFAULT_WAIT_TIMEOUT_SEC,
          );
          const result = await sendChatMessage(ctx.client, target, text, {
            wait: opts.wait,
            timeoutSec,
            node: selectedNodeOption(cmd),
            start: Boolean(cmd.optsWithGlobals().start),
            signal: abort.signal,
          });
          if (emit.machine) {
            emit.ok(result);
            return;
          }
          writeLine(
            ctx.output,
            `${green('Sent')} command ${dim(result.commandId.slice(0, 8))} to ${bold(result.session.name ?? result.session.id.slice(0, 8))} (${describeSendReceipt(result.receipt)})`,
          );
          if (result.wait) {
            writeLine(ctx.output, `Outcome: ${bold(result.wait.outcome)}`);
            if (result.wait.lastAssistantText) {
              writeLine(
                ctx.output,
                sanitizeTerminalText(
                  formatInteractiveCardsPlainText(result.wait.lastAssistantText),
                ),
              );
            }
            if (result.wait.pendingRequests.length > 0) {
              writeLine(
                ctx.output,
                yellow(
                  `Blocked on ${result.wait.pendingRequests.length} pending request(s): ${result.wait.pendingRequests.map((r) => `${r.requestId} (${sanitizeTerminalText(r.title)})`).join(', ')}`,
                ),
              );
            }
          }
        } catch (err) {
          emit.fail(err);
        } finally {
          process.removeListener('SIGINT', stop);
          process.removeListener('SIGTERM', stop);
        }
      },
    );

  chat
    .command('steer')
    .description('Steer an active turn mid-flight via native.session.send (delivery=steer)')
    .argument('<target>', 'Session name, UUID, or unique UUID prefix')
    .option('--message <text>', 'Steer prompt text')
    .option('--message-file <path>', 'Read steer prompt text from file (or - for stdin)')
    .action(
      async (target: string, opts: { message?: string; messageFile?: string }, cmd: Command) => {
        const ctx = resolveContext(cmd);
        const emit = createEmitter(ctx.output, cmd);
        try {
          const text = resolveMessageInput(opts);
          const result = await sendChatMessage(ctx.client, target, text, {
            delivery: 'steer',
            node: selectedNodeOption(cmd),
          });
          if (emit.machine) {
            emit.ok(result);
            return;
          }
          const outcome = describeSendReceipt(result.receipt);
          writeLine(
            ctx.output,
            `${result.receipt.state === 'failed' ? red('Steer failed') : green('Steer')} ${bold(result.session.name ?? result.session.id.slice(0, 8))} (${dim(result.commandId.slice(0, 8))}, ${outcome})`,
          );
        } catch (err) {
          emit.fail(err);
        }
      },
    );

  chat
    .command('read')
    .description('Read structured recent turns, tool calls, and pending requests')
    .argument('<target>', 'Session name, UUID, or unique UUID prefix')
    .option('--last <n>', `Number of recent turns to return (default: ${DEFAULT_READ_LAST_TURNS})`)
    .action(async (target: string, opts: { last?: string }, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      try {
        const last = parsePositiveIntOption(opts.last, '--last', DEFAULT_READ_LAST_TURNS);
        const result = await readChatSession(ctx.client, target, {
          last,
          node: selectedNodeOption(cmd),
        });
        if (emit.machine) {
          emit.ok(result);
          return;
        }
        writeLine(ctx.output, renderReadTranscript(result));
      } catch (err) {
        emit.fail(err);
      }
    });

  chat
    .command('wait')
    .description('Wait over native.conversation.subscribe until the current turn settles or blocks')
    .argument('<target>', 'Session name, UUID, or unique UUID prefix')
    .option(
      '--wait-timeout <sec>',
      `Turn wait deadline in seconds (default: ${DEFAULT_WAIT_TIMEOUT_SEC}; distinct from root --timeout ms)`,
    )
    .action(async (target: string, opts: { waitTimeout?: string }, cmd: Command) => {
      const ctx = resolveContext(cmd);
      const emit = createEmitter(ctx.output, cmd);
      const abort = new AbortController();
      const stop = () => abort.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const node = selectedNodeOption(cmd);
        const timeoutSec = parsePositiveIntOption(
          opts.waitTimeout,
          '--wait-timeout',
          DEFAULT_WAIT_TIMEOUT_SEC,
        );
        const [inventory, slotMap, copilot] = await Promise.all([
          fetchSessions(ctx.client, node),
          loadSlotScopeMap(ctx.client),
          isCopilotTargetAlias(target)
            ? resolveCopilotForAlias(ctx.client)
            : Promise.resolve(undefined),
        ]);
        const resolved = resolveChatTarget(inventory.sessions, target, {
          executionNodeId: node,
          unavailableExecutionNodes: inventory.unavailableExecutionNodes,
          copilot,
        });
        const result = await waitForChatTurn(
          ctx.client,
          { sessionId: resolved.id, executionNodeId: resolved.executionNodeId },
          { timeoutSec, signal: abort.signal, slotByScope: slotMap, copilot },
        );
        if (emit.machine) {
          emit.ok(result);
          return;
        }
        writeLine(
          ctx.output,
          `${bold(result.session.name ?? result.session.id.slice(0, 8))}: ${bold(result.outcome)} (${result.session.status})`,
        );
        if (result.lastAssistantText) {
          writeLine(
            ctx.output,
            sanitizeTerminalText(formatInteractiveCardsPlainText(result.lastAssistantText)),
          );
        }
        if (result.pendingRequests.length > 0) {
          writeLine(
            ctx.output,
            yellow(
              `Pending requests: ${result.pendingRequests.map((r) => `${r.requestId} (${sanitizeTerminalText(r.title)})`).join(', ')}`,
            ),
          );
        }
      } catch (err) {
        emit.fail(err);
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    });
}
