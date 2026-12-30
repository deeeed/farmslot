import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Command } from 'commander';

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

import type { GatewayClient, GatewayConnection } from '../gateway-client.js';

import {
  createChatSession,
  listChatSessions,
  readChatSession,
  registerChatCommand,
  renameChatSession,
  renderSessionTable,
  resolveMessageInput,
  sendChatMessage,
  waitForChatTurn,
} from './chat.js';
import { parseChatEnvOptions } from './chat-env.js';
import {
  buildChatSessionList,
  describeSendReceipt,
  evaluateChatWaitState,
  formatInteractiveCardsPlainText,
  projectChatTurns,
  resolveChatTarget,
  sanitizeTerminalText,
} from './chat-model.js';
import { projectRecentChat } from './chat-turns.js';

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

function makeCopilotRuntime(overrides: Partial<CopilotRuntimeSession> = {}): CopilotRuntimeSession {
  return {
    runtimeId: 'gateway-copilot',
    status: 'running',
    nativeSession: {
      sessionId: 'cccccccc-0000-4000-8000-000000000001',
      executionNodeId: 'local',
    },
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    autostart: true,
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
        copilot: 1,
        total: 1,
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

test('Co-Pilot running: pinned first without duplication, tagged in JSON/table, and copilot alias resolves deterministically', async () => {
  const copilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000001',
    name: 'ops-lead',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    state: 'idle',
  });
  const regular = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    state: 'idle',
  });
  const manuallyNamedCopilot = makeSession({
    id: '22222222-2222-4222-8222-222222222222',
    name: 'copilot',
    state: 'idle',
  });
  const copilot = makeCopilotRuntime({
    status: 'running',
    nativeSession: { sessionId: copilotNative.id, executionNodeId: 'local' },
  });

  // Reserved `copilot` alias (case-insensitive) resolves deterministically to gateway Co-Pilot
  // even when another session was manually named `copilot` or a remote node is unavailable.
  for (const alias of ['copilot', 'CoPilot', 'COPILOT']) {
    const resolved = resolveChatTarget([regular, manuallyNamedCopilot, copilotNative], alias, {
      copilot,
      unavailableExecutionNodes: [{ executionNodeId: 'remote-node', message: 'offline' }],
    });
    assert.equal(resolved.id, copilotNative.id);
  }
  // Manually named `copilot` session remains addressable by exact full UUID.
  assert.equal(
    resolveChatTarget([regular, manuallyNamedCopilot, copilotNative], manuallyNamedCopilot.id, {
      copilot,
    }).id,
    manuallyNamedCopilot.id,
  );
  // Node filter rejects `copilot` when filtered to a different node.
  assert.throws(
    () =>
      resolveChatTarget([regular, copilotNative], 'copilot', {
        executionNodeId: 'remote-node',
        copilot,
      }),
    (err: unknown) => (err as { code?: string }).code === 'CHAT_TARGET_NOT_FOUND',
  );

  // buildChatSessionList pins Co-Pilot first without duplicating it, and excludes it on other nodes.
  const listedAll = buildChatSessionList([regular, copilotNative], { all: true, copilot });
  assert.equal(listedAll.length, 2);
  assert.equal(listedAll[0]!.id, copilotNative.id);
  assert.equal(listedAll[0]!.name, 'ops-lead');
  assert.equal(listedAll[0]!.isCopilot, true);
  assert.equal(listedAll[0]!.copilotStatus, 'running');
  // Non-copilot session omits additive Co-Pilot fields for backward-compatible JSON schema.
  assert.equal('isCopilot' in listedAll[1]!, false);
  assert.equal('copilotStatus' in listedAll[1]!, false);

  const remoteOnly = buildChatSessionList([regular, copilotNative], {
    executionNodeId: 'remote-node',
    copilot,
  });
  assert.equal(remoteOnly.length, 0);

  // Rendered table shows [copilot] badge, preserves custom name + short ID, and shows copilot status.
  const table = renderSessionTable(listedAll);
  assert.match(table, /\[copilot\] ops-lead/u);
  assert.match(table, /cccccccc/u);
  assert.match(table, /copilot · running/u);

  // Driver commands route `copilot` seamlessly to the backing native session.
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.COPILOT_STATUS) return { session: copilot } as T;
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [regular, copilotNative] } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string; sessionId: string };
        return {
          commandId: p.commandId,
          submitted: true,
          accepted: true,
          state: 'accepted',
        } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };

  const listed = await listChatSessions(client);
  assert.equal(listed.sessions.length, 2);
  assert.equal(listed.sessions[0]!.id, copilotNative.id);
  assert.equal(listed.sessions[0]!.isCopilot, true);

  const sent = await sendChatMessage(client, 'CoPilot', 'Summarize fleet');
  assert.equal(sent.session.id, copilotNative.id);
  assert.equal(sent.session.isCopilot, true);
  assert.equal(sent.session.copilotStatus, 'running');
  const sendCall = calls.find((c) => c.method === Methods.NATIVE_SESSION_SEND);
  assert.equal((sendCall?.params as { sessionId?: string }).sessionId, copilotNative.id);
});

test('Co-Pilot stopped: stays visible at top of list, allows reading history, and handles safe --start vs dangerous confirmation', async () => {
  const closedCopilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000002',
    name: undefined,
    state: 'closed',
    runner: 'pi',
    model: 'example/copilot-model',
  });
  const closedOther = makeSession({
    id: '33333333-3333-4333-8333-333333333333',
    name: 'old-task',
    state: 'closed',
  });
  const activeOther = makeSession({
    id: '44444444-4444-4444-8444-444444444444',
    name: 'worker',
    state: 'idle',
  });
  const stoppedCopilot = makeCopilotRuntime({
    status: 'stopped',
    runner: 'pi',
    model: 'example/copilot-model',
    nativeSession: { sessionId: closedCopilotNative.id, executionNodeId: 'local' },
    terminalReason: 'gateway-restarted',
  });
  const freshCopilotNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000003',
    state: 'idle',
    runner: 'pi',
    model: 'example/copilot-model',
  });

  let startMode: 'ok' | 'dangerous-required' = 'ok';
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.COPILOT_STATUS) return { session: stoppedCopilot } as T;
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [activeOther, closedOther, closedCopilotNative] } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_READ) {
        return {
          session: closedCopilotNative,
          events: [
            {
              sessionId: closedCopilotNative.id,
              sequence: 1,
              generation: closedCopilotNative.generation,
              at: '2026-12-03T00:00:01Z',
              type: 'command.submitted',
              commandId: 'c1',
              text: 'Earlier question',
            },
            {
              sessionId: closedCopilotNative.id,
              sequence: 2,
              generation: closedCopilotNative.generation,
              at: '2026-12-03T00:00:02Z',
              type: 'text.delta',
              commandId: 'c1',
              text: 'Saved Co-Pilot answer.',
            },
            {
              sessionId: closedCopilotNative.id,
              sequence: 3,
              generation: closedCopilotNative.generation,
              at: '2026-12-03T00:00:03Z',
              type: 'turn.completed',
              commandId: 'c1',
              status: 'completed',
            },
          ],
          cursor: 3,
          hasMore: false,
          commands: [],
          pendingRequests: [],
        } as T;
      }
      if (method === Methods.COPILOT_START) {
        if (startMode === 'dangerous-required') {
          throw new Error('Dangerous launch confirmation typedPhrase is required');
        }
        return {
          session: makeCopilotRuntime({
            status: 'running',
            runner: 'pi',
            model: 'example/copilot-model',
            nativeSession: { sessionId: freshCopilotNative.id, executionNodeId: 'local' },
          }),
          nativeSession: freshCopilotNative,
          reused: false,
          reconnected: false,
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string };
        return {
          commandId: p.commandId,
          submitted: true,
          accepted: true,
          state: 'accepted',
        } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };

  // Active-only list STILL pins stopped Co-Pilot first while hiding other closed sessions.
  const listed = await listChatSessions(client);
  assert.equal(listed.sessions.length, 2);
  assert.equal(listed.sessions[0]!.id, closedCopilotNative.id);
  assert.equal(listed.sessions[0]!.isCopilot, true);
  assert.equal(listed.sessions[0]!.copilotStatus, 'stopped');
  assert.equal(listed.sessions[1]!.id, activeOther.id);

  // --all includes other closed sessions without duplicating Co-Pilot.
  const listedAll = await listChatSessions(client, { all: true });
  assert.equal(listedAll.sessions.length, 3);
  assert.equal(listedAll.sessions.filter((s) => s.id === closedCopilotNative.id).length, 1);

  const table = renderSessionTable(listed.sessions);
  assert.match(table, /copilot/u);
  assert.match(table, /copilot · stopped/u);

  // `read copilot` reads saved transcript history even while Co-Pilot is stopped.
  const history = await readChatSession(client, 'copilot');
  assert.equal(history.session.id, closedCopilotNative.id);
  assert.equal(history.session.isCopilot, true);
  assert.equal(history.session.copilotStatus, 'stopped');
  assert.equal(history.turns.length, 1);
  assert.equal(history.turns[0]!.assistantText, 'Saved Co-Pilot answer.');

  // `send copilot` without --start fails closed without sending or starting.
  await assert.rejects(sendChatMessage(client, 'copilot', 'hello'), (err: unknown) => {
    const rich = err as { code?: string; userAction?: string };
    assert.equal(rich.code, 'CHAT_COPILOT_STOPPED');
    assert.match(rich.userAction ?? '', /--start/u);
    assert.match(rich.userAction ?? '', /farmslot chat read copilot/u);
    return true;
  });
  assert.equal(
    calls.some(
      (c) => c.method === Methods.COPILOT_START || c.method === Methods.NATIVE_SESSION_SEND,
    ),
    false,
  );

  // `steer copilot` refuses to auto-start even if start is set.
  await assert.rejects(
    sendChatMessage(client, 'copilot', 'redirect', { delivery: 'steer', start: true }),
    { code: 'CHAT_COPILOT_STOPPED' },
  );

  // `send copilot --start` calls `copilot.start({})` safely (no fabricated confirmation) and sends.
  const startedSend = await sendChatMessage(client, 'copilot', 'hello again', { start: true });
  assert.equal(startedSend.session.id, freshCopilotNative.id);
  assert.equal(startedSend.session.isCopilot, true);
  assert.equal(startedSend.session.copilotStatus, 'running');
  const startCall = calls.find((c) => c.method === Methods.COPILOT_START);
  assert.deepEqual(startCall?.params, {});

  // If gateway demands dangerous confirmation, surface structured error without bypassing safety.
  startMode = 'dangerous-required';
  await assert.rejects(
    sendChatMessage(client, 'copilot', 'needs confirm', { start: true }),
    (err: unknown) => {
      const rich = err as { code?: string; userAction?: string };
      assert.equal(rich.code, 'CHAT_COPILOT_CONFIRMATION_REQUIRED');
      assert.match(rich.userAction ?? '', /copilot\.start/u);
      return true;
    },
  );

  // Co-Pilot never started (`nativeSession` absent): still appears in list, `read copilot` fails clearly.
  const neverStarted = makeCopilotRuntime({
    status: 'stopped',
    nativeSession: undefined,
    terminalReason: 'not-started',
  });
  const neverStartedClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) return { session: neverStarted } as T;
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  const neverStartedList = await listChatSessions(neverStartedClient);
  assert.equal(neverStartedList.sessions.length, 1);
  assert.equal(neverStartedList.sessions[0]!.id, 'gateway-copilot');
  assert.equal(neverStartedList.sessions[0]!.isCopilot, true);
  assert.equal(neverStartedList.sessions[0]!.copilotStatus, 'stopped');
  const neverStartedTable = renderSessionTable(neverStartedList.sessions);
  assert.match(neverStartedTable, /copilot · stopped/u);
  await assert.rejects(readChatSession(neverStartedClient, 'copilot'), {
    code: 'CHAT_COPILOT_NOT_STARTED',
  });
});

test('graceful degradation when gateway does not expose copilot.status', async () => {
  const s1 = makeSession({ id: '55555555-5555-4555-8555-555555555555', name: 'lead' });
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) {
        throw new Error('Unknown method: copilot.status');
      }
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [s1] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  const listed = await listChatSessions(client);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0]!.id, s1.id);
  assert.equal('isCopilot' in listed.sessions[0]!, false);
  assert.equal('copilotStatus' in listed.sessions[0]!, false);

  // Legacy name fallback still works when gateway definitively lacks copilot.status.
  const standaloneNamedCopilot = makeSession({
    id: '66666666-6666-4666-8666-666666666666',
    name: 'copilot',
    state: 'idle',
  });
  const legacyClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) throw new Error('Unknown method: copilot.status');
      if (method === Methods.NATIVE_SESSION_LIST)
        return { sessions: [standaloneNamedCopilot] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string };
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  const legacySend = await sendChatMessage(legacyClient, 'copilot', 'hello legacy');
  assert.equal(legacySend.session.id, standaloneNamedCopilot.id);
});

test('fail closed on copilot.status error, require confirmed bootstrap on starting, and skip copilot.status for ordinary targets', async () => {
  const standaloneNamedCopilot = makeSession({
    id: '77777777-7777-4777-8777-777777777777',
    name: 'copilot',
    state: 'idle',
  });
  const ordinary = makeSession({
    id: '88888888-8888-4888-8888-888888888888',
    name: 'lead',
    state: 'idle',
  });

  // 1. Timeout / transient failure on copilot.status MUST NOT route `copilot` to a standalone session named `copilot`.
  let sendCalled = false;
  const timeoutClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) throw new Error('Request timed out after 5000ms');
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [standaloneNamedCopilot, ordinary] } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        sendCalled = true;
        return { commandId: 'x', submitted: true, accepted: true, state: 'accepted' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  await assert.rejects(sendChatMessage(timeoutClient, 'copilot', 'do not misroute'), {
    code: 'CHAT_COPILOT_STATUS_UNAVAILABLE',
  });
  assert.equal(sendCalled, false);

  // 1b. Structured non-method-not-found errors with generic text ("not implemented") MUST also fail closed.
  const structuredErrorClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) {
        throw Object.assign(new Error('upstream provider not implemented'), {
          code: 'INTERNAL_ERROR',
        });
      }
      if (method === Methods.NATIVE_SESSION_LIST) {
        return { sessions: [standaloneNamedCopilot] } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        sendCalled = true;
        return { commandId: 'x', submitted: true, accepted: true, state: 'accepted' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  await assert.rejects(sendChatMessage(structuredErrorClient, 'copilot', 'do not misroute'), {
    code: 'CHAT_COPILOT_STATUS_UNAVAILABLE',
  });
  assert.equal(sendCalled, false);

  // 2. Ordinary non-copilot targets skip copilot.status completely (no unnecessary git/workload scans).
  const ordinaryCalls: string[] = [];
  const ordinaryClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      ordinaryCalls.push(method);
      if (method === Methods.COPILOT_STATUS) {
        throw new Error('copilot.status should not be called for ordinary targets');
      }
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [ordinary] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string };
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      if (method === Methods.NATIVE_SESSION_READ) {
        return {
          session: ordinary,
          events: [],
          cursor: 0,
          hasMore: false,
          commands: [],
          pendingRequests: [],
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_RENAME) {
        return { session: { ...ordinary, name: 'renamed' } } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  await sendChatMessage(ordinaryClient, ordinary.id, 'ping');
  await readChatSession(ordinaryClient, ordinary.id);
  await renameChatSession(ordinaryClient, ordinary.id, 'renamed');
  assert.equal(ordinaryCalls.includes(Methods.COPILOT_STATUS), false);

  // 3. Interrupted `starting` state (idle native session before bootstrap) refuses plain send and uses copilot.start with --start.
  const startingNative = makeSession({
    id: 'cccccccc-0000-4000-8000-000000000010',
    state: 'idle',
  });
  const startingCopilot = makeCopilotRuntime({
    status: 'starting',
    nativeSession: { sessionId: startingNative.id, executionNodeId: 'local' },
  });
  let statusCalls = 0;
  let startCalled = false;
  const startingClient: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.COPILOT_STATUS) {
        statusCalls++;
        // First call simulates transient RESOURCE_OBSERVATION_CHANGED; retry returns `starting`.
        if (statusCalls === 1) {
          throw Object.assign(new Error('checkout changed'), {
            code: 'RESOURCE_OBSERVATION_CHANGED',
          });
        }
        return { session: startingCopilot } as T;
      }
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [startingNative] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.COPILOT_START) {
        startCalled = true;
        return {
          session: makeCopilotRuntime({
            status: 'running',
            nativeSession: { sessionId: startingNative.id, executionNodeId: 'local' },
          }),
          nativeSession: startingNative,
          reused: true,
          reconnected: true,
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { commandId: string };
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  await assert.rejects(sendChatMessage(startingClient, 'copilot', 'too early'), {
    code: 'CHAT_COPILOT_STOPPED',
  });
  assert.equal(startCalled, false);
  const confirmed = await sendChatMessage(startingClient, 'copilot', 'after bootstrap', {
    start: true,
  });
  assert.equal(startCalled, true);
  assert.equal(confirmed.session.copilotStatus, 'running');
});

test('formatInteractiveCardsPlainText summarizes every card kind and projectChatTurns tracks tool timestamps', () => {
  const fence = (card: unknown) => ['```farmslot-card', JSON.stringify(card), '```'].join('\n');
  const allKindsText = [
    fence({
      version: 1,
      kind: 'visual',
      id: 'v1',
      title: 'Pipeline Map',
      summary: 'Gateway to TUI flow',
      height: 400,
      annotatable: true,
      html: '<svg><rect width="10" height="10"/></svg>',
    }),
    fence({
      version: 1,
      kind: 'media',
      id: 'm1',
      title: 'Evidence Pack',
      items: [
        {
          kind: 'image',
          label: 'Home screen',
          caption: 'After fix',
          runId: 'run-1',
          artifactPath: 'shots/home.png',
        },
      ],
    }),
    fence({
      version: 1,
      kind: 'review-gate',
      id: 'rg1',
      title: 'Release Gate',
      runId: 'run-1',
      ticket: 'F420',
      statusBadge: 'ready',
      costLabel: '$0.12',
      claims: [{ id: 'c1', label: 'Tests pass', verdict: 'proven' }],
      actions: [
        { id: 'approve', label: 'Approve', tone: 'primary' },
        { id: 'reject', label: 'Request changes', tone: 'danger' },
      ],
    }),
    fence({
      version: 1,
      kind: 'navigate',
      id: 'n1',
      title: 'Inspect Run',
      links: [
        {
          label: 'Evidence',
          description: 'See captures',
          target: { view: 'run', runId: 'run-1', tab: 'evidence' },
        },
      ],
    }),
    fence({
      kind: 'client-setting',
      title: 'Steer running turns',
      setting: 'chat.composer.delivery',
      value: 'steer',
    }),
  ].join('\n\n');

  const plain = formatInteractiveCardsPlainText(allKindsText);
  assert.match(plain, /\[Card: visual\] Pipeline Map/);
  assert.match(plain, /Gateway to TUI flow/);
  assert.match(plain, /400px/);
  assert.match(plain, /\[Card: media\] Evidence Pack/);
  assert.match(plain, /\[image\] Home screen — After fix \(run-1\/shots\/home\.png\)/);
  assert.match(plain, /\[Card: review-gate\] Release Gate/);
  assert.match(plain, /\[proven\] Tests pass/);
  assert.match(plain, /\[1\] Approve/);
  assert.match(plain, /\[Card: navigate\] Inspect Run/);
  assert.match(plain, /-> Evidence \(#run\/run-1\?/);
  assert.match(plain, /\[Card: client-setting\] Steer running turns/);
  assert.match(plain, /While a turn is running → Steer \(apply in Command Center or Companion\)/);
  assert.match(
    plain,
    /-> Show in Settings \(#config\/settings\?setting=chat\.composer\.delivery\)/,
  );

  const turns = projectChatTurns([
    {
      sessionId: 's1',
      sequence: 1,
      generation: 'g1',
      at: '2026-12-03T00:00:01.000Z',
      type: 'tool.started',
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', command: 'yarn test', status: 'running' },
    },
    {
      sessionId: 's1',
      sequence: 2,
      generation: 'g1',
      at: '2026-12-03T00:00:07.400Z',
      type: 'tool.completed',
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', status: 'completed' },
    },
  ]);
  assert.equal(turns[0]?.tools[0]?.startedAt, '2026-12-03T00:00:01.000Z');
  assert.equal(turns[0]?.tools[0]?.completedAt, '2026-12-03T00:00:07.400Z');
});

test('parseChatEnvOptions collects repeatable KEY=VALUE overrides and rejects invalid or reserved entries', () => {
  assert.equal(parseChatEnvOptions(undefined), undefined);
  assert.equal(parseChatEnvOptions([]), undefined);
  assert.equal(parseChatEnvOptions({}), undefined);

  assert.deepEqual(
    parseChatEnvOptions([
      'FEATURE_X=1',
      'LIBRARY_ALLOWLIST=alpha,beta',
      'EXPR=a=b=c',
      'EMPTY_VAL=',
      'FEATURE_X=2',
      'PATH=/tmp/candidate-bin',
    ]),
    {
      FEATURE_X: '2',
      LIBRARY_ALLOWLIST: 'alpha,beta',
      EXPR: 'a=b=c',
      EMPTY_VAL: '',
      PATH: '/tmp/candidate-bin',
    },
  );

  for (const invalid of [
    ['MISSING_EQUALS'],
    ['=value'],
    ['1INVALID=val'],
    ['BAD-KEY=val'],
    ['FARMSLOT_GATEWAY_TOKEN=secret'],
    ['FARMSLOT_NODE_TOKEN=secret'],
    ['LD_PRELOAD=/tmp/lib.so'],
  ]) {
    assert.throws(
      () => parseChatEnvOptions(invalid),
      (err: unknown) => {
        const e = err as { code?: string; userAction?: string };
        return e.code === 'INVALID_PARAMS' && typeof e.userAction === 'string';
      },
      `expected ${invalid.join(', ')} to be rejected`,
    );
  }
});

test('createChatSession and `chat new --env` forward repeatable env overrides without breaking default launches', async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: Pick<GatewayClient, 'call'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_CATALOG) {
        return {
          runners: [
            { runner: 'claude', models: ['sonnet'], defaultModel: 'sonnet', modes: ['default'] },
          ],
          contexts: [],
        } as T;
      }
      if (method === Methods.NATIVE_SESSION_CREATE) {
        const p = params as { runner: string; cwd: string; name?: string };
        return {
          session: makeSession({
            id: '33333333-3333-4333-8333-333333333333',
            runner: p.runner,
            cwd: p.cwd,
            name: p.name,
          }),
        } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  };

  // Default launch omits env key altogether.
  await createChatSession(client, { runner: 'claude', cwd: '/tmp' });
  const defaultCreate = calls.find((c) => c.method === Methods.NATIVE_SESSION_CREATE)
    ?.params as Record<string, unknown>;
  assert.equal('env' in defaultCreate, false);

  // Explicit --env array forwards normalized map.
  calls.length = 0;
  await createChatSession(client, {
    runner: 'claude',
    cwd: '/tmp',
    env: ['FLAG_A=true', 'PATH=/tmp/candidate-bin', 'EQ=x=y'],
  });
  const envCreate = calls.find((c) => c.method === Methods.NATIVE_SESSION_CREATE)?.params as Record<
    string,
    unknown
  >;
  assert.deepEqual(envCreate.env, {
    FLAG_A: 'true',
    PATH: '/tmp/candidate-bin',
    EQ: 'x=y',
  });

  // Invalid env fails before calling any gateway RPC.
  calls.length = 0;
  await assert.rejects(
    createChatSession(client, {
      runner: 'claude',
      cwd: '/tmp',
      env: ['NOT_VALID'],
    }),
    { code: 'INVALID_PARAMS' },
  );
  assert.equal(calls.length, 0);

  // Commander CLI option parsing collects repeatable --env flags.
  const program = new Command();
  registerChatCommand(program);
  const chatCmd = program.commands.find((c) => c.name() === 'chat');
  const newCmd = chatCmd?.commands.find((c) => c.name() === 'new');
  assert.ok(newCmd, 'expected chat new subcommand');
  const capturedEnv: string[][] = [];
  newCmd.action((opts: { env?: string[] }) => {
    capturedEnv.push(opts.env ?? []);
  });
  await program.parseAsync(
    ['chat', 'new', '--env', 'A=1', '--env', 'B=two=three', '--env', 'PATH=/tmp/cand'],
    { from: 'user' },
  );
  assert.deepEqual(capturedEnv, [['A=1', 'B=two=three', 'PATH=/tmp/cand']]);
});

test('a send to a busy session adds the message to its turn unless --queue holds it', async () => {
  const busy = makeSession({ id: 'dddddddd-0000-4000-8000-000000000001', state: 'running' });
  const idle = makeSession({ id: 'dddddddd-0000-4000-8000-000000000002', state: 'idle' });
  const interruptOnly = makeSession({
    id: 'dddddddd-0000-4000-8000-000000000003',
    state: 'running',
    capabilities: { ...busy.capabilities, steer: false },
  });
  const deliveries: Array<[string, string | undefined]> = [];
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === Methods.NATIVE_SESSION_LIST)
        return { sessions: [busy, idle, interruptOnly] } as T;
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        const p = params as { sessionId: string; commandId: string; delivery?: 'steer' };
        deliveries.push([p.sessionId, p.delivery]);
        return { commandId: p.commandId, submitted: true, accepted: true, state: 'accepted' } as T;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    connect: async () => {
      throw new Error('unused');
    },
  };
  await sendChatMessage(client, busy.id, 'mid-turn');
  await sendChatMessage(client, busy.id, 'after the turn', { queue: true });
  await sendChatMessage(client, busy.id, '/compact focus');
  await sendChatMessage(client, idle.id, 'next turn');
  // A runner that could only steer by interrupting keeps the ordinary wait.
  await sendChatMessage(client, interruptOnly.id, 'no interrupt');
  assert.deepEqual(deliveries, [
    [busy.id, 'steer'],
    [busy.id, undefined],
    [busy.id, undefined],
    [idle.id, undefined],
    [interruptOnly.id, undefined],
  ]);
});

test('chat read and wait use the turn that consumed a steer', () => {
  const session = makeSession();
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
    event(1, { type: 'command.submitted', commandId: 'first', text: 'First' }),
    event(2, { type: 'turn.started', commandId: 'first', turnId: 'turn-1' }),
    event(3, {
      type: 'command.submitted',
      commandId: 'joined',
      text: 'Joined',
      data: { directSteer: true },
    }),
    event(4, {
      type: 'command.submitted',
      commandId: 'late',
      text: 'Late',
      data: { directSteer: true },
    }),
    event(5, { type: 'command.accepted', commandId: 'joined', turnId: 'turn-1' }),
    event(6, { type: 'text.delta', commandId: 'first', turnId: 'turn-1', text: 'Joined answer' }),
    event(7, { type: 'turn.completed', commandId: 'first', turnId: 'turn-1', status: 'completed' }),
    event(8, { type: 'command.accepted', commandId: 'late' }),
    event(9, { type: 'turn.started', commandId: 'late', turnId: 'turn-2' }),
    event(10, { type: 'text.delta', commandId: 'late', turnId: 'turn-2', text: 'Late answer' }),
    event(11, { type: 'turn.completed', commandId: 'late', turnId: 'turn-2', status: 'completed' }),
  ];
  const commands = ['joined', 'late'].map((commandId) => ({
    generation: session.generation,
    commandId,
    state: 'completed' as const,
    submitted: true,
    accepted: true,
    steered: true as const,
  }));
  assert.deepEqual(
    projectChatTurns(events, commands).map((turn) => [
      turn.commandId,
      turn.userText,
      turn.assistantText,
    ]),
    [
      ['first', 'First\n[steer] Joined', 'Joined answer'],
      ['late', 'Late', 'Late answer'],
    ],
  );
  const snapshot = { session, events, commands, pendingRequests: [], cursor: events.length };
  assert.equal(evaluateChatWaitState(snapshot, 'joined')?.lastAssistantText, 'Joined answer');
  assert.equal(evaluateChatWaitState(snapshot, 'late')?.lastAssistantText, 'Late answer');
  // Before the runner confirms them, both are shown on their own instead of being left out.
  const unconfirmed = (count: number, last: number) =>
    projectRecentChat(events.slice(0, count), [], last).unconfirmedMessages.map(({ text }) => text);
  assert.deepEqual(unconfirmed(4, 5), ['Joined', 'Late']);
  assert.deepEqual(unconfirmed(7, 5), ['Late']);
  assert.deepEqual(unconfirmed(11, 1), []);
});

test('wait follows merged receipts until the replacement settles and terminates on cycles', () => {
  const session = makeSession({ state: 'running' });
  const original = {
    generation: session.generation,
    commandId: 'queued',
    state: 'failed' as const,
    outcome: 'cancelled' as const,
    submitted: false,
    accepted: false,
    mergedIntoCommandId: 'combined',
  };
  const combined = { ...original, commandId: 'combined', mergedIntoCommandId: 'last' };
  const snapshot = {
    session,
    events: [],
    pendingRequests: [],
    cursor: 0,
    commands: [original, combined],
  };
  assert.equal(evaluateChatWaitState(snapshot, 'queued'), null);
  const last = {
    generation: session.generation,
    commandId: 'last',
    state: 'completed' as const,
    submitted: true,
    accepted: true,
  };
  assert.equal(
    evaluateChatWaitState(
      { ...snapshot, commands: [...snapshot.commands, { ...last, state: 'accepted' }] },
      'queued',
    ),
    null,
  );
  const completion: NativeSessionEvent = {
    sessionId: session.id,
    generation: session.generation,
    type: 'turn.completed',
    status: 'completed',
    commandId: 'last',
    sequence: 1,
    at: '2026-01-01T00:00:00Z',
  };
  assert.equal(
    evaluateChatWaitState({ ...snapshot, events: [completion] }, 'queued')?.outcome,
    'settled',
  );
  const settled = evaluateChatWaitState(
    { ...snapshot, commands: [...snapshot.commands, last] },
    'queued',
  );
  assert.equal(settled?.outcome, 'settled');
  assert.equal(settled?.receipt?.commandId, 'last');
  combined.mergedIntoCommandId = 'queued';
  assert.equal(evaluateChatWaitState(snapshot, 'queued')?.outcome, 'failed');
});

test('sendChatMessage attaches [from: ...] and nativeSession claim inside FARMSLOT_NATIVE_SESSION_ID env, preserves slash/steer, and stays clean outside', async () => {
  const parent = makeSession({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'lead',
    state: 'running',
  });
  const child = makeSession({
    id: '22222222-2222-4222-8222-222222222222',
    name: 'worker-w2',
    state: 'idle',
  });
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client: Pick<GatewayClient, 'call' | 'connect'> = {
    connect: async (): Promise<GatewayConnection> => {
      throw new Error('connect unused in sendChatMessage test');
    },
    call: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
      calls.push({ method, params: params ?? {} });
      if (method === Methods.NATIVE_SESSION_LIST) return { sessions: [parent, child] } as T;
      if (method === Methods.FLEET_STATUS) return { slots: [] } as T;
      if (method === Methods.NATIVE_SESSION_SEND) {
        return {
          commandId: String(params?.commandId ?? 'cmd'),
          submitted: true,
          accepted: true,
          queued: true,
          state: 'queued',
        } as T;
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };
  const sendCalls = () => calls.filter((c) => c.method === Methods.NATIVE_SESSION_SEND);

  // Inside native session env: resolves alias, prepends [from: worker-w2], forwards canonical nativeSession claim.
  await sendChatMessage(client, 'lead', 'PR is green', {
    queue: true,
    env: { FARMSLOT_NATIVE_SESSION_ID: child.id, FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'local' },
  });
  assert.equal(sendCalls()[0]!.params.text, '[from: worker-w2] PR is green');
  assert.deepEqual(sendCalls()[0]!.params.nativeSession, {
    sessionId: child.id,
    executionNodeId: 'local',
  });

  // Leading slash commands are never prefixed (native skill expansion requires leading '/').
  await sendChatMessage(client, 'lead', '/compact focus on tests', {
    queue: true,
    env: { FARMSLOT_NATIVE_SESSION_ID: child.id },
  });
  assert.equal(sendCalls()[1]!.params.text, '/compact focus on tests');
  assert.deepEqual(sendCalls()[1]!.params.nativeSession, {
    sessionId: child.id,
    executionNodeId: 'local',
  });

  // Steer delivery stays untagged, and still names its sender.
  await sendChatMessage(client, 'lead', 'Redirect now', {
    delivery: 'steer',
    env: { FARMSLOT_NATIVE_SESSION_ID: child.id },
  });
  assert.equal(sendCalls()[2]!.params.text, 'Redirect now');
  assert.deepEqual(sendCalls()[2]!.params.nativeSession, {
    sessionId: child.id,
    executionNodeId: 'local',
  });

  // Existing [from: prefix is never double-tagged, and --no-sender-tag opts out cleanly.
  await sendChatMessage(client, 'lead', '[from: custom] Ready', {
    queue: true,
    env: { FARMSLOT_NATIVE_SESSION_ID: child.id },
  });
  assert.equal(sendCalls()[3]!.params.text, '[from: custom] Ready');

  await sendChatMessage(client, 'lead', 'Plain message', {
    queue: true,
    noSenderTag: true,
    env: { FARMSLOT_NATIVE_SESSION_ID: child.id },
  });
  assert.equal(sendCalls()[4]!.params.text, 'Plain message');
  assert.equal(sendCalls()[4]!.params.nativeSession, undefined);

  // Human shell outside native session env stays clean.
  await sendChatMessage(client, 'lead', 'Human message', { queue: true, env: {} });
  assert.equal(sendCalls()[5]!.params.text, 'Human message');
  assert.equal(sendCalls()[5]!.params.nativeSession, undefined);
});
