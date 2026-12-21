import type { NativeSessionInfo, NativeSessionReadResult } from '@farmslot/protocol';

import type { NativeSessionFixture } from '../components/chat/native-session-view.js';
import type { NativeSessionApi } from '../components/chat/native-workspace.js';

/**
 * `#dev/native-session?replay=mentions`: an answer whose inline code names other listed sessions
 * by unique name, 8-character ID prefix and full ID, beside code that must stay plain: an unknown
 * SHA, a name two sessions share, this conversation's own name and a fenced block. Each session
 * reads its own one-line history, so a peeked or opened session shows which one it is.
 */
export function createNativeMentionsFixture(
  base: NativeSessionInfo,
): NativeSessionApi & NativeSessionFixture {
  const session = (id: string, name: string, executionNodeId = base.executionNodeId) => ({
    ...base,
    id,
    name,
    executionNodeId,
    state: 'idle' as const,
  });
  const own = session('3508416a-be48-40ee-b448-0c8c47aa39f1', 'lead-lane');
  const sessions = [
    own,
    session('68a4ca41-0b6e-4c1f-9d2a-5e7f8a9b0c1d', 'mm-harness-perf-architecture'),
    session('9f1c2b3a-1111-4222-8333-444455556666', 'eval-coverage-lane', 'mini'),
    session('7c0ffee1-1111-4222-8333-444455556666', 'dup-name'),
    session('7c0ffee2-1111-4222-8333-444455556666', 'dup-name', 'mini'),
  ];
  localStorage.setItem('farmslot-native:fixture:selected', own.id);
  const answer = [
    'Perf work is in `mm-harness-perf-architecture`; coverage is `9f1c2b3a` and',
    '`9f1c2b3a-1111-4222-8333-444455556666`. Plain: `deadbeef`, `dup-name`, `lead-lane`, `main`.',
    '',
    '```',
    'mm-harness-perf-architecture',
    '```',
  ].join('\n');
  const page = (target: NativeSessionInfo): NativeSessionReadResult => {
    const event = { sessionId: target.id, generation: target.generation, commandId: 'mentions' };
    return {
      session: target,
      cursor: 3,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      events: [
        {
          ...event,
          sequence: 1,
          at: '2026-12-21T08:00:00Z',
          type: 'command.submitted',
          text: 'Where is the work?',
        },
        {
          ...event,
          sequence: 2,
          at: '2026-12-21T08:00:01Z',
          type: 'text.delta',
          text: target === own ? answer : `This is ${target.name}.`,
        },
        {
          ...event,
          sequence: 3,
          at: '2026-12-21T08:00:02Z',
          type: 'turn.completed',
          status: 'completed',
        },
      ],
    };
  };
  return {
    async catalog() {
      return {
        runners: [{ runner: own.runner, models: [], defaultModel: '', modes: ['default'] }],
        contexts: [{ cwd: own.cwd, label: 'Mentions fixture' }],
      };
    },
    async list() {
      return { sessions };
    },
    async read({ sessionId, executionNodeId, after = 0 }) {
      const target =
        sessions.find(
          (item) => item.id === sessionId && item.executionNodeId === executionNodeId,
        ) ?? own;
      const result = page(target);
      return { ...result, events: result.events.filter((entry) => entry.sequence > after) };
    },
    async request<T>(): Promise<T> {
      throw new Error('This preview is read-only. Use a real session to send or answer.');
    },
  };
}
