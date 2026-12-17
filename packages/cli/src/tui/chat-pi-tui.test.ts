import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { stripTerminalSequences, type Terminal, Text, visibleWidth } from '@earendil-works/pi-tui';

import {
  type CopilotRuntimeSession,
  type EventFrame,
  Events,
  formatChoiceCardReply,
  formatConfirmCardReply,
  formatDispatchCardReply,
  formatReviewGateCardReply,
  type InteractiveChoiceCard,
  type InteractiveConfirmCard,
  type InteractiveDiffCard,
  type InteractiveDispatchCard,
  type InteractiveMediaCard,
  type InteractiveNavigateCard,
  type InteractiveReviewGateCard,
  type InteractiveVisualCard,
  Methods,
  type NativeCommandReceipt,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionSteerAllQueuedResult,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';

import type { GatewayConnection } from '../gateway-client.js';

import {
  type ChatCardUiAction,
  ChatInteractiveCardComponent,
  createVisualCardExportStore,
  exportVisualCardHtml,
  resolveBrowserOpenCommand,
} from './chat-interactive-cards.js';
import { type ChatPiTuiHandle, type ChatPiTuiOptions, startChatPiTui } from './chat-pi-tui.js';
import { createChatSlashAutocompleteProvider } from './chat-pi-tui-components.js';
import {
  ChatTelemetryTracker,
  computeEventBasedTurnTelemetry,
  findActiveRunningTool,
  formatElapsedDuration,
  formatTokensPerSecond,
  formatTtft,
} from './chat-telemetry.js';
import {
  buildChatHeaderViewModel,
  buildChatPickerEntries,
  buildChatTranscriptRows,
  cycleChatDisplayMode,
  parseChatComposerInput,
  parseQuestionAnswerInput,
  wrapTranscriptRows,
} from './chat-view-model.js';

class VirtualTerminal implements Terminal {
  columns: number;
  rows: number;
  started = false;
  stopped = false;
  cursorVisible = true;
  writes: string[] = [];
  private onInput?: (data: string) => void;
  private onResize?: () => void;

  constructor(columns = 100, rows = 32) {
    this.columns = columns;
    this.rows = rows;
  }

  get kittyProtocolActive(): boolean {
    return false;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.started = true;
    this.stopped = false;
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.stopped = true;
    this.onInput = undefined;
    this.onResize = undefined;
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data);
  }

  moveBy(_lines: number): void {}

  hideCursor(): void {
    this.cursorVisible = false;
  }

  showCursor(): void {
    this.cursorVisible = true;
  }

  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  setProgramStatus(): void {}

  send(data: string): void {
    this.onInput?.(data);
  }

  type(text: string): void {
    for (const ch of text) {
      this.send(ch);
    }
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.onResize?.();
  }
}

function startTrackedChatPiTui(
  t: { after: (fn: () => void) => void },
  options: ChatPiTuiOptions,
): ChatPiTuiHandle {
  const handle = startChatPiTui(options);
  t.after(() => {
    handle.detach();
  });
  return handle;
}

function screenText(handle: ChatPiTuiHandle): string {
  return stripTerminalSequences(handle.tui.getScreenLines().join('\n'));
}

async function waitForScreen(
  handle: ChatPiTuiHandle,
  pattern: RegExp,
  attempts = 60,
): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const text = screenText(handle);
    if (pattern.test(text)) return text;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const finalText = screenText(handle);
  assert.match(finalText, pattern);
  return finalText;
}

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'arthur',
    executionNodeId: 'local',
    accountContextId: 'native-local:arthur',
    cwd: '/dev/farmslot',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-sonnet-4-6',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      approvalModes: ['ask', 'bypass'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
    },
    ...overrides,
  };
}

function makeCopilotRuntime(overrides: Partial<CopilotRuntimeSession> = {}): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status: 'stopped',
    nativeSession: {
      sessionId: 'cccccccc-0000-4000-8000-000000000001',
      executionNodeId: 'local',
    },
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    autostart: false,
    safetyTier: 'sandboxed',
    checkout: {
      path: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      dirtyPaths: [],
    },
    workload: {
      severity: 'normal',
      totals: {
        implementation: 0,
        review: 0,
        reviewRework: 0,
        ciFix: 0,
        fullQa: 0,
        recipe: 0,
        prepare: 0,
        devServer: 0,
        copilot: 0,
        total: 0,
      },
      hosts: [],
      policy: {
        singleton: true,
        automaticCancellation: false,
        automaticDispatch: false,
        automaticFanOut: false,
      },
    },
    lastDelivery: {
      id: 'del-1',
      state: 'idle',
      requestedAt: '2026-12-03T00:00:00Z',
    },
    updatedAt: '2026-12-03T00:00:00Z',
    dangerousLaunch: {
      fingerprint: 'fp-1',
      typedPhrase: 'RUN DANGEROUS COPILOT',
      warning: 'Dangerous mode grants unrestricted tool execution.',
      checkout: '/dev/farmslot',
      branch: 'main',
      head: 'abc1234',
      dirtyFileCount: 0,
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      safetyTier: 'dangerous',
    },
    ...overrides,
  };
}

function makeSubscribeResult(
  session: NativeSessionInfo,
  events: NativeSessionEvent[] = [],
  pendingRequests: NativeSessionEvent[] = [],
): NativeSessionSubscribeResult {
  const cursor = events.length > 0 ? events[events.length - 1]!.sequence : 0;
  return {
    subscriptionId: `sub-${session.id}`,
    kind: 'reset',
    cursor: {
      executionNodeId: session.executionNodeId,
      hostGeneration: 'h1',
      sessionId: session.id,
      generation: session.generation,
      sequence: cursor,
    },
    snapshot: {
      session,
      events,
      cursor,
      hasMore: false,
      commands: [],
      pendingRequests,
      historyBefore: 0,
      truncated: false,
    },
  };
}

test('chat-view-model parses slash commands, cycles modes, and formats header/transcript rows', () => {
  assert.equal(cycleChatDisplayMode('quiet'), 'standard');
  assert.equal(cycleChatDisplayMode('standard'), 'verbose');
  assert.equal(cycleChatDisplayMode('verbose'), 'quiet');

  assert.deepEqual(parseChatComposerInput('/quiet'), { kind: 'display-mode', mode: 'quiet' });
  assert.deepEqual(parseChatComposerInput('/steer focus on tests'), {
    kind: 'steer',
    text: 'focus on tests',
  });
  assert.deepEqual(parseChatComposerInput('/rename sparks'), { kind: 'rename', name: 'sparks' });
  assert.deepEqual(parseChatComposerInput('/rename --clear'), { kind: 'rename', name: null });
  assert.deepEqual(parseChatComposerInput('/approval-mode bypass'), {
    kind: 'approval-mode',
    approvalMode: 'bypass',
  });
  assert.deepEqual(parseChatComposerInput('/detach'), { kind: 'detach' });
  assert.deepEqual(parseChatComposerInput('/quit'), { kind: 'detach' });
  assert.deepEqual(parseChatComposerInput('/interrupt'), { kind: 'stop' });
  assert.deepEqual(parseChatComposerInput('/stop'), { kind: 'stop' });
  assert.deepEqual(parseChatComposerInput('/start'), { kind: 'start-copilot' });
  assert.deepEqual(parseChatComposerInput('hello world'), { kind: 'send', text: 'hello world' });

  const multiQ = {
    id: 'q1',
    prompt: 'Pick targets',
    multiSelect: true,
    options: [{ label: 'iOS' }, { label: 'Android' }, { label: 'Web' }],
  };
  assert.deepEqual(parseQuestionAnswerInput(multiQ, '1, 3'), { ok: true, values: ['iOS', 'Web'] });
  assert.equal(parseQuestionAnswerInput(multiQ, '9').ok, false);
  assert.equal(parseQuestionAnswerInput(multiQ, '   ').ok, false);

  const session = makeSession();
  const events = [
    {
      sessionId: session.id,
      sequence: 1,
      generation: session.generation,
      at: '2026-12-03T00:00:01Z',
      type: 'command.submitted' as const,
      commandId: 'c1',
      text: 'Check status',
    },
    {
      sessionId: session.id,
      sequence: 2,
      generation: session.generation,
      at: '2026-12-03T00:00:02Z',
      type: 'thinking.delta' as const,
      commandId: 'c1',
      text: 'Checking git state',
    },
    {
      sessionId: session.id,
      sequence: 3,
      generation: session.generation,
      at: '2026-12-03T00:00:03Z',
      type: 'tool.started' as const,
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', command: 'git status', status: 'completed', output: 'clean tree' },
    },
    {
      sessionId: session.id,
      sequence: 4,
      generation: session.generation,
      at: '2026-12-03T00:00:04Z',
      type: 'text.delta' as const,
      commandId: 'c1',
      text: 'Working tree is clean.',
    },
    {
      sessionId: session.id,
      sequence: 5,
      generation: session.generation,
      at: '2026-12-03T00:00:05Z',
      type: 'turn.usage' as const,
      commandId: 'c1',
      usage: { context: { used: 40_000, size: 200_000 }, costUsd: 0.04 },
    },
  ];

  const header = buildChatHeaderViewModel(session, events, {
    displayMode: 'standard',
    slotId: 'fs-1',
  });
  assert.equal(header.title, 'lead');
  assert.equal(header.runnerModel, 'claude/claude-sonnet-4-6');
  assert.equal(header.contextFill?.compactLabel, '20%');
  assert.equal(header.costLabel, '$0.04');
  assert.equal(header.slotId, 'fs-1');

  const quietRows = buildChatTranscriptRows(events, 'quiet', 'claude');
  assert.ok(quietRows.some((r) => r.text.includes('[1 tool · done]')));
  assert.ok(!quietRows.some((r) => r.kind === 'thinking'));

  const verboseRows = buildChatTranscriptRows(events, 'verbose', 'claude');
  assert.ok(verboseRows.some((r) => r.kind === 'thinking'));
  assert.ok(verboseRows.some((r) => r.text.includes('clean tree')));

  const wrapped = wrapTranscriptRows(
    [{ key: 'long', kind: 'assistant', text: 'a'.repeat(55) }],
    20,
  );
  assert.equal(wrapped.length, 3);
});

test('chat-view-model tags Co-Pilot header and pins Co-Pilot first in picker without duplication', () => {
  const copilotSession = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000001',
    name: 'ops',
    state: 'idle',
  });
  const regular = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    state: 'idle',
  });
  const runningCopilot = makeCopilotRuntime({
    status: 'running',
    nativeSession: { sessionId: copilotSession.id, executionNodeId: 'local' },
  });

  const header = buildChatHeaderViewModel(copilotSession, [], {
    displayMode: 'standard',
    isCopilot: true,
    copilotStatus: 'running',
  });
  assert.equal(header.isCopilot, true);
  assert.equal(header.copilotStatus, 'running');
  assert.equal(header.title, 'ops');

  const runningEntries = buildChatPickerEntries([regular, copilotSession], {
    copilot: runningCopilot,
  });
  assert.equal(runningEntries.length, 2);
  assert.equal(runningEntries[0]!.isCopilot, true);
  assert.equal(runningEntries[0]!.label, '[copilot] ops');
  assert.equal(runningEntries[0]!.statusLabel, 'copilot · running');
  assert.equal(runningEntries[0]!.canStartCopilot, false);
  assert.equal(runningEntries[1]!.label, 'lead');

  const stoppedCopilot = makeCopilotRuntime({ status: 'stopped', nativeSession: undefined });
  const stoppedEntries = buildChatPickerEntries([regular], { copilot: stoppedCopilot });
  assert.equal(stoppedEntries.length, 2);
  assert.equal(stoppedEntries[0]!.isCopilot, true);
  assert.equal(stoppedEntries[0]!.statusLabel, 'copilot · stopped');
  assert.equal(stoppedEntries[0]!.canStartCopilot, true);

  const remoteFiltered = buildChatPickerEntries([regular], {
    executionNodeId: 'remote-node',
    copilot: stoppedCopilot,
  });
  assert.equal(remoteFiltered.length, 0);

  const ambiguousEntries = buildChatPickerEntries([], {
    copilot: makeCopilotRuntime({ status: 'ambiguous' }),
  });
  assert.equal(ambiguousEntries[0]!.canStartCopilot, false);
});

test('pi-tui streams Markdown transcript, handles inline approvals, display toggles, multiline send, slash commands, and safe detach', async (t) => {
  const session = makeSession();
  const calls: Array<{ method: string; params: unknown }> = [];
  let emitEvent: ((frame: EventFrame) => void) | undefined;
  let detached = false;

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(session, [
          {
            sessionId: session.id,
            sequence: 1,
            generation: session.generation,
            at: '2026-12-03T00:00:01Z',
            type: 'command.submitted',
            commandId: 'c0',
            text: 'Summarize build',
          },
          {
            sessionId: session.id,
            sequence: 2,
            generation: session.generation,
            at: '2026-12-03T00:00:02Z',
            type: 'thinking.delta',
            commandId: 'c0',
            text: 'Inspecting package status',
          },
          {
            sessionId: session.id,
            sequence: 3,
            generation: session.generation,
            at: '2026-12-03T00:00:03Z',
            type: 'tool.started',
            commandId: 'c0',
            nativeId: 't1',
            tool: { name: 'Bash', command: 'yarn test', status: 'completed', output: 'all green' },
          },
          {
            sessionId: session.id,
            sequence: 4,
            generation: session.generation,
            at: '2026-12-03T00:00:04Z',
            type: 'text.delta',
            commandId: 'c0',
            text: '## Build Summary\n\n- **Status:** Welcome to Farmslot Chat.',
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      if (method === Methods.NATIVE_SESSION_RESPOND) return { responded: true } as T;
      if (method === Methods.NATIVE_SESSION_RENAME) {
        const nextName = (params as { name: string | null }).name;
        return {
          session: { ...session, ...(nextName ? { name: nextName } : { name: undefined }) },
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        return { commandId: 'c1', submitted: true, accepted: true, state: 'accepted' } as T;
      }
      if (method === Methods.NATIVE_SESSION_INTERRUPT) return { interrupted: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent(handler) {
      emitEvent = handler;
      return () => {
        emitEvent = undefined;
      };
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const terminal = new VirtualTerminal(110, 34);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    terminal,
    onDetach: () => {
      detached = true;
    },
  });

  const initial = await waitForScreen(handle, /Welcome to Farmslot Chat\./u);
  assert.match(initial, /lead/u);
  assert.match(initial, /Build Summary/u);
  assert.match(initial, /\[Bash:completed\]/u);
  assert.match(initial, /\[thinking · Ctrl\+O to expand\]/u);
  assert.match(initial, /\[standard\]/u);

  // Ctrl+O toggles standard -> verbose (expands thinking and tool output preview).
  terminal.send('\x0f');
  const verboseScreen = await waitForScreen(handle, /\[verbose\]/u);
  assert.match(verboseScreen, /Inspecting package status/u);
  assert.match(verboseScreen, /all green/u);

  // Ctrl+O again toggles verbose -> quiet (collapses tools to summary).
  terminal.send('\x0f');
  const quietScreen = await waitForScreen(handle, /\[quiet\]/u);
  assert.match(quietScreen, /\[1 tool · done\]/u);

  // Push a live approval.requested delta.
  const approvalDelta: NativeSessionDeltaPayload = {
    subscriptionId: `sub-${session.id}`,
    kind: 'delta',
    cursor: {
      executionNodeId: 'local',
      hostGeneration: 'h1',
      sessionId: session.id,
      generation: session.generation,
      sequence: 5,
    },
    page: {
      cursor: 5,
      session: { ...session, state: 'waiting' },
      events: [
        {
          sessionId: session.id,
          sequence: 5,
          generation: session.generation,
          at: '2026-12-03T00:00:05Z',
          type: 'approval.requested',
          request: { id: 'req-42', title: 'Run yarn test' },
        },
      ],
      pendingRequests: [
        {
          sessionId: session.id,
          sequence: 5,
          generation: session.generation,
          at: '2026-12-03T00:00:05Z',
          type: 'approval.requested',
          request: { id: 'req-42', title: 'Run yarn test' },
        },
      ],
    },
  };
  emitEvent?.({ type: 'event', event: Events.NATIVE_SESSION_DELTA, payload: approvalDelta });

  const approvalScreen = await waitForScreen(handle, /Approval required: Run yarn test/u);
  assert.match(approvalScreen, /\[y\] Approve/u);

  // Press 'y' to approve inline.
  terminal.send('y');
  await waitForScreen(handle, /approved request/u);
  assert.ok(
    calls.some(
      (c) =>
        c.method === Methods.NATIVE_SESSION_RESPOND &&
        (c.params as { requestId?: string; decision?: string }).requestId === 'req-42' &&
        (c.params as { decision?: string }).decision === 'approve',
    ),
  );

  // Clear pending approval via delta back to idle so multiline send & slash commands can run cleanly.
  emitEvent?.({
    type: 'event',
    event: Events.NATIVE_SESSION_DELTA,
    payload: {
      subscriptionId: `sub-${session.id}`,
      kind: 'delta',
      cursor: {
        executionNodeId: 'local',
        hostGeneration: 'h1',
        sessionId: session.id,
        generation: session.generation,
        sequence: 6,
      },
      page: {
        cursor: 6,
        session: { ...session, state: 'idle' },
        events: [],
        pendingRequests: [],
      },
    } satisfies NativeSessionDeltaPayload,
  });

  // Multiline editor: type line 1, Alt+Enter (\x1b\r) inserts newline, type line 2, Enter submits.
  terminal.type('line one');
  terminal.send('\x1b\r');
  terminal.type('line two');
  terminal.send('\r');
  await waitForScreen(handle, /accepted/u);
  const sendCall = calls.find((c) => c.method === Methods.NATIVE_SESSION_SEND);
  assert.equal((sendCall?.params as { text?: string })?.text, 'line one\nline two');

  // Slash commands: /rename and /steer.
  terminal.type('/rename triage-lead');
  terminal.send('\r');
  await waitForScreen(handle, /renamed session to triage-lead/u);
  assert.ok(
    calls.some(
      (c) =>
        c.method === Methods.NATIVE_SESSION_RENAME &&
        (c.params as { name?: string }).name === 'triage-lead',
    ),
  );

  terminal.type('/steer focus on failures');
  terminal.send('\r');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(
    calls.some(
      (c) =>
        c.method === Methods.NATIVE_SESSION_SEND &&
        (c.params as { delivery?: string; text?: string }).delivery === 'steer' &&
        (c.params as { text?: string }).text === 'focus on failures',
    ),
  );

  // Ctrl+C detaches cleanly, restores terminal & cursor, and NEVER calls native.session.close!
  terminal.send('\x03');
  await handle.done;
  assert.equal(detached, true);
  assert.equal(terminal.stopped, true);
  assert.equal(terminal.cursorVisible, true);
  assert.ok(terminal.writes.some((w) => w.includes('\x1b[?1049l')));
  assert.ok(!calls.some((c) => c.method === Methods.NATIVE_SESSION_CLOSE));
  assert.ok(!calls.some((c) => c.method === Methods.NATIVE_SESSION_SET_APPROVAL_MODE));
});

test('pi-tui collects all answers for multi-question requests before calling native.session.respond', async (t) => {
  const session = makeSession({ state: 'waiting' });
  const calls: Array<{ method: string; params: unknown }> = [];
  const questionEvent = {
    sessionId: session.id,
    sequence: 1,
    generation: session.generation,
    at: '2026-12-03T00:00:01Z',
    type: 'question.requested' as const,
    request: {
      id: 'qreq-1',
      title: 'Release options',
      questions: [
        {
          id: 'env',
          prompt: 'Target environment?',
          options: [{ label: 'staging' }, { label: 'prod' }],
        },
        {
          id: 'platforms',
          prompt: 'Which platforms?',
          multiSelect: true,
          options: [{ label: 'ios' }, { label: 'android' }],
        },
      ],
    },
  };
  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(session, [questionEvent], [questionEvent]) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      if (method === Methods.NATIVE_SESSION_RESPOND) return { responded: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const terminal = new VirtualTerminal(100, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    terminal,
  });

  await waitForScreen(handle, /Question \(1\/2\): Release options/u);
  terminal.type('1');
  terminal.send('\r');
  await waitForScreen(handle, /Question \(2\/2\): Release options/u);
  assert.ok(!calls.some((c) => c.method === Methods.NATIVE_SESSION_RESPOND));

  terminal.type('1,2');
  terminal.send('\r');
  await waitForScreen(handle, /submitted 2 answers/u);

  const respondCall = calls.find((c) => c.method === Methods.NATIVE_SESSION_RESPOND);
  assert.deepEqual(respondCall?.params, {
    sessionId: session.id,
    executionNodeId: 'local',
    requestId: 'qreq-1',
    answers: { env: ['staging'], platforms: ['ios', 'android'] },
  });

  // Ctrl+D on empty editor detaches cleanly.
  terminal.send('\x04');
  await handle.done;
  assert.equal(terminal.stopped, true);
});

test('pi-tui picker pins stopped Co-Pilot first, supports fuzzy filter, creates new session on "n", and starts Co-Pilot safely on "s"', async (t) => {
  const longAlpha = makeSession({
    id: '99999991-1111-4111-8111-111111111111',
    name: 'release-validation-alpha',
    state: 'idle',
  });
  const longBeta = makeSession({
    id: '99999992-2222-4222-8222-222222222222',
    name: 'release-validation-beta',
    state: 'idle',
  });
  const createdSession = makeSession({
    id: '22222222-2222-4222-8222-222222222222',
    name: 'fresh-chat',
    state: 'idle',
  });
  const closedCopilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000001',
    name: undefined,
    state: 'closed',
  });
  const startedCopilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000009',
    name: undefined,
    state: 'idle',
  });
  const stoppedCopilot = makeCopilotRuntime({
    status: 'stopped',
    nativeSession: { sessionId: closedCopilotNative.id, executionNodeId: 'local' },
  });
  const calls: Array<{ method: string; params: unknown }> = [];

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_CATALOG) {
        return { runners: [{ runner: 'claude' }], contexts: [] } as T;
      }
      if (method === Methods.NATIVE_SESSION_CREATE) {
        return { session: createdSession } as T;
      }
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [longAlpha, longBeta, createdSession, closedCopilotNative] } as T;
      }
      if (method === Methods.COPILOT_STATUS) {
        return { session: stoppedCopilot } as T;
      }
      if (method === Methods.COPILOT_START) {
        return {
          session: makeCopilotRuntime({
            status: 'running',
            nativeSession: { sessionId: startedCopilotNative.id, executionNodeId: 'local' },
          }),
          nativeSession: startedCopilotNative,
          reused: false,
          reconnected: false,
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        const subId = (params as { sessionId: string }).sessionId;
        const target = subId === startedCopilotNative.id ? startedCopilotNative : createdSession;
        return makeSubscribeResult(target, [
          {
            sessionId: target.id,
            sequence: 1,
            generation: target.generation,
            at: '2026-12-03T00:00:01Z',
            type: 'text.delta',
            commandId: 'boot',
            text: target.id === startedCopilotNative.id ? 'Co-Pilot ready.' : 'Fresh chat ready.',
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const terminal = new VirtualTerminal(110, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    sessions: [longAlpha, longBeta, closedCopilotNative],
    copilot: stoppedCopilot,
    terminal,
  });

  // Co-Pilot pinned first, full long session names preserved without truncation.
  const pickerScreen = await waitForScreen(handle, /copilot · stopped/u);
  assert.match(pickerScreen, /\[copilot\]/u);
  assert.match(pickerScreen, /s:start copilot/u);
  assert.match(pickerScreen, /release-validation-alpha/u);
  assert.match(pickerScreen, /release-validation-beta/u);

  // Fuzzy filter '/' narrows to beta, Esc clears filter.
  terminal.send('/');
  terminal.type('beta');
  const filteredScreen = await waitForScreen(handle, /1\/1/u);
  assert.match(filteredScreen, /release-validation-beta/u);
  assert.doesNotMatch(filteredScreen, /release-validation-alpha/u);
  terminal.send('\x1b');
  await waitForScreen(handle, /release-validation-alpha/u);

  // Press 'n' to create a new session and attach immediately.
  terminal.send('n');
  await waitForScreen(handle, /new session name>/u);
  terminal.type('fresh-chat');
  terminal.send('\r');
  const createdScreen = await waitForScreen(handle, /Fresh chat ready\./u);
  assert.match(createdScreen, /fresh-chat/u);
  assert.ok(
    calls.some(
      (c) =>
        c.method === Methods.NATIVE_SESSION_CREATE &&
        (c.params as { name?: string }).name === 'fresh-chat',
    ),
  );

  // Esc on idle empty editor switches back to the session picker!
  terminal.send('\x1b');
  await waitForScreen(handle, /copilot · stopped/u);

  // Press 's' on the pinned stopped Co-Pilot entry to start via copilot.start({}).
  terminal.send('s');
  const liveScreen = await waitForScreen(handle, /Co-Pilot ready\./u);
  assert.match(liveScreen, /\[copilot\]/u);
  assert.match(liveScreen, /started Co-Pilot/u);
  const startCall = calls.find((c) => c.method === Methods.COPILOT_START);
  assert.deepEqual(startCall?.params, {});

  // /quit detaches cleanly.
  terminal.type('/quit');
  terminal.send('\r');
  await handle.done;
  assert.equal(terminal.stopped, true);
});

test('pi-tui stopped Co-Pilot view blocks plain send, shows saved history, and surfaces dangerous-confirmation guidance cleanly', async (t) => {
  const closedCopilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000001',
    name: undefined,
    state: 'closed',
  });
  const stoppedCopilot = makeCopilotRuntime({
    status: 'stopped',
    autostartSafetyTier: 'dangerous',
    nativeSession: { sessionId: closedCopilotNative.id, executionNodeId: 'local' },
    terminalReason: 'gateway-restarted',
  });
  const calls: Array<{ method: string; params: unknown }> = [];

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(closedCopilotNative, [
          {
            sessionId: closedCopilotNative.id,
            sequence: 1,
            generation: closedCopilotNative.generation,
            at: '2026-12-03T00:00:01Z',
            type: 'text.delta',
            commandId: 'c-old',
            text: 'Previous Co-Pilot summary.',
          },
        ]) as T;
      }
      if (method === Methods.COPILOT_START) {
        throw new Error('Dangerous launch confirmation typedPhrase is required');
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const terminal = new VirtualTerminal(110, 34);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: closedCopilotNative,
    sessions: [closedCopilotNative],
    copilot: stoppedCopilot,
    initialFocusCopilot: true,
    terminal,
  });

  const histScreen = await waitForScreen(handle, /Previous Co-Pilot summary\./u);
  assert.match(histScreen, /Co-Pilot is stopped/u);
  assert.match(histScreen, /gateway-restarted/u);
  assert.match(histScreen, /Run \/start to start Co-Pilot/u);
  assert.match(histScreen, /Uses gateway default tier/u);
  assert.match(histScreen, /"safetyTier":"sandboxed"/u);

  // Typing 'summarize' must NOT auto-start Co-Pilot and Enter must block plain send.
  terminal.type('summarize');
  assert.equal(
    calls.some((c) => c.method === Methods.COPILOT_START),
    false,
  );
  terminal.send('\r');
  await waitForScreen(handle, /Run \/start to start Co-Pilot before sending/u);
  assert.equal(
    calls.some((c) => c.method === Methods.NATIVE_SESSION_SEND),
    false,
  );

  // Running /start when gateway requires dangerous confirmation surfaces guidance cleanly.
  terminal.type('/start');
  terminal.send('\r');
  const errScreen = await waitForScreen(handle, /Explicit dangerous\s+confirmation is required/u);
  assert.match(errScreen, /copilot\.start/u);

  handle.detach();
  await handle.done;
});

test('pi-tui keeps pending Co-Pilot start from hijacking another chat and reconciles remote fresh-UUID restarts', async (t) => {
  const lead = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    state: 'idle',
  });
  const oldCopilot = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000001',
    name: undefined,
    state: 'closed',
  });
  const newCopilot = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000099',
    name: undefined,
    state: 'idle',
  });
  const stoppedCopilot = makeCopilotRuntime({
    status: 'stopped',
    nativeSession: { sessionId: oldCopilot.id, executionNodeId: 'local' },
  });

  let resolveStart!: (value: unknown) => void;
  const startPending = new Promise((resolve) => {
    resolveStart = resolve;
  });
  const sentTargets: string[] = [];
  const listeners = new Set<(frame: EventFrame) => void>();

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.COPILOT_START) return (await startPending) as T;
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [lead, newCopilot] } as T;
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        const subId = (params as { sessionId: string }).sessionId;
        const target = subId === lead.id ? lead : subId === newCopilot.id ? newCopilot : oldCopilot;
        return makeSubscribeResult(target, [
          {
            sessionId: target.id,
            sequence: 1,
            generation: target.generation,
            at: '2026-12-03T00:00:01Z',
            type: 'text.delta',
            commandId: 'c0',
            text: `Transcript for ${target.id.slice(-2)}`,
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { sessionId: string; commandId: string };
        sentTargets.push(p.sessionId);
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  // 1. Start Co-Pilot in background from picker, navigate into `lead`, verify `lead` & its draft stay intact.
  const navTerminal = new VirtualTerminal(110, 32);
  const navHandle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    sessions: [lead, oldCopilot],
    copilot: stoppedCopilot,
    terminal: navTerminal,
  });
  await waitForScreen(navHandle, /copilot · stopped/u);
  navTerminal.send('s');
  await new Promise((resolve) => setTimeout(resolve, 15));
  navTerminal.send('\x1b[B'); // Down arrow to `lead`
  navTerminal.send('\r');
  await waitForScreen(navHandle, /Transcript for 11/u);
  navTerminal.type('stay on lead');
  // Resolve the earlier `copilot.start` — must NOT switch away from `lead` or steal the draft!
  resolveStart({
    session: makeCopilotRuntime({
      status: 'running',
      nativeSession: { sessionId: newCopilot.id, executionNodeId: 'local' },
    }),
    nativeSession: newCopilot,
    reused: false,
    reconnected: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 35));
  navTerminal.send('\r');
  await waitForScreen(navHandle, /accepted/u);
  assert.deepEqual(sentTargets, [lead.id]);
  navHandle.detach();
  await navHandle.done;

  // 2. When viewing stopped Co-Pilot and another client starts Co-Pilot with a fresh UUID,
  //    reconcile inventory, drop old snapshot, and attach to new UUID.
  const remoteTerminal = new VirtualTerminal(110, 32);
  const remoteHandle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: oldCopilot,
    sessions: [oldCopilot],
    copilot: stoppedCopilot,
    initialFocusCopilot: true,
    terminal: remoteTerminal,
  });
  await waitForScreen(remoteHandle, /Transcript for 01/u);
  for (const fn of listeners) {
    fn({
      type: 'event',
      event: Events.COPILOT_RUNTIME_UPDATED,
      payload: {
        session: makeCopilotRuntime({
          status: 'running',
          nativeSession: { sessionId: newCopilot.id, executionNodeId: 'local' },
        }),
      },
    });
  }
  const reconciled = await waitForScreen(remoteHandle, /Transcript for 99/u);
  assert.match(reconciled, /Co-Pilot restarted on a new session/u);
  remoteHandle.detach();
  await remoteHandle.done;
});

test('pi-tui surfaces send/rename errors and gateway close cleanly without crashing', async (t) => {
  const session = makeSession();
  let triggerClose: (() => void) | undefined;
  const connection: GatewayConnection = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(session) as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        throw new Error('gateway timeout');
      }
      if (method === Methods.NATIVE_SESSION_RENAME) {
        throw new Error('invalid name');
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose(handler) {
      triggerClose = handler;
      return () => {
        triggerClose = undefined;
      };
    },
    close() {},
  };

  const terminal = new VirtualTerminal(110, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    terminal,
  });

  await waitForScreen(handle, /Session ready/u);

  terminal.type('hello');
  terminal.send('\r');
  await waitForScreen(handle, /send failed: gateway timeout/u);

  terminal.type('/rename bad');
  terminal.send('\r');
  await waitForScreen(handle, /rename failed: invalid name/u);

  triggerClose?.();
  await waitForScreen(handle, /gateway connection closed/u);

  handle.detach();
  await handle.done;
  assert.equal(terminal.stopped, true);
});

test('pi-tui review guards: slot-scoped picker blocks new, picker scrolls selection, short pane keeps composer visible, invalid question answer stays editable, late rename ignored, Esc interrupts pending send, undo stays session-scoped, and SIGTERM reports signal exit', async (t) => {
  const sessionA = makeSession({
    id: 'aaaaaaaa-1111-4111-8111-111111111111',
    name: 'session-alpha',
    state: 'idle',
  });
  const sessionB = makeSession({
    id: 'bbbbbbbb-2222-4222-8222-222222222222',
    name: 'session-beta',
    state: 'idle',
  });
  const calls: Array<{ method: string; params: unknown }> = [];
  let resolveRename!: (value: unknown) => void;
  const renamePending = new Promise((resolve) => {
    resolveRename = resolve;
  });
  let resolveSend!: (value: unknown) => void;
  const sendPending = new Promise((resolve) => {
    resolveSend = resolve;
  });

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [sessionA, sessionB] } as T;
      }
      if (method === Methods.COPILOT_STATUS) {
        throw Object.assign(new Error('unknown method: copilot.status'), {
          code: 'METHOD_NOT_FOUND',
        });
      }
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        const subId = (params as { sessionId: string }).sessionId;
        const target = subId === sessionB.id ? sessionB : sessionA;
        return makeSubscribeResult(target, [
          {
            sessionId: target.id,
            sequence: 1,
            generation: target.generation,
            at: '2026-12-03T00:00:01Z',
            type: 'text.delta',
            commandId: 'c0',
            text: `Body for ${target.name}`,
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_RENAME) return (await renamePending) as T;
      if (method === Methods.NATIVE_SESSION_SEND) return (await sendPending) as T;
      if (method === Methods.NATIVE_SESSION_INTERRUPT) return { interrupted: true } as T;
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  // 1. Slot-filtered picker blocks `n` session creation without calling NATIVE_SESSION_CREATE.
  const slotTerm = new VirtualTerminal(100, 20);
  const slotHandle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    sessions: [sessionA],
    slotFilter: 'fs-1',
    slotBySessionKey: new Map([[`${sessionA.executionNodeId}:${sessionA.id}`, 'fs-1']]),
    terminal: slotTerm,
  });
  await waitForScreen(slotHandle, /slot:fs-1/u);
  slotTerm.send('n');
  await waitForScreen(slotHandle, /Cannot create sessions inside slot-filtered picker/u);
  assert.equal(
    calls.some((c) => c.method === Methods.NATIVE_SESSION_CREATE),
    false,
  );
  slotHandle.detach();
  await slotHandle.done;

  // 2. Picker scrolls to keep selected row visible on a short 10-row terminal.
  const manySessions = Array.from({ length: 14 }, (_, idx) =>
    makeSession({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      name: `worker-session-${String(idx + 1).padStart(2, '0')}`,
      state: 'idle',
    }),
  );
  const scrollTerm = new VirtualTerminal(100, 10);
  const scrollHandle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    sessions: manySessions,
    terminal: scrollTerm,
  });
  await waitForScreen(scrollHandle, /worker-session-01/u);
  for (let i = 0; i < 13; i++) {
    scrollTerm.send('\x1b[B');
  }
  const scrolledPicker = await waitForScreen(scrollHandle, /worker-session-14/u);
  assert.match(scrolledPicker, /14\/14/u);
  scrollHandle.detach();
  await scrollHandle.done;

  // 3. Short pane (14 rows) with tall question banner still shows composer, and invalid answer stays editable.
  const tallQuestionEvent = {
    sessionId: sessionA.id,
    sequence: 2,
    generation: sessionA.generation,
    at: '2026-12-03T00:00:02Z',
    type: 'question.requested' as const,
    request: {
      id: 'q-tall',
      title: 'Pick target',
      questions: [
        {
          id: 'target',
          prompt: 'Which target should run?',
          options: Array.from({ length: 8 }, (_, idx) => ({
            label: `option-${idx + 1}`,
            description: `Description for option ${idx + 1}`,
          })),
        },
      ],
    },
  };
  const tallConn: GatewayConnection = {
    ...connection,
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(
          { ...sessionA, state: 'waiting' },
          [tallQuestionEvent],
          [tallQuestionEvent],
        ) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
  };
  const shortTerm = new VirtualTerminal(90, 14);
  const shortHandle = startTrackedChatPiTui(t, {
    connection: tallConn,
    gatewayUrl: 'ws://test:1',
    initialSession: { ...sessionA, state: 'waiting' },
    terminal: shortTerm,
  });
  const shortScreen = await waitForScreen(shortHandle, /answer 1\/1>/u);
  assert.match(shortScreen, /answer 1\/1>/u);
  // Submit out-of-range option '99' -> error shown AND '99' restored into composer for correction.
  shortTerm.type('99');
  shortTerm.send('\r');
  const invalidScreen = await waitForScreen(shortHandle, /Option 99 is out of range/u);
  assert.match(invalidScreen, /99/u);
  shortHandle.detach();
  await shortHandle.done;

  // 4. Late /rename reply does not hijack session B, undo history stays scoped per session,
  //    Esc interrupts while send is pending, and SIGTERM returns { reason: 'signal', signal: 'SIGTERM' }.
  const raceTerm = new VirtualTerminal(110, 28);
  const raceHandle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: sessionA,
    sessions: [sessionA, sessionB],
    terminal: raceTerm,
  });
  await waitForScreen(raceHandle, /Body for session-alpha/u);

  // Type a draft in A, clear it, then start a pending /rename on A and switch to B before it resolves.
  raceTerm.type('secret-draft-from-A');
  raceTerm.send('\x1b'); // clears draft
  raceTerm.type('/rename renamed-alpha');
  raceTerm.send('\r');
  await new Promise((resolve) => setTimeout(resolve, 15));
  raceTerm.send('\x1b'); // back to picker
  await waitForScreen(raceHandle, /session-beta/u);
  raceTerm.send('\x1b[B'); // highlight session-beta
  raceTerm.send('\r');
  await waitForScreen(raceHandle, /Body for session-beta/u);

  // Undo (Ctrl+- -> \x1f) in session B must NOT resurrect session A's draft!
  raceTerm.send('\x1f');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotMatch(screenText(raceHandle), /secret-draft-from-A/u);

  // Resolve the earlier /rename for A — session B must remain selected!
  resolveRename({ session: { ...sessionA, name: 'renamed-alpha' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(screenText(raceHandle), /session-beta/u);
  assert.match(screenText(raceHandle), /Body for session-beta/u);
  assert.doesNotMatch(screenText(raceHandle), /renamed session to renamed-alpha/u);

  // Start a pending send on session B, then press Esc -> must fire NATIVE_SESSION_INTERRUPT!
  raceTerm.type('long running prompt');
  raceTerm.send('\r');
  await new Promise((resolve) => setTimeout(resolve, 15));
  raceTerm.send('\x1b');
  await waitForScreen(raceHandle, /interrupt requested/u);
  assert.ok(
    calls.some(
      (c) =>
        c.method === Methods.NATIVE_SESSION_INTERRUPT &&
        (c.params as { sessionId?: string }).sessionId === sessionB.id,
    ),
  );
  resolveSend({ commandId: 'c-late', submitted: true, accepted: true, state: 'accepted' });

  // External SIGTERM resolves with { reason: 'signal', signal: 'SIGTERM' }.
  process.emit('SIGTERM');
  const exitReason = await raceHandle.done;
  assert.deepEqual(exitReason, { reason: 'signal', signal: 'SIGTERM' });
  assert.equal(raceTerm.stopped, true);
});

test('pi-tui ignores Kitty key releases, gates approval keys on composer focus, and keeps 5-line draft visible in 80x12 pane', async (t) => {
  const session = makeSession({ state: 'waiting' });
  const calls: Array<{ method: string; params: unknown }> = [];
  const approvalEvent = {
    sessionId: session.id,
    sequence: 1,
    generation: session.generation,
    at: '2026-12-03T00:00:01Z',
    type: 'approval.requested' as const,
    request: { id: 'req-search', title: 'Run yarn build' },
  };
  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(session, [approvalEvent], [approvalEvent]) as T;
      }
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [session] } as T;
      if (method === Methods.COPILOT_STATUS) {
        throw Object.assign(new Error('unknown method: copilot.status'), {
          code: 'METHOD_NOT_FOUND',
        });
      }
      if (method === Methods.NATIVE_SESSION_RESPOND) return { responded: true } as T;
      if (method === Methods.NATIVE_SESSION_INTERRUPT) return { interrupted: true } as T;
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  // 1. Typing 'y' while an overlay (e.g. transcript search) owns focus must NOT approve the tool request.
  const term = new VirtualTerminal(80, 24);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    sessions: [session],
    terminal: term,
  });
  await waitForScreen(handle, /Approval required: Run yarn build/u);
  const overlay = handle.tui.showOverlay(new Text('Search: ', 1, 0));
  term.send('y');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(
    calls.some((c) => c.method === Methods.NATIVE_SESSION_RESPOND),
    false,
  );
  overlay.hide();

  // 2. Kitty key release for Esc (\x1b[27;1:3u) after clearing draft must NOT also interrupt the turn.
  term.type('temporary draft');
  term.send('\x1b'); // Esc press clears draft
  term.send('\x1b[27;1:3u'); // Esc release in Kitty protocol must be ignored
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(
    calls.some((c) => c.method === Methods.NATIVE_SESSION_INTERRUPT),
    false,
  );
  handle.detach();
  await handle.done;

  // 3. On an 80x12 pane during a running turn, a 5-line multiline draft stays visible on screen.
  const runningSession = makeSession({ state: 'running' });
  const runningConn: GatewayConnection = {
    ...connection,
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(runningSession) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
  };
  const compactTerm = new VirtualTerminal(80, 12);
  const compactHandle = startTrackedChatPiTui(t, {
    connection: runningConn,
    gatewayUrl: 'ws://test:1',
    initialSession: runningSession,
    terminal: compactTerm,
  });
  await waitForScreen(compactHandle, /lead/u);
  compactTerm.type('line-one');
  compactTerm.send('\x1b\r');
  compactTerm.type('line-two');
  compactTerm.send('\x1b\r');
  compactTerm.type('line-three');
  compactTerm.send('\x1b\r');
  compactTerm.type('line-four');
  compactTerm.send('\x1b\r');
  compactTerm.type('line-five');
  const compactScreen = await waitForScreen(compactHandle, /line-five/u);
  assert.match(compactScreen, /line-one/u);
  assert.match(compactScreen, /line-five/u);
  compactHandle.detach();
  await compactHandle.done;
});

function cardFence(card: unknown): string {
  return ['```farmslot-card', JSON.stringify(card), '```'].join('\n');
}

test('ChatInteractiveCardComponent renders all 8 farmslot-card kinds safely at narrow and wide widths with mouse hit zones', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'farmslot-visual-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const choiceCard: InteractiveChoiceCard = {
    version: 1,
    kind: 'choice',
    id: 'ch-1',
    title: 'Select deployment target',
    detail: 'Pick where to roll out first.',
    questions: [
      {
        id: 'env',
        prompt: 'Target environment?',
        options: [
          { label: 'Staging', description: 'Verify smoke tests first', recommended: true },
          { label: 'Production', badge: 'live' },
        ],
      },
    ],
  };
  const confirmCard: InteractiveConfirmCard = {
    version: 1,
    kind: 'confirm',
    id: 'cf-1',
    title: 'Publish CLI package',
    severity: 'warning',
    steps: ['Run workspace tests', 'Publish @farmslot/cli to npm'],
    confirmLabel: 'Publish now',
    cancelLabel: 'Hold off',
  };
  const dispatchCard: InteractiveDispatchCard = {
    version: 1,
    kind: 'dispatch',
    id: 'dp-1',
    title: 'Launch PR review worker',
    project: 'farmslot',
    task: 'PR #2710',
    flow: 'review-pr',
    machine: 'macpro',
    runner: 'codex',
    model: 'gpt-5.4',
  };
  const reviewGateCard: InteractiveReviewGateCard = {
    version: 1,
    kind: 'review-gate',
    id: 'rg-1',
    title: 'Ready to publish PR #2710',
    runId: 'run-abc123',
    decisionId: 'dec-99',
    ticket: 'F420',
    costLabel: '$0.18',
    statusBadge: 'awaiting-review',
    claims: [
      { id: 'c1', label: 'Unit tests green', verdict: 'proven' },
      { id: 'c2', label: 'Visual check', verdict: 'awaiting-review' },
    ],
    actions: [
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'request-changes', label: 'Request changes', tone: 'danger' },
    ],
  };
  const diffCard: InteractiveDiffCard = {
    version: 1,
    kind: 'diff',
    id: 'df-1',
    title: 'TUI card changes',
    summary: { filesChanged: 2, additions: 42, deletions: 7 },
    files: [
      {
        path: 'packages/cli/src/tui/chat-pi-tui.ts',
        status: 'modified',
        additions: 30,
        deletions: 7,
        snippet: '@@ -10,3 +10,4 @@\n-old line\n+new line\n context',
      },
      {
        path: 'packages/cli/src/tui/chat-interactive-cards.ts',
        status: 'added',
        additions: 12,
        deletions: 0,
      },
    ],
  };
  const visualCard: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-arch',
    title: 'Streaming Pipeline Architecture',
    summary: 'Data flow from gateway delta frames to pi-tui components.',
    height: 420,
    annotatable: true,
    html: '<svg viewBox="0 0 200 80"><rect width="200" height="80" fill="#12121a"/><text x="10" y="40">Flow</text></svg><script>alert(1)</script>',
  };
  const mediaCard: InteractiveMediaCard = {
    version: 1,
    kind: 'media',
    id: 'med-1',
    title: 'Recorded Evidence',
    items: [
      {
        kind: 'image',
        label: 'Before screenshot',
        caption: 'Initial state',
        runId: 'run-abc123',
        artifactPath: 'evidence/before.png',
      },
      {
        kind: 'video',
        label: 'Walkthrough clip',
        runId: 'run-abc123',
        artifactPath: 'evidence/demo.mp4',
      },
    ],
  };
  const navigateCard: InteractiveNavigateCard = {
    version: 1,
    kind: 'navigate',
    id: 'nav-1',
    title: 'Jump to Run Details',
    links: [
      {
        label: 'Open Evidence Tab',
        description: 'Inspect screenshots & logs',
        target: { view: 'run', runId: 'run-abc123', tab: 'evidence' },
      },
      {
        label: 'Fleet Slot fs-1',
        target: { view: 'slot', slotId: 'fs-1', tab: 'diff' },
      },
    ],
  };

  const exported = exportVisualCardHtml(visualCard, { cardKey: 'k-vis', dir });
  assert.ok(exported.filePath.startsWith(dir));
  assert.ok(exported.fileUrl.startsWith('file://'));
  const writtenHtml = readFileSync(exported.filePath, 'utf8');
  assert.match(writtenHtml, /Content-Security-Policy/u);
  assert.match(writtenHtml, /<svg viewBox="0 0 200 80">/u);
  assert.doesNotMatch(writtenHtml, /alert\(1\)/u);
  if (process.platform !== 'win32') {
    const mode = statSync(exported.filePath).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  const allCards = [
    choiceCard,
    confirmCard,
    dispatchCard,
    reviewGateCard,
    diffCard,
    visualCard,
    mediaCard,
    navigateCard,
  ] as const;

  // Verify ultra-narrow (10, 16), narrow (44), and wide (120) terminal widths NEVER overflow.
  for (const width of [10, 16, 44, 120]) {
    for (const card of allCards) {
      const actions: ChatCardUiAction[] = [];
      const comp = new ChatInteractiveCardComponent({
        card,
        cardKey: `test:${card.kind}`,
        phase: 'open',
        isActive: true,
        gatewayUrl: 'ws://macpro.local:7801/ws',
        diffExpanded: card.kind === 'diff',
        visualExport: card.kind === 'visual' ? exported : undefined,
        onAction: (a) => actions.push(a),
      });
      const lines = comp.render(width);
      assert.ok(lines.length >= 2, `card ${card.kind} should render at width ${width}`);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `card ${card.kind} exceeded width ${width}: ${visibleWidth(line)}`,
        );
      }
      if (width < 44) continue;
      const plain = stripTerminalSequences(lines.join('\n'));
      assert.match(plain, new RegExp(card.title.slice(0, 12), 'u'));
      if (card.kind === 'visual') {
        assert.match(plain, /\[VISUAL\]/u);
        assert.match(plain, /height: 420px/u);
        assert.match(plain, /\[o\] Open in browser/u);
        assert.ok(
          lines.join('\n').includes('\x1b]8;;file://'),
          'visual card must emit OSC-8 file:// link',
        );
      }
      if (card.kind === 'diff') {
        assert.match(plain, /\+42/u);
        assert.match(plain, /-7/u);
        assert.match(plain, /\+new line/u);
      }
      if (card.kind === 'media' || card.kind === 'navigate') {
        assert.ok(
          lines.join('\n').includes('\x1b]8;;http://macpro.local:7801/'),
          `${card.kind} card must emit OSC-8 gateway link`,
        );
      }
      // Verify mouse click on action row triggers callback.
      const clickRow = lines.findIndex((l) => {
        const s = stripTerminalSequences(l);
        return (
          s.includes('[1]') ||
          s.includes('[1/y]') ||
          s.includes('[y]') ||
          s.includes('[o]') ||
          s.includes('[d]')
        );
      });
      assert.ok(clickRow >= 0, `card ${card.kind} should have clickable row`);
      const rowText = stripTerminalSequences(lines[clickRow]!);
      const clickX = Math.max(4, rowText.indexOf('[') + 1);
      const pressRes = comp.handleMouse({
        type: 'press',
        button: 'left',
        x: clickX,
        y: clickRow,
        screenX: clickX,
        screenY: clickRow,
        width,
        height: lines.length,
        shift: false,
        ctrl: false,
        alt: false,
      });
      assert.equal(pressRes?.handled, true);
      comp.handleMouse({
        type: 'click',
        button: 'left',
        x: clickX,
        y: clickRow,
        screenX: clickX,
        screenY: clickRow,
        width,
        height: lines.length,
        shift: false,
        ctrl: false,
        alt: false,
      });
      assert.equal(actions.length, 1, `card ${card.kind} click should emit 1 action`);
    }
  }
});

test('pi-tui handles interactive choice, confirm, dispatch, review-gate, diff, and visual cards with Command Center reply parity and strict shortcut priority', async (t) => {
  const visualDir = mkdtempSync(join(tmpdir(), 'farmslot-chat-vis-'));
  t.after(() => rmSync(visualDir, { recursive: true, force: true }));

  const session = makeSession({ name: 'cards-demo', state: 'idle' });
  const sentTexts: string[] = [];
  const approvalCalls: Array<{ requestId: string; decision: string }> = [];
  const openedTargets: string[] = [];
  let failOpen = false;
  let emitEvent: ((frame: EventFrame) => void) | undefined;
  let seq = 0;

  const choiceCard: InteractiveChoiceCard = {
    version: 1,
    kind: 'choice',
    id: 'ch-live',
    title: 'Choose runtime',
    questions: [
      {
        id: 'runtime',
        prompt: 'Which runtime?',
        options: [{ label: 'Node 22' }, { label: 'Node 24' }],
      },
    ],
  };
  const confirmCard: InteractiveConfirmCard = {
    version: 1,
    kind: 'confirm',
    id: 'cf-live',
    title: 'Deploy gateway',
    steps: ['Build workspace', 'Restart service'],
    confirmLabel: 'Deploy',
    cancelLabel: 'Abort',
  };
  const dispatchCard: InteractiveDispatchCard = {
    version: 1,
    kind: 'dispatch',
    id: 'dp-live',
    title: 'Dispatch QA run',
    project: 'farmslot',
    task: 'PR #2710',
    flow: 'qa',
    slot: 'fs-1',
  };
  const reviewGateCard: InteractiveReviewGateCard = {
    version: 1,
    kind: 'review-gate',
    id: 'rg-live',
    title: 'Ship PR #2710',
    runId: 'run-777',
    decisionId: 'dec-77',
    claims: [{ id: 'c1', label: 'All tests pass', verdict: 'proven' }],
    actions: [
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'request-changes', label: 'Request changes', tone: 'danger' },
    ],
  };
  const diffCard: InteractiveDiffCard = {
    version: 1,
    kind: 'diff',
    id: 'df-live',
    title: 'Patch summary',
    summary: { filesChanged: 1, additions: 5, deletions: 2 },
    files: [
      {
        path: 'src/index.ts',
        status: 'modified',
        additions: 5,
        deletions: 2,
        snippet: '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;',
      },
    ],
  };
  const visualCard: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-live',
    title: 'Architecture Diagram',
    summary: 'Live card flow',
    height: 320,
    annotatable: true,
    html: '<svg><circle cx="20" cy="20" r="10"/></svg>',
  };

  const pushAssistantTurn = (
    commandId: string,
    text: string,
    pendingRequests: NativeSessionEvent[] = [],
  ): void => {
    seq += 1;
    const ev: NativeSessionEvent = {
      sessionId: session.id,
      sequence: seq,
      generation: session.generation,
      at: '2026-12-03T00:00:05Z',
      type: 'text.delta',
      commandId,
      text,
    };
    const delta: NativeSessionDeltaPayload = {
      subscriptionId: `sub-${session.id}`,
      kind: 'delta',
      cursor: {
        executionNodeId: 'local',
        hostGeneration: 'h1',
        sessionId: session.id,
        generation: session.generation,
        sequence: seq,
      },
      page: {
        cursor: seq,
        session,
        events: [ev],
        pendingRequests,
      },
    };
    emitEvent?.({ type: 'event', event: Events.NATIVE_SESSION_DELTA, payload: delta });
  };

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        seq = 1;
        return makeSubscribeResult(session, [
          {
            sessionId: session.id,
            sequence: 1,
            generation: session.generation,
            at: '2026-12-03T00:00:01Z',
            type: 'text.delta',
            commandId: 't-choice',
            text: `Pick one:\n${cardFence(choiceCard)}`,
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string; text: string };
        sentTexts.push(p.text);
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      if (method === Methods.NATIVE_SESSION_RESPOND) {
        const p = params as { requestId: string; decision: string };
        approvalCalls.push(p);
        return { responded: true } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) {
        return {
          runners: [
            {
              runner: 'claude',
              models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
              defaultModel: 'claude-sonnet-4-6',
              modes: ['default'],
            },
          ],
          contexts: [],
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected RPC: ${method}`);
    },
    onEvent(handler) {
      emitEvent = handler;
      return () => {
        emitEvent = undefined;
      };
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const terminal = new VirtualTerminal(110, 36);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://macpro.local:7801/ws',
    initialSession: session,
    terminal,
    visualCardDir: visualDir,
    openExternal: async (target) => {
      openedTargets.push(target);
      if (failOpen) return { ok: false, error: 'xdg-open not found' };
      return { ok: true };
    },
  });

  // 1. Choice card renders bordered box; typing '1 item' on an empty composer MUST NOT be stolen!
  await waitForScreen(handle, /\[CHOICE\]/u);
  terminal.type('1 item');
  terminal.send('\r');
  await waitForScreen(handle, /accepted/u);
  assert.equal(sentTexts.at(-1), '1 item');

  // Enter explicit Card Focus via Tab -> shows indicator, Esc exits back to composer; Tab + '2' submits!
  terminal.send('\t');
  await waitForScreen(handle, /\[Card Focus: choice · Esc to type\]/u);
  terminal.send('\x1b');
  await waitForScreen(handle, /returned to composer/u);
  terminal.send('\t');
  await waitForScreen(handle, /\[Card Focus: choice · Esc to type\]/u);
  terminal.send('2');
  await waitForScreen(handle, /Node 24/u);
  assert.equal(sentTexts.at(-1), formatChoiceCardReply(choiceCard, { runtime: ['Node 24'] }));

  // 2. Native approval.requested STRICTLY outranks active confirm card (both keyboard & mouse & /card)!
  const pendingApproval: NativeSessionEvent = {
    sessionId: session.id,
    sequence: 99,
    generation: session.generation,
    at: '2026-12-03T00:00:06Z',
    type: 'approval.requested',
    request: { id: 'req-native-1', title: 'Run rm -rf build' },
  };
  pushAssistantTurn('t-confirm', cardFence(confirmCard), [pendingApproval]);
  await waitForScreen(handle, /Approval required: Run rm -rf build/u);
  const sentBeforeApproval = sentTexts.length;
  // Attempt clicking the confirm card button via SGR mouse sequence while native approval is active!
  const screenLines = handle.tui.getScreenLines().map((l) => stripTerminalSequences(l));
  const confirmBtnRow = screenLines.findIndex((l) => l.includes('[y] Confirm · Deploy'));
  assert.ok(
    confirmBtnRow >= 0,
    'expected [y] Confirm · Deploy button on screen for mouse guard test',
  );
  const col = screenLines[confirmBtnRow]!.indexOf('[y] Confirm · Deploy') + 2;
  const row1 = confirmBtnRow + 1;
  terminal.send(`\x1b[<0;${col};${row1}M`);
  terminal.send(`\x1b[<0;${col};${row1}m`);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    sentTexts.length,
    sentBeforeApproval,
    'mouse click on card must not bypass active native approval',
  );
  terminal.send('y');
  await waitForScreen(handle, /approved request/u);
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0]!.requestId, 'req-native-1');
  assert.equal(
    sentTexts.length,
    sentBeforeApproval,
    'native approval must block confirm card hotkey',
  );

  // Clear pending approval, verify typing "no instead" is NOT swallowed, then Ctrl+K + 'y' confirms!
  pushAssistantTurn('t-confirm', '', []);
  await new Promise((r) => setTimeout(r, 20));
  terminal.type('no instead');
  terminal.send('\r');
  await waitForScreen(handle, /accepted/u);
  assert.equal(sentTexts.at(-1), 'no instead');

  terminal.send('\x0b'); // Ctrl+K enters Card Focus
  await waitForScreen(handle, /\[Card Focus: confirm · Esc to type\]/u);
  terminal.send('y');
  await waitForScreen(handle, /Deploy \(accepted\)/u);
  assert.equal(sentTexts.at(-1), formatConfirmCardReply(confirmCard, { decision: 'confirm' }));

  // 3. Dispatch card: stray Enter on empty composer MUST NOT dispatch; Card Focus + 'y' dispatches!
  pushAssistantTurn('t-dispatch', cardFence(dispatchCard));
  await waitForScreen(handle, /\[DISPATCH\]/u);
  const sentBeforeStrayEnter = sentTexts.length;
  terminal.send('\r');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(sentTexts.length, sentBeforeStrayEnter, 'stray Enter must not dispatch');
  terminal.send('\t');
  await waitForScreen(handle, /\[Card Focus: dispatch · Esc to type\]/u);
  terminal.send('y');
  await waitForScreen(handle, /PR #2710/u);
  assert.equal(
    sentTexts.at(-1),
    formatDispatchCardReply(dispatchCard, {
      project: 'farmslot',
      task: 'PR #2710',
      flow: 'qa',
      slot: 'fs-1',
    }),
  );

  // 4. Review-gate card: typing "yeah wait" on empty composer is NOT swallowed; Card Focus + '2' submits!
  pushAssistantTurn('t-gate', cardFence(reviewGateCard));
  await waitForScreen(handle, /\[REVIEW-GATE\]/u);
  terminal.type('yeah wait');
  terminal.send('\r');
  await waitForScreen(handle, /accepted/u);
  assert.equal(sentTexts.at(-1), 'yeah wait');

  terminal.send('\t');
  await waitForScreen(handle, /\[Card Focus: review-gate · Esc to type\]/u);
  terminal.send('2');
  await waitForScreen(handle, /Request changes \(accepted\)/u);
  assert.equal(
    sentTexts.at(-1),
    formatReviewGateCardReply(reviewGateCard, {
      actionId: 'request-changes',
      actionLabel: 'Request changes',
    }),
  );

  // 5. Diff card: typing "does this work" is NOT swallowed; Card Focus + 'd' toggles hunks, /diff collapses!
  pushAssistantTurn('t-diff', cardFence(diffCard));
  await waitForScreen(handle, /\[DIFF\]/u);
  assert.doesNotMatch(screenText(handle), /const a = 2;/u);
  terminal.type('does this work');
  terminal.send('\r');
  await waitForScreen(handle, /accepted/u);
  assert.equal(sentTexts.at(-1), 'does this work');
  assert.doesNotMatch(screenText(handle), /const a = 2;/u);

  terminal.send('\t');
  await waitForScreen(handle, /\[Card Focus: diff · Esc to type\]/u);
  terminal.send('d');
  await waitForScreen(handle, /const a = 2;/u);
  terminal.send('\x1b');
  await waitForScreen(handle, /returned to composer/u);
  terminal.type('/diff');
  terminal.send('\r');
  await waitForScreen(handle, /collapsed diff hunks/u);

  // 6. Visual card: typing "ok thanks" is NOT swallowed; Card Focus + 'o' opens browser; detach cleans temp dir!
  pushAssistantTurn('t-visual', cardFence(visualCard));
  await waitForScreen(handle, /\[VISUAL\]/u);
  terminal.type('ok thanks');
  terminal.send('\r');
  await waitForScreen(handle, /accepted/u);
  assert.equal(sentTexts.at(-1), 'ok thanks');
  assert.equal(openedTargets.length, 0, 'typing "ok thanks" must not open visual card');

  terminal.send('\t');
  await waitForScreen(handle, /\[Card Focus: visual · Esc to type\]/u);
  terminal.send('o');
  await waitForScreen(handle, /opened visual card in browser/u);
  assert.equal(openedTargets.length, 1);
  const exportedVisualPath = openedTargets[0]!;
  assert.ok(exportedVisualPath.startsWith(visualDir));
  assert.match(readFileSync(exportedVisualPath, 'utf8'), /<circle cx="20" cy="20" r="10"/u);
  terminal.send('\x1b');
  await waitForScreen(handle, /returned to composer/u);

  failOpen = true;
  terminal.type('/open');
  terminal.send('\r');
  await waitForScreen(handle, /visual HTML saved \(xdg-open not found\)/u);

  // 7. /model slash command reports current runner/model and catalog models.
  terminal.type('/model');
  terminal.send('\r');
  await waitForScreen(handle, /Model: claude\/claude-sonnet-4-6/u);
  assert.match(screenText(handle), /claude-opus-4-6/u);

  handle.detach();
  await handle.done;
  assert.equal(
    existsSync(exportedVisualPath),
    false,
    'private visual card temp directory must be cleaned up on TUI detach',
  );
});

test('live telemetry tracks streaming tok/s, TTFT, active tool elapsed timer, task context badge, and new slash autocomplete commands', async (t) => {
  // Unit assertions on slash command parsing & autocomplete
  assert.deepEqual(parseChatComposerInput('/open'), { kind: 'open' });
  assert.deepEqual(parseChatComposerInput('/open 2'), { kind: 'open', index: 2 });
  assert.deepEqual(parseChatComposerInput('/card 1'), { kind: 'card', arg: '1' });
  assert.deepEqual(parseChatComposerInput('/diff'), { kind: 'diff' });
  assert.deepEqual(parseChatComposerInput('/model list'), { kind: 'model', arg: 'list' });

  const provider = createChatSlashAutocompleteProvider();
  const signal = new AbortController().signal;
  const openSuggestions = await provider.getSuggestions(['/op'], 0, 3, { signal });
  assert.ok(openSuggestions?.items.some((i) => i.value === 'open'));
  const cardSuggestions = await provider.getSuggestions(['/ca'], 0, 3, { signal });
  assert.ok(cardSuggestions?.items.some((i) => i.value === 'card'));
  const modelSuggestions = await provider.getSuggestions(['/mo'], 0, 3, { signal });
  assert.ok(modelSuggestions?.items.some((i) => i.value === 'model'));

  // Unit assertions on telemetry formatting & tracker
  assert.equal(formatTokensPerSecond(74.4), '⚡ 74 tok/s');
  assert.equal(formatTokensPerSecond(6.25), '⚡ 6.3 tok/s');
  assert.equal(formatTtft(320), 'TTFT 320ms');
  assert.equal(formatTtft(1450), 'TTFT 1.5s');
  assert.equal(formatElapsedDuration(6400), '6.4s');
  assert.equal(formatElapsedDuration(72_000), '1m12s');

  const session = makeSession({
    name: 'telemetry-live',
    state: 'running',
    workerLeaseId: 'lease-12345678',
  });
  let clockMs = Date.parse('2026-12-03T00:00:00.000Z');
  const tracker = new ChatTelemetryTracker(() => clockMs);
  const baseEvents: NativeSessionEvent[] = [
    {
      sessionId: session.id,
      sequence: 1,
      generation: session.generation,
      at: '2026-12-03T00:00:00.000Z',
      type: 'command.submitted',
      commandId: 'cmd-t1',
      text: 'Run build',
    },
  ];
  tracker.observeEvents(baseEvents);
  clockMs += 500;
  const delta1: NativeSessionEvent = {
    sessionId: session.id,
    sequence: 2,
    generation: session.generation,
    at: '2026-12-03T00:00:00.500Z',
    type: 'text.delta',
    commandId: 'cmd-t1',
    text: 'a'.repeat(160), // 40 est tokens
  };
  tracker.observeEvents([...baseEvents, delta1]);
  clockMs += 500;
  const delta2: NativeSessionEvent = {
    sessionId: session.id,
    sequence: 3,
    generation: session.generation,
    at: '2026-12-03T00:00:01.000Z',
    type: 'text.delta',
    commandId: 'cmd-t1',
    text: 'b'.repeat(160), // +40 est tokens -> 80 tokens over 0.5s = 160 tok/s
  };
  tracker.observeEvents([...baseEvents, delta1, delta2]);
  const metrics = computeEventBasedTurnTelemetry([...baseEvents, delta1, delta2], true);
  assert.equal(metrics.ttftMs, 500);
  assert.ok((metrics.tokensPerSecond ?? 0) > 50);

  // End-to-end pi-tui render of tok/s, TTFT, running tool elapsed timer, and task context badge.
  let emitEvent: ((frame: EventFrame) => void) | undefined;
  const toolStartIso = '2026-12-03T00:00:00.000Z';
  let uiClockMs = Date.parse('2026-12-03T00:00:06.400Z');
  const connection: GatewayConnection = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(session, [
          {
            sessionId: session.id,
            sequence: 1,
            generation: session.generation,
            at: toolStartIso,
            type: 'command.submitted',
            commandId: 'c-live',
            text: 'Run tests',
          },
          {
            sessionId: session.id,
            sequence: 2,
            generation: session.generation,
            at: '2026-12-03T00:00:00.800Z',
            type: 'text.delta',
            commandId: 'c-live',
            text: 'Running test suite now...',
          },
          {
            sessionId: session.id,
            sequence: 3,
            generation: session.generation,
            at: toolStartIso,
            type: 'tool.started',
            commandId: 'c-live',
            nativeId: 'tool-1',
            tool: { name: 'Bash', command: 'yarn test', status: 'running' },
          },
          {
            sessionId: session.id,
            sequence: 4,
            generation: session.generation,
            at: '2026-12-03T00:00:01.800Z',
            type: 'turn.usage',
            commandId: 'c-live',
            usage: { tokensPerSecond: 74, outputTokens: 120 },
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected RPC: ${method}`);
    },
    onEvent(handler) {
      emitEvent = handler;
      return () => {
        emitEvent = undefined;
      };
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const terminal = new VirtualTerminal(130, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    slotBySessionKey: new Map([[`${session.executionNodeId}:${session.id}`, 'fs-2']]),
    taskBySessionKey: new Map([[`${session.executionNodeId}:${session.id}`, 'farmslot']]),
    terminal,
    now: () => uiClockMs,
  });

  const liveScreen = await waitForScreen(handle, /⏳ Bash 6\.4s/u);
  assert.match(liveScreen, /⚡ 74 tok\/s/u);
  assert.match(liveScreen, /TTFT 800ms/u);
  assert.match(liveScreen, /\[fs-2\]/u);
  assert.match(liveScreen, /\[farmslot\]/u);

  // Transition tool + turn to completed -> running tool timer clears cleanly while last-turn tok/s remains.
  emitEvent?.({
    type: 'event',
    event: Events.NATIVE_SESSION_DELTA,
    payload: {
      subscriptionId: `sub-${session.id}`,
      kind: 'delta',
      cursor: {
        executionNodeId: 'local',
        hostGeneration: 'h1',
        sessionId: session.id,
        generation: session.generation,
        sequence: 6,
      },
      page: {
        cursor: 6,
        session: { ...session, state: 'idle' },
        events: [
          {
            sessionId: session.id,
            sequence: 5,
            generation: session.generation,
            at: '2026-12-03T00:00:07.000Z',
            type: 'tool.completed',
            commandId: 'c-live',
            nativeId: 'tool-1',
            tool: { name: 'Bash', status: 'completed' },
          },
          {
            sessionId: session.id,
            sequence: 6,
            generation: session.generation,
            at: '2026-12-03T00:00:07.500Z',
            type: 'turn.completed',
            commandId: 'c-live',
            status: 'completed',
          },
        ],
        pendingRequests: [],
      },
    } satisfies NativeSessionDeltaPayload,
  });

  const idleScreen = await waitForScreen(handle, /● idle/u);
  assert.doesNotMatch(idleScreen, /⏳ Bash/u);
  assert.match(idleScreen, /⚡ 74 tok\/s/u);

  handle.detach();
  await handle.done;
});

test('visual export store creates 0700 private dir, exclusive 0600 unique files, cleans up on dispose, and win32 opener avoids cmd.exe', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'farmslot-vis-parent-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));

  const store = createVisualCardExportStore(parent);
  const visual: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-sec',
    title: 'Security Check',
    annotatable: true,
    html: '<div>Safe visual</div>',
  };

  const first = store.exportCard(visual, { cardKey: 'c1' });
  const second = store.exportCard(visual, { cardKey: 'c1' });
  assert.notEqual(first.filePath, second.filePath, 'repeated exports must use unique wx filenames');
  assert.equal(first.dir, second.dir);
  assert.ok(first.dir.startsWith(parent));
  assert.notEqual(first.dir, parent, 'must create isolated mkdtempSync subdir inside parent');

  if (process.platform !== 'win32') {
    assert.equal(statSync(first.dir).mode & 0o777, 0o700);
    assert.equal(statSync(first.filePath).mode & 0o777, 0o600);
    assert.equal(statSync(second.filePath).mode & 0o777, 0o600);
  }

  const privateDir = store.getDir()!;
  assert.equal(existsSync(privateDir), true);
  store.dispose();
  assert.equal(existsSync(privateDir), false, 'dispose must clean up private temp directory');
  assert.equal(store.getDir(), undefined);

  // Windows opener must NEVER invoke cmd.exe on URLs containing `&`.
  const ampUrl = 'http://macpro.local:7801/api/run-artifact?runId=r1&path=a.png&v=abc';
  assert.deepEqual(resolveBrowserOpenCommand(ampUrl, 'win32'), {
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', ampUrl],
  });
  assert.deepEqual(resolveBrowserOpenCommand(ampUrl, 'darwin'), {
    command: 'open',
    args: [ampUrl],
  });
  assert.deepEqual(resolveBrowserOpenCommand(ampUrl, 'linux'), {
    command: 'xdg-open',
    args: [ampUrl],
  });
});

test('telemetry ignores orphaned running tools on interrupted/idle turns and resets cleanly on generation change or sequence reset', async (t) => {
  // 1. Interrupted turn with an uncompleted tool must NOT report an active running tool or tick timer.
  const interruptedTurn = [
    {
      commandId: 'c1',
      assistantText: '',
      tools: [
        {
          nativeId: 't-orphan',
          name: 'Bash',
          status: 'running',
          startedAt: '2026-12-03T00:00:00.000Z',
        },
      ],
      errors: [],
      status: 'interrupted' as const,
    },
  ];
  assert.equal(
    findActiveRunningTool(interruptedTurn, Date.parse('2026-12-03T00:00:10.000Z'), true),
    undefined,
  );
  // Even a turn marked running must not report activeTool when session is idle (`isRunning === false`).
  const runningTurn = [{ ...interruptedTurn[0]!, status: 'running' as const }];
  assert.equal(
    findActiveRunningTool(runningTurn, Date.parse('2026-12-03T00:00:10.000Z'), false),
    undefined,
  );

  // 2. Generation change & sequence reset (seq 50 -> seq 1, 2, 3 on gen-2) must reset tracker so live tok/s works.
  let clockMs = Date.parse('2026-12-03T00:01:00.000Z');
  const tracker = new ChatTelemetryTracker(() => clockMs);
  const gen1Events: NativeSessionEvent[] = [
    {
      sessionId: 's1',
      sequence: 50,
      generation: 'gen-1',
      at: '2026-12-03T00:00:50.000Z',
      type: 'turn.completed',
      commandId: 'old-cmd',
      status: 'completed',
    },
  ];
  tracker.observeEvents(gen1Events);

  // Generation rolls to gen-2 and sequence resets to 1..3.
  const gen2Start: NativeSessionEvent = {
    sessionId: 's1',
    sequence: 1,
    generation: 'gen-2',
    at: '2026-12-03T00:01:00.000Z',
    type: 'command.submitted',
    commandId: 'new-cmd',
    text: 'hello',
  };
  tracker.observeEvents([gen2Start]);
  clockMs += 400;
  const gen2Delta1: NativeSessionEvent = {
    sessionId: 's1',
    sequence: 2,
    generation: 'gen-2',
    at: '2026-12-03T00:01:00.400Z',
    type: 'text.delta',
    commandId: 'new-cmd',
    text: 'x'.repeat(160),
  };
  tracker.observeEvents([gen2Start, gen2Delta1]);
  clockMs += 500;
  const gen2Delta2: NativeSessionEvent = {
    sessionId: 's1',
    sequence: 3,
    generation: 'gen-2',
    at: '2026-12-03T00:01:00.900Z',
    type: 'text.delta',
    commandId: 'new-cmd',
    text: 'y'.repeat(160),
  };
  tracker.observeEvents([gen2Start, gen2Delta1, gen2Delta2]);

  const liveMetrics = tracker.getTelemetry(
    [gen2Start, gen2Delta1, gen2Delta2],
    [
      {
        commandId: 'new-cmd',
        assistantText: 'x'.repeat(160) + 'y'.repeat(160),
        tools: [],
        errors: [],
        status: 'running',
      },
    ],
    true,
  );
  assert.equal(liveMetrics.isStreaming, true);
  assert.equal(liveMetrics.ttftMs, 400);
  assert.ok((liveMetrics.tokensPerSecond ?? 0) > 100);

  // 3. Verify /card on media card forwards bundleDigest/decisionId scope consistently and orphaned tool in interrupted turn renders no ⏳ timer.
  const session = makeSession({ name: 'scope-and-orphan', state: 'idle' });
  const opened: string[] = [];
  const mediaCard: InteractiveMediaCard = {
    version: 1,
    kind: 'media',
    id: 'med-scope',
    title: 'Scoped Evidence',
    items: [
      {
        kind: 'image',
        label: 'Shot 1',
        runId: 'run-9',
        artifactPath: 'evidence/s1.png',
      },
    ],
    openTarget: {
      view: 'run',
      runId: 'run-9',
      tab: 'evidence',
      decisionId: 'dec-scoped',
      bundleDigest: 'a'.repeat(64),
    },
  };
  const mediaCardNoOpenTarget: InteractiveMediaCard = {
    version: 1,
    kind: 'media',
    id: 'med-direct',
    title: 'Direct Media',
    items: [
      {
        kind: 'image',
        label: 'Shot 2',
        runId: 'run-9',
        artifactPath: 'evidence/s2.png',
        decisionId: 'dec-item',
        bundleDigest: 'b'.repeat(64),
      },
    ],
  };
  const connection: GatewayConnection = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return makeSubscribeResult(session, [
          {
            sessionId: session.id,
            sequence: 1,
            generation: session.generation,
            at: '2026-12-03T00:00:01.000Z',
            type: 'tool.started',
            commandId: 'c-interrupted',
            nativeId: 't-orphan',
            tool: { name: 'Bash', command: 'sleep 99', status: 'running' },
          },
          {
            sessionId: session.id,
            sequence: 2,
            generation: session.generation,
            at: '2026-12-03T00:00:02.000Z',
            type: 'turn.completed',
            commandId: 'c-interrupted',
            status: 'interrupted',
          },
          {
            sessionId: session.id,
            sequence: 3,
            generation: session.generation,
            at: '2026-12-03T00:00:03.000Z',
            type: 'text.delta',
            commandId: 'c-media',
            text: `${cardFence(mediaCard)}\n${cardFence(mediaCardNoOpenTarget)}`,
          },
        ]) as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected RPC: ${method}`);
    },
    onEvent() {
      return () => {};
    },
    onClose() {
      return () => {};
    },
    close() {},
  };

  const term = new VirtualTerminal(110, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://macpro.local:7801/ws',
    initialSession: session,
    terminal: term,
    openExternal: async (url) => {
      opened.push(url);
      return { ok: true };
    },
  });

  const screen = await waitForScreen(handle, /Direct Media/u);
  assert.doesNotMatch(
    screen,
    /⏳ Bash/u,
    'interrupted orphaned tool must not show live elapsed timer',
  );

  term.type('/card open');
  term.send('\r');
  await waitForScreen(handle, /opened Direct Media/u);
  assert.equal(opened.length, 1);
  assert.match(opened[0]!, /decisionId=dec-item/u);
  assert.match(opened[0]!, new RegExp(`bundleDigest=${'b'.repeat(64)}`, 'u'));

  handle.detach();
  await handle.done;
});

test('ChatTelemetryTracker tracks first turn live after seeding on an empty initial snapshot', () => {
  let now = 1_000;
  const tracker = new ChatTelemetryTracker(() => now);
  tracker.observeEvents([]);

  const events: NativeSessionEvent[] = [
    {
      sessionId: 'sess-empty-1',
      sequence: 1,
      generation: 'gen-1',
      at: '',
      type: 'command.submitted',
      commandId: 'c-first',
      text: 'hello',
    },
  ];
  now = 1_100;
  tracker.observeEvents(events);

  now = 1_450;
  events.push({
    sessionId: 'sess-empty-1',
    sequence: 2,
    generation: 'gen-1',
    at: '',
    type: 'text.delta',
    commandId: 'c-first',
    text: 'a'.repeat(40),
  });
  tracker.observeEvents(events);

  now = 1_950;
  events.push({
    sessionId: 'sess-empty-1',
    sequence: 3,
    generation: 'gen-1',
    at: '',
    type: 'text.delta',
    commandId: 'c-first',
    text: 'b'.repeat(80),
  });
  tracker.observeEvents(events);

  const live = tracker.getTelemetry(events, [], true);
  assert.equal(live.isStreaming, true);
  assert.equal(live.ttftMs, 350);
  assert.ok((live.tokensPerSecond ?? 0) > 10, `expected live tok/s, got ${live.tokensPerSecond}`);
});

test('pi-tui /steer-queued reports the confirmed outcome, surfaces failures with the tray unchanged, and the tray follows deltas', async (t) => {
  const session = makeSession({
    state: 'running',
    capabilities: { ...makeSession().capabilities, steerAllQueued: true },
  });
  const queued = (commandId: string, text: string): NativeCommandReceipt => ({
    generation: session.generation,
    commandId,
    state: 'pending',
    submitted: false,
    accepted: false,
    queued: true,
    text,
  });
  const initial = makeSubscribeResult(session);
  if (initial.kind === 'reset') initial.snapshot.commands = [queued('q-1', 'Alpha follow-up')];
  const calls: { method: string; params: unknown }[] = [];
  let failSteer = true;
  // Host outcomes in order: interrupt-only runner, lost adapter reply, acknowledged mid-turn steer.
  const steerOutcomes: Partial<NativeSessionSteerAllQueuedResult>[] = [
    { queued: true, submitted: false, state: 'pending', accepted: false },
    { submitted: true, state: 'unknown', accepted: false },
    { submitted: true, state: 'accepted', accepted: true },
  ];
  let emitEvent: ((frame: EventFrame) => void) | undefined;
  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) return initial as T;
      if (method === Methods.NATIVE_SESSION_STEER_ALL_QUEUED) {
        if (failSteer)
          throw new Error('A steered message is already interrupting the current turn');
        return {
          steered: true,
          count: 2,
          mergedCommandIds: ['q-1', 'q-2'],
          commandId: 'c-1',
          ...steerOutcomes.shift(),
        } satisfies NativeSessionSteerAllQueuedResult as T;
      }
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent(handler) {
      emitEvent = handler;
      return () => {
        emitEvent = undefined;
      };
    },
    onClose() {
      return () => {};
    },
    close() {},
  };
  // Metadata-only deltas carry receipts without advancing the event cursor.
  const delta = (commands: NativeCommandReceipt[]) =>
    emitEvent?.({
      type: 'event',
      event: Events.NATIVE_SESSION_DELTA,
      payload: {
        subscriptionId: `sub-${session.id}`,
        kind: 'delta',
        cursor: {
          executionNodeId: 'local',
          hostGeneration: 'h1',
          sessionId: session.id,
          generation: session.generation,
          sequence: 0,
        },
        page: { cursor: 0, events: [], commands },
      } satisfies NativeSessionDeltaPayload,
    });

  const terminal = new VirtualTerminal(100, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    terminal,
  });
  await waitForScreen(handle, /1 queued follow-up · \/steer-queued to steer all/u);
  assert.match(screenText(handle), /↳ Alpha follow-up/u);

  // Live: a second message queued by another client grows the tray.
  delta([queued('q-1', 'Alpha follow-up'), queued('q-2', 'Bravo follow-up')]);
  await waitForScreen(handle, /2 queued follow-ups[\s\S]*↳ Bravo follow-up/u);

  const five = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((name, i) =>
    queued(`q-${i + 1}`, `${name} follow-up`),
  );
  delta(five);
  await waitForScreen(handle, /↳ Charlie follow-up\s*\n\s*\+2 more/u);
  delta([queued('q-1', 'Alpha follow-up'), queued('q-2', 'Bravo follow-up')]);
  await waitForScreen(handle, /2 queued follow-ups[\s\S]*↳ Bravo follow-up/u);

  // Failure: the error is surfaced and the tray is unchanged.
  terminal.type('/steer-queued');
  terminal.send('\r');
  const failed = await waitForScreen(handle, /steer-queued failed: A steered message is already/u);
  assert.match(failed, /2 queued follow-ups[\s\S]*↳ Alpha follow-up[\s\S]*↳ Bravo follow-up/u);

  // Success: same RPC and command-id snapshot as Command Center "Steer all"; the notice states
  // only what the host confirmed.
  failSteer = false;
  for (const notice of [
    /interrupting the running turn; merged 2 queued follow-ups run next/u,
    /merged 2 queued follow-ups into one steer; delivery to the running turn is unconfirmed/u,
    /steered 2 queued follow-ups into the running turn/u,
  ]) {
    terminal.type('/steer-queued');
    terminal.send('\r');
    await waitForScreen(handle, notice);
  }
  const steerCalls = calls.filter((c) => c.method === Methods.NATIVE_SESSION_STEER_ALL_QUEUED);
  assert.equal(steerCalls.length, 4);
  assert.deepEqual(steerCalls[1]!.params, {
    sessionId: session.id,
    executionNodeId: 'local',
    commandIds: ['q-1', 'q-2'],
  });

  // The host settles the merged receipts: the tray disappears.
  delta([
    { ...queued('q-1', 'Alpha follow-up'), queued: false, state: 'failed' },
    { ...queued('q-2', 'Bravo follow-up'), queued: false, state: 'failed' },
  ]);
  await waitForScreen(handle, /^(?![\s\S]*↳)/u);

  // Empty queue: local notice, no RPC.
  terminal.type('/steer-queued');
  terminal.send('\r');
  await waitForScreen(handle, /no queued follow-ups to steer/u);
  assert.equal(calls.filter((c) => c.method === Methods.NATIVE_SESSION_STEER_ALL_QUEUED).length, 4);

  handle.detach();
  await handle.done;
});

test('pi-tui shows a steer the runner has not confirmed, then folds it into its turn', async (t) => {
  const session = makeSession({ state: 'running' });
  const event = (
    sequence: number,
    fields: Pick<NativeSessionEvent, 'type'> & Partial<NativeSessionEvent>,
  ): NativeSessionEvent => ({
    sessionId: session.id,
    generation: session.generation,
    sequence,
    at: new Date(sequence * 1000).toISOString(),
    ...fields,
  });
  const events = [
    event(1, { type: 'command.submitted', commandId: 'first', text: 'Run the suite' }),
    event(2, { type: 'turn.started', commandId: 'first', turnId: 'turn-1' }),
    event(3, {
      type: 'command.submitted',
      commandId: 'lane',
      text: 'Stop before the push',
      data: { directSteer: true },
    }),
  ];
  let emitEvent: ((frame: EventFrame) => void) | undefined;
  const handle = startTrackedChatPiTui(t, {
    connection: {
      call: async <T>(): Promise<T> => makeSubscribeResult(session, events) as T,
      onEvent(handler) {
        emitEvent = handler;
        return () => {};
      },
      onClose: () => () => {},
      close() {},
    },
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    terminal: new VirtualTerminal(100, 32),
  });
  await waitForScreen(handle, /You \(unconfirmed\): Stop before the push/u);
  emitEvent?.({
    type: 'event',
    event: Events.NATIVE_SESSION_DELTA,
    payload: {
      subscriptionId: `sub-${session.id}`,
      kind: 'delta',
      cursor: {
        executionNodeId: 'local',
        hostGeneration: 'h1',
        sessionId: session.id,
        generation: session.generation,
        sequence: 4,
      },
      page: {
        cursor: 4,
        events: [event(4, { type: 'command.accepted', commandId: 'lane', turnId: 'turn-1' })],
      },
    } satisfies NativeSessionDeltaPayload,
  });
  const joined = await waitForScreen(handle, /\[steer\] Stop before the push/u);
  assert.doesNotMatch(joined, /unconfirmed/u);
});

test('pi-tui queued tray reflows on resize while the runner waits for approval', async (t) => {
  // `waiting` keeps the telemetry tick off, so only the resize itself can resize the tray.
  const session = makeSession({ state: 'waiting' });
  const approval: NativeSessionEvent = {
    sessionId: session.id,
    sequence: 1,
    generation: session.generation,
    at: '2026-12-03T00:00:01Z',
    type: 'approval.requested',
    request: { id: 'req-1', title: 'Run yarn test' },
  };
  const initial = makeSubscribeResult(session, [approval], [approval]);
  if (initial.kind === 'reset') {
    initial.snapshot.commands = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((name, i) => ({
      generation: session.generation,
      commandId: `q-${i + 1}`,
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: `${name} follow-up`,
    }));
  }
  const connection: GatewayConnection = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) return initial as T;
      if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) return { ok: true } as T;
      throw new Error(`Unexpected method: ${method}`);
    },
    onEvent: () => () => {},
    onClose: () => () => {},
    close() {},
  };
  const terminal = new VirtualTerminal(100, 32);
  const handle = startTrackedChatPiTui(t, {
    connection,
    gatewayUrl: 'ws://test:1',
    initialSession: session,
    terminal,
  });
  await waitForScreen(handle, /Approval required: Run yarn test/u);
  await waitForScreen(handle, /5 queued follow-ups[\s\S]*↳ Charlie follow-up\s*\n\s*\+2 more/u);

  terminal.resize(80, 16);
  const short = await waitForScreen(handle, /↳ Alpha follow-up\s*\n\s*\+4 more/u);
  assert.doesNotMatch(short, /↳ Bravo/u);

  // Below 14 rows only the queued count stays above the editor.
  terminal.resize(80, 12);
  const tiny = await waitForScreen(handle, /^(?![\s\S]*↳)[\s\S]*5 queued follow-ups/u);
  assert.doesNotMatch(tiny, /steer\/queue>/u);

  // In an 8-row pane the count keeps its row while only the editor's bottom border is clipped,
  // then yields it to a fifth draft line so the active line stays visible.
  terminal.resize(80, 8);
  await waitForScreen(handle, /5 queued follow-ups/u);
  for (const line of ['d1', 'd2', 'd3']) {
    terminal.type(line);
    terminal.send('\x1b\r');
  }
  terminal.type('d4');
  await waitForScreen(handle, /5 queued follow-ups[\s\S]*d3\s*│?\s*\n[\s\S]*d4/u);
  terminal.send('\x1b\r');
  terminal.type('d5');
  const cramped = await waitForScreen(handle, /^(?![\s\S]*queued follow-ups)[\s\S]*d5/u);
  assert.match(cramped, /d4\s*│?\s*\n[\s\S]*d5/u);

  terminal.resize(100, 32);
  await waitForScreen(handle, /↳ Charlie follow-up\s*\n\s*\+2 more/u);

  handle.detach();
  await handle.done;
});
