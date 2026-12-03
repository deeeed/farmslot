import assert from 'node:assert/strict';
import test from 'node:test';

import { render } from 'ink-testing-library';
import { createElement } from 'react';

import {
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
