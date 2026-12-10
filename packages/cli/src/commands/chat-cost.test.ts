import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  Methods,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';

import type { GatewayClient } from '../gateway-client.js';

import {
  listChatSessions,
  readChatSession,
  renderReadTranscript,
  renderSessionTable,
} from './chat.js';
import { sanitizeTerminalText } from './chat-model.js';

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-sonnet-5',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

test('farmslot chat list surfaces exact and token-estimated live session cost while omitting local-free and unavailable', async () => {
  const exactSession = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'exact-chat',
    runner: 'claude',
    model: 'claude-sonnet-5',
    liveUsage: createLiveSessionUsage({
      runner: 'claude',
      runnerSessionId: 'ns-1',
      model: 'claude-sonnet-5',
      costUsd: 0.42,
      costSource: 'reported',
      totalTokens: 25_000,
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  const estimatedSession = makeSession({
    id: '22222222-2222-4222-8222-222222222222',
    name: 'codex-chat',
    runner: 'codex',
    model: 'gpt-5.3-codex',
    liveUsage: createLiveSessionUsage({
      runner: 'codex',
      runnerSessionId: 'ns-2',
      model: 'gpt-5.3-codex',
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      totalTokens: 1_100_000,
      costUsd: null,
      costSource: 'unavailable',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  const localSession = makeSession({
    id: '33333333-3333-4333-8333-333333333333',
    name: 'local-chat',
    runner: 'pi',
    model: 'local/local-coder-32b',
    liveUsage: createLiveSessionUsage({
      runner: 'pi',
      runnerSessionId: 'ns-3',
      model: 'local/local-coder-32b',
      inputTokens: 10_000,
      outputTokens: 2_000,
      costUsd: 0,
      costSource: 'local-free',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  const unavailableSession = makeSession({
    id: '44444444-4444-4444-8444-444444444444',
    name: 'cursor-chat',
    runner: 'cursor',
    model: 'default',
    liveUsage: createUnavailableLiveSessionUsage({
      runner: 'cursor',
      runnerSessionId: 'ns-4',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });

  const client: Pick<GatewayClient, 'call'> = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_LIST) {
        return {
          sessions: [exactSession, estimatedSession, localSession, unavailableSession],
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      throw Object.assign(new Error('unknown method: copilot.status'), {
        code: 'METHOD_NOT_FOUND',
      });
    },
  };

  const listed = await listChatSessions(client);
  assert.equal(listed.sessions.length, 4);

  // Additive optional fields present only when priced cost is available.
  assert.equal(listed.sessions[0]!.costUsd, 0.42);
  assert.equal(listed.sessions[0]!.costSource, 'reported');
  assert.equal(listed.sessions[0]!.costLabel, '$0.42');

  assert.equal(listed.sessions[1]!.costUsd, 3.15);
  assert.equal(listed.sessions[1]!.costSource, 'estimated');
  assert.equal(listed.sessions[1]!.costLabel, '~$3.15');

  assert.equal(listed.sessions[2]!.costUsd, undefined);
  assert.equal(listed.sessions[2]!.costLabel, undefined);
  assert.equal(listed.sessions[3]!.costUsd, undefined);
  assert.equal(listed.sessions[3]!.costLabel, undefined);

  const table = sanitizeTerminalText(renderSessionTable(listed.sessions));
  assert.match(table, /\bCOST\b/);
  assert.match(table, /\$0\.42/);
  assert.match(table, /~\$3\.15/);
  assert.doesNotMatch(table, /\$0\.00/);

  // When only local/unavailable sessions exist, COST column is omitted cleanly.
  const localOnlyTable = sanitizeTerminalText(
    renderSessionTable([listed.sessions[2]!, listed.sessions[3]!]),
  );
  assert.doesNotMatch(localOnlyTable, /\bCOST\b/);
  assert.doesNotMatch(localOnlyTable, /\$0\.00/);
});

test('farmslot chat read surfaces exact/estimated session cost in summary header and omits local/unavailable', async () => {
  async function runRead(session: NativeSessionInfo, events: NativeSessionEvent[]) {
    const client: Pick<GatewayClient, 'call'> = {
      call: async <T>(method: string): Promise<T> => {
        if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [session] } as T;
        if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
        if (method === Methods.NATIVE_SESSION_READ) {
          return {
            session,
            events,
            cursor: events.length,
            hasMore: false,
            commands: [],
            pendingRequests: [],
          } as T;
        }
        throw Object.assign(new Error('unknown method: copilot.status'), {
          code: 'METHOD_NOT_FOUND',
        });
      },
    };
    const result = await readChatSession(client, session.id);
    return { result, rendered: renderReadTranscript(result) };
  }

  const exact = await runRead(makeSession({ name: 'paid-chat' }), [
    {
      sessionId: '11111111-1111-4111-8111-111111111111',
      sequence: 1,
      generation: 'gen-1',
      at: '2026-12-10T00:00:01.000Z',
      type: 'turn.completed',
      commandId: 'cmd-1',
      status: 'completed',
      usage: { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.42 },
    },
  ]);
  assert.equal(exact.result.session.costUsd, 0.42);
  assert.equal(exact.result.session.costSource, 'reported');
  assert.equal(exact.result.session.costLabel, '$0.42');
  assert.match(exact.rendered, /paid-chat.*\$0\.42/);

  const estimated = await runRead(
    makeSession({ name: 'codex-chat', runner: 'codex', model: 'gpt-5.3-codex' }),
    [
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-10T00:00:01.000Z',
        type: 'turn.usage',
        commandId: 'cmd-1',
        usage: { inputTokens: 1_000_000, outputTokens: 100_000 },
      },
    ],
  );
  assert.equal(estimated.result.session.costUsd, 3.15);
  assert.equal(estimated.result.session.costSource, 'estimated');
  assert.equal(estimated.result.session.costLabel, '~$3.15');
  assert.match(estimated.rendered, /codex-chat.*~\$3\.15/);

  const local = await runRead(
    makeSession({ name: 'local-chat', runner: 'pi', model: 'local/local-coder-32b' }),
    [
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-10T00:00:01.000Z',
        type: 'turn.usage',
        commandId: 'cmd-1',
        usage: { inputTokens: 10_000, outputTokens: 2_000, local: true },
      },
    ],
  );
  assert.equal(local.result.session.costUsd, undefined);
  assert.equal(local.result.session.costLabel, undefined);
  assert.doesNotMatch(local.rendered, /\$0\.00/);

  const unavailable = await runRead(
    makeSession({ name: 'silent-chat', runner: 'cursor', model: 'custom-unlisted' }),
    [],
  );
  assert.equal(unavailable.result.session.costUsd, undefined);
  assert.equal(unavailable.result.session.costLabel, undefined);
  assert.doesNotMatch(unavailable.rendered, /\$/);
});
