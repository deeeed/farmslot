import assert from 'node:assert/strict';
import test from 'node:test';

import { stripTerminalSequences, type Terminal, Text } from '@earendil-works/pi-tui';

import {
  type CopilotRuntimeSession,
  type EventFrame,
  Events,
  Methods,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';

import type { GatewayConnection } from '../gateway-client.js';

import { type ChatPiTuiHandle, type ChatPiTuiOptions, startChatPiTui } from './chat-pi-tui.js';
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
