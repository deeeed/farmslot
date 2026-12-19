import {
  Methods,
  type NativeConversationCursor,
  type NativeConversationReset,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionOutlineResult,
  type NativeSessionOutlineUpdateParams,
} from '@farmslot/protocol';
import {
  createNativeConversationCache,
  type NativeConversationTransport,
} from '@farmslot/protocol/client-cache';

import type { NativeSessionFixture } from '../components/chat/native-session-view.js';
import type {
  NativeSessionApi,
  NativeSessionCommand,
} from '../components/chat/native-workspace.js';

/** What the live stream holds of a long session; everything older is paged in. */
const EVENTS = 10_000;
const LIVE_EVENTS = 400;
const READ_DELAY_MS = 120;
const TOPICS = ['parser', 'scheduler', 'cache', 'renderer', 'importer', 'planner', 'exporter'];

type EventBody = Omit<NativeSessionEvent, 'sessionId' | 'generation' | 'sequence' | 'at'>;

function reply(turn: number, topic: string): string {
  const lines = [
    `The **${topic}** keeps one entry per block, so step ${turn} re-renders only what changed.`,
  ];
  if (turn % 3 === 0)
    lines.push('', '- updated the reducer', '- kept the cursor monotonic', '- removed a copy');
  if (turn % 5 === 0)
    lines.push('', '```ts', `export const ${topic}Step = ${turn};`, 'run(input);', '```');
  if (turn % 11 === 0)
    lines.push('', '| check | result |', '| --- | --- |', '| lint | pass |', `| tests | ${turn} |`);
  return lines.join('\n');
}

function turnEvents(turn: number): EventBody[] {
  const commandId = `command-${turn}`;
  // A topic lasts 40 turns, as one stretch of work does.
  const topic = TOPICS[Math.floor(turn / 40) % TOPICS.length]!;
  const tool = (name: string, command: string, failed = false): EventBody => ({
    type: 'tool.completed',
    commandId,
    nativeId: `${name}-${turn}`,
    tool: {
      name,
      command,
      output: failed ? `FAIL ${topic}.test.ts: expected ${turn}` : 'ok',
      status: failed ? 'failed' : 'completed',
    },
  });
  return [
    { type: 'command.submitted', commandId, text: `Continue the ${topic} work, step ${turn}.` },
    { type: 'text.delta', commandId, text: `Reading the ${topic} module first.` },
    tool('read', `cat src/${topic}.ts`),
    tool('test', `yarn test ${topic}`, turn % 45 === 0),
    ...(turn % 60 === 0
      ? [
          {
            type: 'plan.updated',
            commandId,
            plan: { kind: 'checklist', steps: [{ text: `Ship ${topic}`, status: 'pending' }] },
          } satisfies EventBody,
        ]
      : []),
    {
      type: 'text.delta',
      commandId,
      text:
        turn % 90 === 0
          ? `Opened https://github.com/example/project/pull/${turn} for the ${topic}.`
          : reply(turn, topic),
    },
    { type: 'turn.completed', commandId, status: 'completed' },
  ];
}

/**
 * `#dev/native-session?replay=long`: a 10k-event session paged through the production conversation
 * cache, for scroll, jump and outline checks.
 */
export function createNativeLongFixture(
  base: NativeSessionInfo,
): NativeSessionApi & NativeSessionFixture {
  const session: NativeSessionInfo = { ...base, id: 'fixture-long', state: 'idle', hostPid: 1 };
  localStorage.setItem('farmslot-native:fixture:selected', session.id);
  const events: NativeSessionEvent[] = [];
  for (let turn = 1; events.length < EVENTS; turn += 1)
    for (const body of turnEvents(turn)) {
      const sequence = events.length + 1;
      events.push({
        sessionId: session.id,
        generation: session.generation,
        sequence,
        at: new Date(Date.UTC(2026, 8, 12, 8, 0, sequence * 5)).toISOString(),
        ...body,
      });
    }
  const cursor: NativeConversationCursor = {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    hostGeneration: 'fixture-host',
    generation: session.generation,
    sequence: events.length,
  };
  const live = events.slice(-LIVE_EVENTS);
  const snapshot: NativeConversationReset = {
    session,
    events: live,
    cursor: events.length,
    hasMore: false,
    commands: [],
    pendingRequests: [],
    historyBefore: live[0]!.sequence - 1,
    truncated: live.length < events.length,
  };
  const transport: NativeConversationTransport = {
    subscribe: async () => ({
      kind: 'reset',
      subscriptionId: 'fixture-long',
      cursor,
      snapshot,
    }),
    unsubscribe: async () => undefined,
    onDelta: () => () => undefined,
    async readPage({ after = 0, limit = 200 }) {
      await new Promise((resolve) => setTimeout(resolve, READ_DELAY_MS));
      const page = events.slice(after, after + limit);
      const through = page.at(-1)?.sequence ?? after;
      return {
        session,
        events: page,
        cursor: through,
        hasMore: through < events.length,
        commands: [],
        pendingRequests: [],
      };
    },
  };
  const conversations = createNativeConversationCache(
    transport,
    {
      load: async () => undefined,
      save: async () => undefined,
      forget: async () => undefined,
    },
    () => ({
      id: 'fixture',
      connected: true,
      foreground: true,
      authMode: 'none',
      scope: { gatewayUrl: 'fixture://native-long' },
      capabilities: {
        httpBearerAuth: false,
        voiceInstructionFormatting: false,
        conversationStreaming: 1,
      },
    }),
  ).api;
  let outline: NativeSessionOutlineResult = {
    enabled: false,
    model: 'sample/fast',
    modelSource: 'gateway',
    running: false,
  };
  return {
    async catalog() {
      return {
        runners: [
          {
            runner: session.runner,
            models: [session.model ?? ''],
            defaultModel: session.model ?? '',
            modes: ['default'],
          },
        ],
        contexts: [{ cwd: session.cwd, label: 'Long fixture' }],
      };
    },
    list: async () => ({ sessions: [session] }),
    async read() {
      throw new Error('The long preview reads through its conversation cache.');
    },
    async request<T>(method: NativeSessionCommand, params?: unknown): Promise<T> {
      if (method === Methods.NATIVE_SESSION_OUTLINE_UPDATE) {
        const { model } = params as NativeSessionOutlineUpdateParams;
        if (model !== undefined)
          outline = {
            ...outline,
            model: model ?? 'sample/fast',
            modelSource: model ? 'session' : 'gateway',
          };
      } else if (method !== Methods.NATIVE_SESSION_OUTLINE_GET)
        throw new Error('The long preview is read-only.');
      return outline as T;
    },
    conversations,
  };
}
