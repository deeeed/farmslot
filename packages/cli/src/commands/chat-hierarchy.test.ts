import assert from 'node:assert/strict';
import test from 'node:test';

import { Command } from 'commander';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';

import { type GatewayClient, GatewayConnectionError, GatewayRpcError } from '../gateway-client.js';

import { createChatSession, registerChatCommand } from './chat.js';
import {
  chatHierarchy,
  type ChatHierarchyOptions,
  chatLineage,
  createdChatNotes,
} from './chat-hierarchy.js';

const LEAD = 'aaaaaaaa-1111-4111-8111-111111111111';
const LANE = 'aaaaaaaa-2222-4222-8222-222222222222';
const REMOTE = 'bbbbbbbb-3333-4333-8333-333333333333';
const CHILD = 'cccccccc-4444-4444-8444-444444444444';
const CLOSED_LANE = 'dddddddd-5555-4555-8555-555555555555';

function session(id: string, overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: `ns-${id.slice(0, 4)}`,
    ownerPrincipalId: 'arthur',
    executionNodeId: 'local',
    accountContextId: 'native-local:arthur',
    cwd: '/dev/farmslot',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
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

const INVENTORY = [
  session(LEAD, { name: 'lead' }),
  session(LANE, { name: 'lane' }),
  session(CLOSED_LANE, { name: 'lane', state: 'closed' }),
  session(REMOTE, { name: 'lead', executionNodeId: 'macwork' }),
];

/** Gateway stand-in serving a fixed inventory, scoped by `executionNodeId` like the real list. */
function gateway(options: { unreachable?: string[]; partial?: boolean; listError?: Error } = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const client: Pick<GatewayClient, 'call'> = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      const p = (params ?? {}) as Record<string, unknown>;
      calls.push({ method, params: p });
      if (method === Methods.NATIVE_SESSION_LIST) {
        if (options.listError) throw options.listError;
        const node = p.executionNodeId;
        if (typeof node === 'string' && options.unreachable?.includes(node))
          throw new GatewayRpcError(
            'Native execution node is unavailable for this owner',
            'NATIVE_SESSION_ERROR',
          );
        const sessions = INVENTORY.filter((s) => node === undefined || s.executionNodeId === node);
        const unavailableExecutionNodes =
          options.partial && node === undefined
            ? [{ executionNodeId: 'macmini', message: 'offline' }]
            : [];
        return { sessions, unavailableExecutionNodes } as T;
      }
      if (method === Methods.NATIVE_SESSION_CATALOG) return { runners: [], contexts: [] } as T;
      if (method === Methods.NATIVE_SESSION_CREATE) return { session: session(CHILD) } as T;
      throw new Error(`Unexpected RPC: ${method}`);
    },
  };
  return { client, calls };
}

const NATIVE_ENV = { FARMSLOT_NATIVE_SESSION_ID: LEAD, FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'local' };

test('env inheritance links to the calling native session with spawnedBy cli and lane label', async () => {
  const { client } = gateway();
  assert.deepEqual(await chatHierarchy(client, { laneLabel: ' lane-37 ' }, NATIVE_ENV), {
    hierarchy: {
      parentSessionId: LEAD,
      parentExecutionNodeId: 'local',
      spawnedBy: 'cli',
      laneLabel: 'lane-37',
    },
  });
  // Without an env claim and without flags the session launches unlinked.
  assert.deepEqual(await chatHierarchy(client, {}, {}), {});
});

test('env inheritance stays unlinked when this gateway does not list the parent', async () => {
  const { client } = gateway({ unreachable: ['other-gw-node'] });
  // A parent from another gateway or principal is absent from the owner-scoped list.
  const foreign = { FARMSLOT_NATIVE_SESSION_ID: '99999999-9999-4999-8999-999999999999' };
  assert.deepEqual(await chatHierarchy(client, {}, foreign), {});
  // A node this gateway does not route rejects the list; the launch still proceeds unlinked.
  const crossNode = { ...NATIVE_ENV, FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'other-gw-node' };
  assert.deepEqual(await chatHierarchy(client, {}, crossNode), {});
});

test('explicit --parent overrides env and resolves name (active over closed), prefix, and --parent-node', async () => {
  const { client, calls } = gateway();
  assert.deepEqual(await chatHierarchy(client, { parent: 'lane' }, NATIVE_ENV), {
    hierarchy: { parentSessionId: LANE, parentExecutionNodeId: 'local', spawnedBy: 'cli' },
  });
  assert.equal(
    (await chatHierarchy(client, { parent: 'aaaaaaaa-2' }, {})).hierarchy?.parentSessionId,
    LANE,
  );
  calls.length = 0;
  const remote = await chatHierarchy(
    client,
    { parent: 'lead', parentNode: 'macwork', laneLabel: 'qa' },
    NATIVE_ENV,
  );
  assert.deepEqual(remote, {
    hierarchy: {
      parentSessionId: REMOTE,
      parentExecutionNodeId: 'macwork',
      spawnedBy: 'cli',
      laneLabel: 'qa',
    },
  });
  assert.deepEqual(calls[0]?.params, { executionNodeId: 'macwork' });
});

test('explicit --parent fails closed with INVALID_PARAMS when ambiguous, unknown, or empty', async () => {
  const { client } = gateway();
  const refuse = (options: ChatHierarchyOptions, cause?: string) =>
    assert.rejects(chatHierarchy(client, options, NATIVE_ENV), (err: Record<string, unknown>) => {
      assert.equal(err.code, 'INVALID_PARAMS');
      if (cause) assert.deepEqual(err.details, { cause });
      return true;
    });
  await refuse({ parent: 'lead' }, 'CHAT_TARGET_AMBIGUOUS'); // `lead` on local and macwork
  await refuse({ parent: 'aaaaaaaa' }, 'CHAT_TARGET_AMBIGUOUS'); // prefix of two sessions
  await refuse({ parent: 'nobody' }, 'CHAT_TARGET_NOT_FOUND');
  // A partial inventory refuses names and prefixes unless --parent-node scopes the lookup.
  const { client: partial } = gateway({ partial: true });
  await assert.rejects(chatHierarchy(partial, { parent: 'lane' }, {}), {
    code: 'INVALID_PARAMS',
    details: { cause: 'CHAT_INVENTORY_INCOMPLETE' },
  });
  assert.equal(
    (await chatHierarchy(partial, { parent: 'lane', parentNode: 'local' }, {})).hierarchy
      ?.parentSessionId,
    LANE,
  );
  await refuse({ parent: '  ' });
  await refuse({ parentNode: 'macwork' });
});

test('gateway failures keep their own code instead of becoming parent errors', async () => {
  const refused = new GatewayConnectionError('Connection failed — is the gateway running?');
  const { client } = gateway({ listError: refused });
  await assert.rejects(chatHierarchy(client, { parent: 'lane' }, {}), refused);
  await assert.rejects(chatHierarchy(client, {}, NATIVE_ENV), refused);
  // An offline parent node is expected for an advisory env parent: launch unlinked.
  const offline = new GatewayRpcError('Node macwork is offline', 'NATIVE_SOURCE_UNAVAILABLE');
  const { client: offlineClient } = gateway({ listError: offline });
  assert.deepEqual(await chatHierarchy(offlineClient, {}, NATIVE_ENV), {});
  await assert.rejects(chatHierarchy(offlineClient, { parent: 'lane' }, {}), offline);
});

test('--no-parent omits hierarchy in any flag order, with env and --parent present', async () => {
  const { client, calls } = gateway();
  const program = new Command();
  registerChatCommand(program);
  const newCmd = program.commands
    .find((c) => c.name() === 'chat')
    ?.commands.find((c) => c.name() === 'new');
  assert.ok(newCmd);
  const parsed: ChatHierarchyOptions[] = [];
  newCmd.action((opts: ChatHierarchyOptions) => {
    parsed.push({ ...opts });
  });
  for (const argv of [
    ['--no-parent', '--parent', 'lane'],
    ['--parent', 'lane', '--no-parent'],
    ['--parent', 'lane', '--parent-node', 'local', '--lane-label', 'qa'],
  ]) {
    newCmd.setOptionValue('noParent', undefined);
    await program.parseAsync(['chat', 'new', ...argv], { from: 'user' });
  }
  assert.equal(parsed[0]?.noParent, true);
  assert.equal(parsed[1]?.noParent, true);
  const { parent, parentNode, laneLabel, noParent } = parsed[2] ?? {};
  assert.deepEqual(
    { parent, parentNode, laneLabel, noParent },
    {
      parent: 'lane',
      parentNode: 'local',
      laneLabel: 'qa',
      noParent: undefined,
    },
  );
  for (const opts of parsed.slice(0, 2))
    assert.deepEqual(await chatHierarchy(client, opts, NATIVE_ENV), {});
  assert.equal(calls.length, 0);
});

test('createChatSession forwards the resolved hierarchy to native.session.create', async () => {
  const { client, calls } = gateway();
  await createChatSession(client, {
    runner: 'claude',
    cwd: '/tmp',
    parent: 'lane',
    laneLabel: 'qa',
  });
  const create = calls.find((c) => c.method === Methods.NATIVE_SESSION_CREATE)?.params;
  assert.deepEqual(create?.hierarchy, {
    parentSessionId: LANE,
    parentExecutionNodeId: 'local',
    spawnedBy: 'cli',
    laneLabel: 'qa',
  });
  calls.length = 0;
  await createChatSession(client, {
    runner: 'claude',
    cwd: '/tmp',
    parent: 'lane',
    noParent: true,
  });
  const unlinked = calls.find((c) => c.method === Methods.NATIVE_SESSION_CREATE)?.params;
  assert.equal(unlinked && 'hierarchy' in unlinked, false);
});

test('a linked session asks for the Observable Work rule, and either flag overrides', async () => {
  const { client, calls } = gateway();
  const requested = async (options: ChatHierarchyOptions) => {
    calls.length = 0;
    await createChatSession(client, { runner: 'claude', cwd: '/tmp', ...options });
    return calls.find((c) => c.method === Methods.NATIVE_SESSION_CREATE)?.params.observableWork;
  };
  assert.equal(await requested({ parent: 'lane' }), true);
  assert.equal(await requested({ parent: 'lane', observableWork: false }), undefined);
  assert.equal(await requested({ noParent: true }), undefined);
  assert.equal(await requested({ noParent: true, observableWork: true }), true);
  // A parent inherited from the calling chat makes a child lane too.
  assert.equal((await chatLineage(client, {}, NATIVE_ENV)).observableWork, true);
  assert.deepEqual(await chatLineage(client, {}, {}), {});
});

test('--observable-work and --no-observable-work parse, and stay undefined when absent', async () => {
  const flag = async (...argv: string[]) => {
    const program = new Command();
    registerChatCommand(program);
    const newCmd = program.commands
      .find((c) => c.name() === 'chat')
      ?.commands.find((c) => c.name() === 'new');
    assert.ok(newCmd);
    let seen: ChatHierarchyOptions = {};
    newCmd.action((opts: ChatHierarchyOptions) => {
      seen = opts;
    });
    await program.parseAsync(['chat', 'new', ...argv], { from: 'user' });
    return seen.observableWork;
  };
  assert.equal(await flag(), undefined);
  assert.equal(await flag('--observable-work'), true);
  assert.equal(await flag('--no-observable-work'), false);
});

test('an explicit request that an older node dropped is said once, a default is not', () => {
  const created = session(CHILD);
  const attach = `Attach with: farmslot chat ${CHILD}`;
  assert.deepEqual(createdChatNotes({}, created), [attach]);
  assert.deepEqual(
    createdChatNotes({ observableWork: true }, { ...created, observableWorkGuidance: true }),
    [attach],
  );
  assert.match(createdChatNotes({ observableWork: true }, created)[1] ?? '', /older version/);
});
