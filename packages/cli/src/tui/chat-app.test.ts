import assert from 'node:assert/strict';
import test from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import {
  type CopilotRuntimeSession,
  type EventFrame,
  Events,
  Methods,
  type NativeSessionDeltaPayload,
  type NativeSessionInfo,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';

import type { GatewayConnection } from '../gateway-client.js';

import { ChatApp } from './chat-app.js';
import {
  buildChatHeaderViewModel,
  buildChatPickerEntries,
  buildChatTranscriptRows,
  cycleChatDisplayMode,
  parseChatComposerInput,
  parseQuestionAnswerInput,
  wrapTranscriptRows,
} from './chat-view-model.js';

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

async function waitForFrame(
  lastFrame: () => string | undefined,
  pattern: RegExp,
  attempts = 50,
): Promise<string> {
  for (let i = 0; i < attempts; i++) {
    const frame = lastFrame() ?? '';
    if (pattern.test(frame)) return frame;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return lastFrame() ?? '';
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
  assert.deepEqual(parseChatComposerInput('/stop'), { kind: 'stop' });
  assert.deepEqual(parseChatComposerInput('hello world'), { kind: 'send', text: 'hello world' });

  // Multi-select and range validation for question answers.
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

  // wrapTranscriptRows splits long lines at terminal width so scroll math accounts for wrapping.
  const wrapped = wrapTranscriptRows(
    [{ key: 'long', kind: 'assistant', text: 'a'.repeat(55) }],
    20,
  );
  assert.equal(wrapped.length, 3);
});

test('ChatApp streams transcript, handles inline approvals, display toggles, and detaches cleanly without closing session', async () => {
  const session = makeSession();
  const calls: Array<{ method: string; params: unknown }> = [];
  let emitEvent: ((frame: EventFrame) => void) | undefined;
  let detached = false;

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        const result: NativeSessionSubscribeResult = {
          subscriptionId: 'sub-1',
          kind: 'reset',
          cursor: {
            executionNodeId: 'local',
            hostGeneration: 'h1',
            sessionId: session.id,
            generation: session.generation,
            sequence: 1,
          },
          snapshot: {
            session,
            events: [
              {
                sessionId: session.id,
                sequence: 1,
                generation: session.generation,
                at: '2026-12-03T00:00:01Z',
                type: 'text.delta',
                commandId: 'c0',
                text: 'Welcome to Farmslot Chat.',
              },
            ],
            cursor: 1,
            hasMore: false,
            commands: [],
            pendingRequests: [],
            historyBefore: 0,
            truncated: false,
          },
        };
        return result as T;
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

  const { lastFrame, stdin, unmount } = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      initialSession: session,
      onDetach: () => {
        detached = true;
      },
    }),
  );

  const initial = await waitForFrame(lastFrame, /Welcome to Farmslot Chat\./u);
  assert.match(initial, /lead/u);
  assert.match(initial, /\[standard\]/u);

  // Push a live approval.requested delta.
  const approvalDelta: NativeSessionDeltaPayload = {
    subscriptionId: 'sub-1',
    kind: 'delta',
    cursor: {
      executionNodeId: 'local',
      hostGeneration: 'h1',
      sessionId: session.id,
      generation: session.generation,
      sequence: 2,
    },
    page: {
      cursor: 2,
      session: { ...session, state: 'waiting' },
      events: [
        {
          sessionId: session.id,
          sequence: 2,
          generation: session.generation,
          at: '2026-12-03T00:00:02Z',
          type: 'approval.requested',
          request: { id: 'req-42', title: 'Run yarn test' },
        },
      ],
      pendingRequests: [
        {
          sessionId: session.id,
          sequence: 2,
          generation: session.generation,
          at: '2026-12-03T00:00:02Z',
          type: 'approval.requested',
          request: { id: 'req-42', title: 'Run yarn test' },
        },
      ],
    },
  };
  emitEvent?.({ type: 'event', event: Events.NATIVE_SESSION_DELTA, payload: approvalDelta });

  const approvalFrame = await waitForFrame(lastFrame, /Approval required: Run yarn test/u);
  assert.match(approvalFrame, /\[y\] Approve/u);

  // Press 'y' to approve inline.
  stdin.write('y');
  await waitForFrame(lastFrame, /approved request/u);
  assert.ok(
    calls.some(
      (c) =>
        c.method === Methods.NATIVE_SESSION_RESPOND &&
        (c.params as { requestId?: string; decision?: string }).requestId === 'req-42' &&
        (c.params as { decision?: string }).decision === 'approve',
    ),
  );

  // Ctrl+O toggles display mode from standard -> verbose.
  stdin.write('\x0f');
  await waitForFrame(lastFrame, /\[verbose\]/u);

  // Ctrl+C detaches WITHOUT calling native.session.close!
  stdin.write('\x03');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(detached, true);
  assert.ok(!calls.some((c) => c.method === Methods.NATIVE_SESSION_CLOSE));
  // Single-tool approval prompt never mutates session-wide approval mode.
  assert.ok(!calls.some((c) => c.method === Methods.NATIVE_SESSION_SET_APPROVAL_MODE));

  unmount();
});

test('ChatApp collects all answers for multi-question requests before calling native.session.respond', async () => {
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
        return {
          subscriptionId: 'sub-q',
          kind: 'reset',
          cursor: {
            executionNodeId: 'local',
            hostGeneration: 'h1',
            sessionId: session.id,
            generation: session.generation,
            sequence: 1,
          },
          snapshot: {
            session,
            events: [questionEvent],
            cursor: 1,
            hasMore: false,
            commands: [],
            pendingRequests: [questionEvent],
            historyBefore: 0,
            truncated: false,
          },
        } as T;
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

  const { lastFrame, stdin, unmount } = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      initialSession: session,
    }),
  );

  await waitForFrame(lastFrame, /Question \(1\/2\): Release options/u);
  stdin.write('1');
  await new Promise((resolve) => setTimeout(resolve, 25));
  stdin.write('\r');
  await waitForFrame(lastFrame, /Question \(2\/2\): Release options/u);
  // Must NOT submit native.session.respond until all questions are answered!
  assert.ok(!calls.some((c) => c.method === Methods.NATIVE_SESSION_RESPOND));

  stdin.write('1,2');
  await new Promise((resolve) => setTimeout(resolve, 25));
  stdin.write('\r');
  await waitForFrame(lastFrame, /submitted 2 answers/u);

  const respondCall = calls.find((c) => c.method === Methods.NATIVE_SESSION_RESPOND);
  assert.deepEqual(respondCall?.params, {
    sessionId: session.id,
    executionNodeId: 'local',
    requestId: 'qreq-1',
    answers: { env: ['staging'], platforms: ['ios', 'android'] },
  });
  unmount();
});

test('chat-view-model parses /start, tags Co-Pilot header, and pins Co-Pilot first in picker without duplication', () => {
  assert.deepEqual(parseChatComposerInput('/start'), { kind: 'start-copilot' });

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

  // Running Co-Pilot pinned first and deduplicated from regular list.
  const runningEntries = buildChatPickerEntries([regular, copilotSession], {
    copilot: runningCopilot,
  });
  assert.equal(runningEntries.length, 2);
  assert.equal(runningEntries[0]!.isCopilot, true);
  assert.equal(runningEntries[0]!.label, '[copilot] ops');
  assert.equal(runningEntries[0]!.statusLabel, 'copilot · running');
  assert.equal(runningEntries[0]!.canStartCopilot, false);
  assert.equal(runningEntries[1]!.label, 'lead');

  // Stopped Co-Pilot pinned first with canStartCopilot=true; respects --node filter.
  const stoppedCopilot = makeCopilotRuntime({
    status: 'stopped',
    nativeSession: undefined,
  });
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

  // Ambiguous Co-Pilot cannot be started directly.
  const ambiguousEntries = buildChatPickerEntries([], {
    copilot: makeCopilotRuntime({ status: 'ambiguous' }),
  });
  assert.equal(ambiguousEntries[0]!.canStartCopilot, false);
});

test('ChatApp picker pins stopped Co-Pilot first and starts it safely on "s" into live streaming view', async () => {
  const regular = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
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
        return {
          subscriptionId: 'sub-cp',
          kind: 'reset',
          cursor: {
            executionNodeId: 'local',
            hostGeneration: 'h1',
            sessionId: startedCopilotNative.id,
            generation: startedCopilotNative.generation,
            sequence: 1,
          },
          snapshot: {
            session: startedCopilotNative,
            events: [
              {
                sessionId: startedCopilotNative.id,
                sequence: 1,
                generation: startedCopilotNative.generation,
                at: '2026-12-03T00:00:01Z',
                type: 'text.delta',
                commandId: 'boot',
                text: 'Co-Pilot ready.',
              },
            ],
            cursor: 1,
            hasMore: false,
            commands: [],
            pendingRequests: [],
            historyBefore: 0,
            truncated: false,
          },
        } as T;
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

  const { lastFrame, stdin, unmount } = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      sessions: [regular, closedCopilotNative],
      copilot: stoppedCopilot,
    }),
  );

  const pickerFrame = await waitForFrame(lastFrame, /copilot · stopped/u);
  assert.match(pickerFrame, /\[copilot\]/u);
  assert.match(pickerFrame, /s:start copilot/u);
  assert.match(pickerFrame, /lead/u);

  // Press 's' on the pinned stopped Co-Pilot entry to start via copilot.start({}).
  stdin.write('s');
  const liveFrame = await waitForFrame(lastFrame, /Co-Pilot ready\./u);
  assert.match(liveFrame, /\[copilot\]/u);
  assert.match(liveFrame, /started Co-Pilot/u);
  const startCall = calls.find((c) => c.method === Methods.COPILOT_START);
  assert.deepEqual(startCall?.params, {});
  unmount();
});

test('ChatApp stopped Co-Pilot view blocks plain send, shows saved history, and surfaces dangerous-confirmation guidance cleanly', async () => {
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
        return {
          subscriptionId: 'sub-hist',
          kind: 'reset',
          cursor: {
            executionNodeId: 'local',
            hostGeneration: 'h1',
            sessionId: closedCopilotNative.id,
            generation: closedCopilotNative.generation,
            sequence: 1,
          },
          snapshot: {
            session: closedCopilotNative,
            events: [
              {
                sessionId: closedCopilotNative.id,
                sequence: 1,
                generation: closedCopilotNative.generation,
                at: '2026-12-03T00:00:01Z',
                type: 'text.delta',
                commandId: 'c-old',
                text: 'Previous Co-Pilot summary.',
              },
            ],
            cursor: 1,
            hasMore: false,
            commands: [],
            pendingRequests: [],
            historyBefore: 0,
            truncated: false,
          },
        } as T;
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

  const { lastFrame, stdin, unmount } = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      initialSession: closedCopilotNative,
      sessions: [closedCopilotNative],
      copilot: stoppedCopilot,
      initialFocusCopilot: true,
    }),
  );

  const histFrame = await waitForFrame(lastFrame, /Previous Co-Pilot summary\./u);
  assert.match(histFrame, /Co-Pilot is stopped/u);
  assert.match(histFrame, /gateway-restarted/u);
  assert.match(histFrame, /Run \/start to start Co-Pilot/u);

  // Typing a message starting with 's' in the stopped-session composer must NOT auto-start Co-Pilot!
  stdin.write('s');
  await new Promise((resolve) => setTimeout(resolve, 25));
  stdin.write('ummarize');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(
    calls.some((c) => c.method === Methods.COPILOT_START),
    false,
  );
  stdin.write('\r');
  await waitForFrame(lastFrame, /Run \/start to start Co-Pilot before sending/u);
  assert.equal(
    calls.some((c) => c.method === Methods.NATIVE_SESSION_SEND),
    false,
  );

  // Running /start when gateway requires dangerous confirmation shows guidance without bypassing safety.
  stdin.write('/start');
  await new Promise((resolve) => setTimeout(resolve, 25));
  stdin.write('\r');
  const errFrame = await waitForFrame(lastFrame, /Explicit dangerous confirmation is required/u);
  assert.match(errFrame, /copilot\.start/u);
  unmount();
});

test('ChatApp observes copilot.runtime.updated when stopped remotely and preserves long names in picker', async () => {
  const copilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000001',
    name: undefined,
    state: 'idle',
  });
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
  const runningCopilot = makeCopilotRuntime({
    status: 'running',
    nativeSession: { sessionId: copilotNative.id, executionNodeId: 'local' },
  });
  const listeners = new Set<(frame: EventFrame) => void>();
  const calls: Array<{ method: string; params: unknown }> = [];

  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        return {
          subscriptionId: 'sub-live',
          kind: 'reset',
          cursor: {
            executionNodeId: 'local',
            hostGeneration: 'h1',
            sessionId: copilotNative.id,
            generation: copilotNative.generation,
            sequence: 1,
          },
          snapshot: {
            session: copilotNative,
            events: [],
            cursor: 1,
            hasMore: false,
            commands: [],
            pendingRequests: [],
            historyBefore: 0,
            truncated: false,
          },
        } as T;
      }
      if (method === Methods.COPILOT_START) {
        return {
          session: runningCopilot,
          nativeSession: copilotNative,
          reused: false,
          reconnected: false,
        } as T;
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

  // Picker keeps long session names distinguishable without truncating at 18 chars.
  const pickerRender = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      sessions: [longAlpha, longBeta],
    }),
  );
  const pickerFrame = await waitForFrame(pickerRender.lastFrame, /release-validation-beta/u);
  assert.match(pickerFrame, /release-validation-alpha/u);
  assert.match(pickerFrame, /release-validation-beta/u);
  pickerRender.unmount();

  // Attached Co-Pilot receives remote stop event + closed native delta, updates banner to stopped, and accepts /start.
  const { lastFrame, stdin, unmount } = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      initialSession: copilotNative,
      sessions: [copilotNative],
      copilot: runningCopilot,
    }),
  );
  await waitForFrame(lastFrame, /\[copilot\]/u);
  const stopEvent: EventFrame = {
    type: 'event',
    event: Events.COPILOT_RUNTIME_UPDATED,
    payload: {
      session: makeCopilotRuntime({
        status: 'stopped',
        nativeSession: { sessionId: copilotNative.id, executionNodeId: 'local' },
        terminalReason: 'stopped-by-operator',
      }),
    },
  };
  for (const fn of listeners) fn(stopEvent);
  const stoppedFrame = await waitForFrame(lastFrame, /Co-Pilot is stopped/u);
  assert.match(stoppedFrame, /stopped-by-operator/u);

  stdin.write('/start');
  await new Promise((resolve) => setTimeout(resolve, 25));
  stdin.write('\r');
  await waitForFrame(lastFrame, /started Co-Pilot/u);
  assert.ok(calls.some((c) => c.method === Methods.COPILOT_START));
  unmount();
});

test('ChatApp keeps pending Co-Pilot start from hijacking another chat and reconciles remote fresh-UUID restarts', async () => {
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

  // 1. Start Co-Pilot from picker, navigate into `lead` while start is pending, verify `lead` & its draft stay intact.
  let resolveStart!: (value: unknown) => void;
  const startPending = new Promise((resolve) => {
    resolveStart = resolve;
  });
  const sentTargets: string[] = [];
  const listeners = new Set<(frame: EventFrame) => void>();
  const connection: GatewayConnection = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.COPILOT_START) {
        return (await startPending) as T;
      }
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [lead, newCopilot] } as T;
      }
      if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
        const subId = (params as { sessionId: string }).sessionId;
        const targetSession =
          subId === lead.id ? lead : subId === newCopilot.id ? newCopilot : oldCopilot;
        return {
          subscriptionId: `sub-${subId}`,
          kind: 'reset',
          cursor: {
            executionNodeId: 'local',
            hostGeneration: 'h1',
            sessionId: targetSession.id,
            generation: targetSession.generation,
            sequence: 1,
          },
          snapshot: {
            session: targetSession,
            events: [
              {
                sessionId: targetSession.id,
                sequence: 1,
                generation: targetSession.generation,
                at: '2026-12-03T00:00:01Z',
                type: 'text.delta',
                commandId: 'c0',
                text: `Transcript for ${targetSession.id.slice(-2)}`,
              },
            ],
            cursor: 1,
            hasMore: false,
            commands: [],
            pendingRequests: [],
            historyBefore: 0,
            truncated: false,
          },
        } as T;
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

  const navRender = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      sessions: [lead, oldCopilot],
      copilot: stoppedCopilot,
    }),
  );
  await waitForFrame(navRender.lastFrame, /copilot · stopped/u);
  // Kick off Co-Pilot start in background, then immediately move down to `lead` and attach.
  navRender.stdin.write('s');
  await new Promise((resolve) => setTimeout(resolve, 20));
  navRender.stdin.write('\x1b[B'); // Down arrow
  await new Promise((resolve) => setTimeout(resolve, 20));
  navRender.stdin.write('\r');
  await waitForFrame(navRender.lastFrame, /Transcript for 11/u);
  navRender.stdin.write('stay on lead');
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Now resolve the earlier `copilot.start` — must NOT switch away from `lead` or steal the draft!
  resolveStart({
    session: makeCopilotRuntime({
      status: 'running',
      nativeSession: { sessionId: newCopilot.id, executionNodeId: 'local' },
    }),
    nativeSession: newCopilot,
    reused: false,
    reconnected: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  navRender.stdin.write('\r');
  await waitForFrame(navRender.lastFrame, /accepted/u);
  assert.deepEqual(sentTargets, [lead.id]);
  navRender.unmount();

  // 2. When viewing stopped Co-Pilot and another client starts Co-Pilot with a fresh UUID,
  //    ChatApp reconciles inventory, drops the old snapshot, and attaches to the new UUID.
  const remoteRender = render(
    createElement(ChatApp, {
      connection,
      gatewayUrl: 'ws://test:1',
      initialSession: oldCopilot,
      sessions: [oldCopilot],
      copilot: stoppedCopilot,
      initialFocusCopilot: true,
    }),
  );
  await waitForFrame(remoteRender.lastFrame, /Transcript for 01/u);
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
  const reconciled = await waitForFrame(remoteRender.lastFrame, /Transcript for 99/u);
  assert.match(reconciled, /Co-Pilot restarted on a new session/u);
  remoteRender.unmount();
});
