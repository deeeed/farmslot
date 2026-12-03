import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

import {
  type EventFrame,
  Events,
  Methods,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';

import type { GatewayClient, GatewayConnection } from '../gateway-client.js';

import {
  createChatSession,
  listChatSessions,
  readChatSession,
  registerChatCommand,
  renameChatSession,
  resolveMessageInput,
  sendChatMessage,
  waitForChatTurn,
} from './chat.js';
import {
  describeSendReceipt,
  evaluateChatWaitState,
  formatInteractiveCardsPlainText,
  projectChatTurns,
  resolveChatTarget,
  sanitizeTerminalText,
} from './chat-model.js';

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: '11111111-1111-4111-8111-111111111111',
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

test('resolveChatTarget resolves exact UUID, exact name, unique prefix, and refuses ambiguity', () => {
  const s1 = makeSession({
    id: 'aaaaaaaa-1111-4111-8111-111111111111',
    name: 'lead',
    state: 'idle',
  });
  const s2 = makeSession({
    id: 'aaaaaaab-2222-4222-8222-222222222222',
    name: 'sparks',
    executionNodeId: 'macpro',
    state: 'running',
  });
  const closedLead = makeSession({
    id: 'cccccccc-3333-4333-8333-333333333333',
    name: 'lead',
    state: 'closed',
  });

  // Exact UUID
  assert.equal(resolveChatTarget([s1, s2, closedLead], s2.id).id, s2.id);

  // Exact custom name prefers the single active session over a closed historical one
  assert.equal(resolveChatTarget([s1, s2, closedLead], 'lead').id, s1.id);

  // Unique UUID prefix
  assert.equal(resolveChatTarget([s1, s2], 'aaaaaaab').id, s2.id);

  // Ambiguous UUID prefix fails closed with candidate list
  assert.throws(
    () => resolveChatTarget([s1, s2], 'aaaaaa'),
    (err: unknown) => {
      const rich = err as { code?: string; details?: { candidates?: unknown[] } };
      assert.equal(rich.code, 'CHAT_TARGET_AMBIGUOUS');
      assert.equal(rich.details?.candidates?.length, 2);
      return true;
    },
  );

  // Node filter disambiguates
  assert.equal(resolveChatTarget([s1, s2], 'aaaaaa', { executionNodeId: 'macpro' }).id, s2.id);

  // Missing target fails closed
  assert.throws(
    () => resolveChatTarget([s1, s2], 'missing'),
    (err: unknown) => (err as { code?: string }).code === 'CHAT_TARGET_NOT_FOUND',
  );

  // Alias matching another session's UUID prefix fails closed as ambiguous.
  const aliasMatchesPrefix = makeSession({
    id: 'dddddddd-4444-4444-8444-444444444444',
    name: 'aaaaaaab',
    state: 'idle',
  });
  assert.throws(
    () => resolveChatTarget([s2, aliasMatchesPrefix], 'aaaaaaab'),
    (err: unknown) => (err as { code?: string }).code === 'CHAT_TARGET_AMBIGUOUS',
  );

  // Partial inventory refuses alias/prefix resolution without --node, while still allowing full UUID.
  assert.throws(
    () =>
      resolveChatTarget([s1], 'lead', {
        unavailableExecutionNodes: [{ executionNodeId: 'macpro', message: 'offline' }],
      }),
    (err: unknown) => (err as { code?: string }).code === 'CHAT_INVENTORY_INCOMPLETE',
  );
  assert.equal(
    resolveChatTarget([s1], s1.id, {
      unavailableExecutionNodes: [{ executionNodeId: 'macpro', message: 'offline' }],
    }).id,
    s1.id,
  );
  assert.equal(
    resolveChatTarget([s1], 'lead', {
      executionNodeId: 'local',
      unavailableExecutionNodes: [{ executionNodeId: 'macpro', message: 'offline' }],
    }).id,
    s1.id,
  );
});

test('resolveMessageInput supports --message and --message-file and rejects invalid combinations', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-msg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'prompt.txt');
  writeFileSync(file, 'Check PR status\n');

  assert.equal(resolveMessageInput({ message: 'hello' }), 'hello');
  assert.equal(resolveMessageInput({ messageFile: file }), 'Check PR status\n');

  assert.throws(() => resolveMessageInput({}), { code: 'INVALID_PARAMS' });
  assert.throws(() => resolveMessageInput({ message: 'a', messageFile: file }), {
    code: 'INVALID_PARAMS',
  });
  assert.throws(() => resolveMessageInput({ message: '   ' }), { code: 'INVALID_PARAMS' });
});

test('projectChatTurns merges streaming deltas, tools, and errors, and formats ADR-073 cards', () => {
  const events: NativeSessionEvent[] = [
    {
      sessionId: 's1',
      sequence: 1,
      generation: 'g1',
      at: '2026-12-03T00:00:01Z',
      type: 'command.submitted',
      commandId: 'c1',
      text: 'Run tests',
    },
    {
      sessionId: 's1',
      sequence: 2,
      generation: 'g1',
      at: '2026-12-03T00:00:02Z',
      type: 'tool.started',
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', command: 'yarn test', status: 'running' },
    },
    {
      sessionId: 's1',
      sequence: 3,
      generation: 'g1',
      at: '2026-12-03T00:00:03Z',
      type: 'tool.completed',
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', status: 'completed', output: 'All 12 tests passed' },
    },
    {
      sessionId: 's1',
      sequence: 4,
      generation: 'g1',
      at: '2026-12-03T00:00:04Z',
      type: 'text.delta',
      commandId: 'c1',
      text: 'All green! ',
    },
    {
      sessionId: 's1',
      sequence: 5,
      generation: 'g1',
      at: '2026-12-03T00:00:05Z',
      type: 'text.delta',
      commandId: 'c1',
      text: 'Ready to ship.',
    },
    {
      sessionId: 's1',
      sequence: 6,
      generation: 'g1',
      at: '2026-12-03T00:00:06Z',
      type: 'turn.completed',
      commandId: 'c1',
      status: 'completed',
    },
  ];
  const turns = projectChatTurns(events);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.userText, 'Run tests');
  assert.equal(turns[0]!.assistantText, 'All green! Ready to ship.');
  assert.equal(turns[0]!.tools.length, 1);
  assert.equal(turns[0]!.tools[0]!.status, 'completed');
  assert.equal(turns[0]!.status, 'completed');

  const cardText = [
    'Please confirm:',
    '```farmslot-card',
    JSON.stringify({
      version: 1,
      kind: 'confirm',
      id: 'c-1',
      title: 'Deploy release',
      detail: 'Publishes @farmslot/cli',
      steps: ['Build dist', 'Publish npm'],
    }),
    '```',
  ].join('\n');
  const plain = formatInteractiveCardsPlainText(cardText);
  assert.match(plain, /\[Card: confirm\] Deploy release/);
  assert.match(plain, /Build dist/);
});

test('driver helpers (list, new, rename, send, steer, read, wait) call typed gateway RPCs cleanly', async () => {
  const s1 = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    state: 'idle',
  });
  const calls: Array<{ method: string; params: unknown }> = [];
  let emitEvent: ((frame: EventFrame) => void) | undefined;

  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [s1] } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) {
        return {
          runners: [
            {
              runner: 'claude',
              models: ['claude-sonnet-4-6'],
              defaultModel: 'claude-sonnet-4-6',
              modes: ['default'],
            },
          ],
          contexts: [
            { cwd: '/dev/farmslot', label: 'slot-1', slotId: 'fs-1', executionNodeId: 'local' },
          ],
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_CREATE) {
        const p = params as { name?: string; runner: string; cwd: string };
        return {
          session: makeSession({
            id: '22222222-2222-4222-8222-222222222222',
            name: p.name,
            runner: p.runner,
            cwd: p.cwd,
          }),
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_RENAME) {
        const p = params as { name: string | null };
        s1.name = p.name ?? undefined;
        return { session: { ...s1 } } as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string; delivery?: 'steer' };
        return {
          commandId: p.commandId,
          submitted: true,
          accepted: true,
          state: 'accepted',
          ...(p.delivery === 'steer' ? { steered: true as const } : {}),
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_READ) {
        return {
          session: s1,
          events: [
            {
              sessionId: s1.id,
              sequence: 1,
              generation: s1.generation,
              at: '2026-12-03T00:00:01Z',
              type: 'command.submitted',
              commandId: 'cmd-1',
              text: 'hi',
            },
            {
              sessionId: s1.id,
              sequence: 2,
              generation: s1.generation,
              at: '2026-12-03T00:00:02Z',
              type: 'text.delta',
              commandId: 'cmd-1',
              text: 'hello back',
            },
            {
              sessionId: s1.id,
              sequence: 3,
              generation: s1.generation,
              at: '2026-12-03T00:00:03Z',
              type: 'turn.completed',
              commandId: 'cmd-1',
              status: 'completed',
            },
          ],
          cursor: 3,
          hasMore: false,
          commands: [],
          pendingRequests: [],
        } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async (): Promise<GatewayConnection> => {
      const conn: GatewayConnection = {
        call: async <T>(method: string, params?: unknown): Promise<T> => {
          calls.push({ method, params });
          if (method === Methods.NATIVE_SESSION_SUBSCRIBE) {
            const subResult: NativeSessionSubscribeResult = {
              subscriptionId: 'sub-1',
              kind: 'reset',
              cursor: {
                executionNodeId: 'local',
                hostGeneration: 'host-1',
                sessionId: s1.id,
                generation: s1.generation,
                sequence: 0,
              },
              snapshot: {
                session: { ...s1, state: 'running' },
                events: [],
                cursor: 0,
                hasMore: false,
                commands: [],
                pendingRequests: [],
                historyBefore: 0,
                truncated: false,
              },
            };
            // Deliver a live completion delta right after subscribe resolves.
            queueMicrotask(() => {
              const delta: NativeSessionDeltaPayload = {
                subscriptionId: 'sub-1',
                kind: 'delta',
                cursor: {
                  executionNodeId: 'local',
                  hostGeneration: 'host-1',
                  sessionId: s1.id,
                  generation: s1.generation,
                  sequence: 2,
                },
                page: {
                  cursor: 2,
                  session: { ...s1, state: 'idle' },
                  events: [
                    {
                      sessionId: s1.id,
                      sequence: 1,
                      generation: s1.generation,
                      at: '2026-12-03T00:00:01Z',
                      type: 'text.delta',
                      commandId: 'wait-cmd',
                      text: 'Done!',
                    },
                    {
                      sessionId: s1.id,
                      sequence: 2,
                      generation: s1.generation,
                      at: '2026-12-03T00:00:02Z',
                      type: 'turn.completed',
                      commandId: 'wait-cmd',
                      status: 'completed',
                    },
                  ],
                },
              };
              emitEvent?.({
                type: 'event',
                event: Events.NATIVE_SESSION_DELTA,
                payload: delta,
              });
            });
            return subResult as T;
          }
          if (method === Methods.NATIVE_SESSION_UNSUBSCRIBE) {
            return { ok: true } as T;
          }
          throw new Error(`Unexpected socket RPC: ${method}`);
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
      return conn;
    },
  };

  const listed = await listChatSessions(client);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0]!.name, 'lead');
  assert.equal(listed.sessions[0]!.slotId, 'fs-1');

  const created = await createChatSession(client, { name: 'qa', cwd: '/dev/farmslot' });
  assert.equal(created.summary.name, 'qa');
  assert.equal(created.summary.runner, 'claude');

  const renamed = await renameChatSession(client, 'lead', 'coordinator');
  assert.equal(renamed.session.name, 'coordinator');

  const steered = await sendChatMessage(client, 'coordinator', 'pivot to tests', {
    delivery: 'steer',
  });
  assert.equal(steered.receipt.steered, true);

  const read = await readChatSession(client, 'coordinator', { last: 5 });
  assert.equal(read.turns.length, 1);
  assert.equal(read.turns[0]!.assistantText, 'hello back');

  const waited = await waitForChatTurn(
    client,
    { sessionId: s1.id, executionNodeId: 'local' },
    { commandId: 'wait-cmd', timeoutSec: 5 },
  );
  assert.equal(waited.outcome, 'settled');
  assert.equal(waited.lastAssistantText, 'Done!');
  assert.ok(calls.some((c) => c.method === Methods.NATIVE_SESSION_SUBSCRIBE));
  assert.ok(calls.some((c) => c.method === Methods.NATIVE_SESSION_UNSUBSCRIBE));
});

test('evaluateChatWaitState prioritizes requested command terminal outcome and preserves receipt on wait failure', async () => {
  const s = makeSession({ state: 'waiting' });
  const pendingApproval: NativeSessionEvent = {
    sessionId: s.id,
    sequence: 5,
    generation: s.generation,
    at: '2026-12-03T00:00:05Z',
    type: 'approval.requested',
    request: { id: 'req-1', title: 'Run git push' },
  };
  const blocked = evaluateChatWaitState({
    session: s,
    events: [],
    commands: [],
    cursor: 5,
    pendingRequests: [pendingApproval],
  });
  assert.equal(blocked?.outcome, 'blocked');
  assert.equal(blocked?.pendingRequests[0]?.requestId, 'req-1');

  // Completed commandId takes precedence even if a later queued turn raised a pending request.
  const settledDespiteLaterRequest = evaluateChatWaitState(
    {
      session: s,
      events: [
        {
          sessionId: s.id,
          sequence: 4,
          generation: s.generation,
          at: '2026-12-03T00:00:04Z',
          type: 'turn.completed',
          commandId: 'cmd-done',
          status: 'interrupted',
        },
      ],
      commands: [
        {
          generation: s.generation,
          commandId: 'cmd-done',
          state: 'failed',
          submitted: true,
          accepted: true,
          outcome: 'interrupted',
        },
      ],
      cursor: 5,
      pendingRequests: [pendingApproval],
    },
    'cmd-done',
  );
  assert.equal(settledDespiteLaterRequest?.outcome, 'interrupted');

  // describeSendReceipt distinguishes actual receipt states without overclaiming.
  assert.equal(
    describeSendReceipt({ state: 'accepted', accepted: true, steered: true }),
    'steered running turn',
  );
  assert.equal(
    describeSendReceipt({ state: 'unknown', accepted: false, steered: true }),
    'steer unconfirmed (unknown)',
  );
  assert.equal(
    describeSendReceipt({ state: 'pending', accepted: false, queued: true }),
    'queued for next turn',
  );
  assert.equal(
    describeSendReceipt({ state: 'failed', accepted: false, outcome: 'cancelled' }),
    'failed (cancelled)',
  );

  // sanitizeTerminalText strips ANSI/OSC escape sequences while preserving visible text.
  assert.equal(
    sanitizeTerminalText('ok \u001b[31mred\u001b[0m \u001b]0;title\u0007\nline2'),
    'ok red \nline2',
  );

  // sendChatMessage honors an already-aborted signal BEFORE sending a prompt.
  const aborted = new AbortController();
  aborted.abort();
  let sendCalled = false;
  const abortClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [s] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) sendCalled = true;
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('should not connect');
    },
  };
  await assert.rejects(
    sendChatMessage(abortClient, s.id, 'do not send', { signal: aborted.signal }),
    { code: 'CHAT_SEND_CANCELLED' },
  );
  assert.equal(sendCalled, false);

  // sendChatMessage preserves commandId + receipt in err.details when wait fails.
  const failWaitClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [s] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string };
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('stream disconnected');
    },
  };
  await assert.rejects(
    sendChatMessage(failWaitClient, s.id, 'ping', { wait: true, timeoutSec: 5 }),
    (err: unknown) => {
      const rich = err as {
        details?: { commandId?: string; receipt?: { accepted?: boolean } };
      };
      assert.ok(rich.details?.commandId);
      assert.equal(rich.details?.receipt?.accepted, true);
      return true;
    },
  );
});

test('Commander chat subcommands inherit --node after subcommand and keep --wait-timeout distinct from root --timeout', () => {
  const program = new Command();
  program.option('--timeout <ms>', 'Timeout in ms', '30000');
  registerChatCommand(program);

  const chatCmd = program.commands.find((c) => c.name() === 'chat')!;
  const newCmd = chatCmd.commands.find((c) => c.name() === 'new')!;
  const waitCmd = chatCmd.commands.find((c) => c.name() === 'wait')!;
  const sendCmd = chatCmd.commands.find((c) => c.name() === 'send')!;

  // Subcommands must not shadow parent --node or root --timeout.
  assert.equal(
    newCmd.options.some((o) => o.long === '--node'),
    false,
  );
  assert.equal(
    waitCmd.options.some((o) => o.long === '--timeout'),
    false,
  );
  assert.equal(
    waitCmd.options.some((o) => o.long === '--wait-timeout'),
    true,
  );
  assert.equal(
    sendCmd.options.some((o) => o.long === '--wait-timeout'),
    true,
  );

  // Parsing `--node macpro` after `chat new` sets optsWithGlobals().node without swallowing root --timeout.
  const parseOnly = new Command();
  parseOnly.option('--timeout <ms>', 'Timeout in ms', '30000');
  let captured: { node?: string; rootTimeout?: string; waitTimeout?: string } = {};
  const chat = parseOnly.command('chat').option('--node <id>', 'node');
  chat
    .command('wait')
    .argument('<target>')
    .option('--wait-timeout <sec>')
    .action((_t, opts: { waitTimeout?: string }, cmd: Command) => {
      const globals = cmd.optsWithGlobals();
      captured = {
        node: globals.node as string | undefined,
        rootTimeout: globals.timeout as string | undefined,
        waitTimeout: opts.waitTimeout,
      };
    });
  parseOnly.parse([
    'node',
    'farmslot',
    'chat',
    'wait',
    'lead',
    '--node',
    'macpro',
    '--wait-timeout',
    '45',
  ]);
  assert.deepEqual(captured, { node: 'macpro', rootTimeout: '30000', waitTimeout: '45' });
});

test('farmslot chat refuses interactive TUI in non-TTY / --json mode with CHAT_TUI_REQUIRES_TTY envelope', () => {
  const cliRoot = join(import.meta.dirname, '..', '..');
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/entry.ts', '--url', 'ws://127.0.0.1:1', '--json', 'chat'],
    {
      cwd: cliRoot,
      env: { ...process.env, TSX_TSCONFIG_PATH: join(cliRoot, 'tsconfig.json') },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.notEqual(run.status, 0);
  const envelope = JSON.parse(run.stdout.trim()) as {
    schemaVersion: number;
    command: string;
    status: string;
    exitCode: number;
    error?: { code?: string; userAction?: string };
  };
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.command, 'chat');
  assert.equal(envelope.status, 'error');
  assert.equal(envelope.error?.code, 'CHAT_TUI_REQUIRES_TTY');
  assert.match(envelope.error?.userAction ?? '', /farmslot chat read/u);
});
