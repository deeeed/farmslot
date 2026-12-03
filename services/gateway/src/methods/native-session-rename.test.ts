import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { Methods, type NativeSessionInfo, type Principal } from '@farmslot/protocol';

const home = await mkdtemp(path.join(tmpdir(), 'native-rename-gw-'));
const keys = ['FARMSLOT_HOME', 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID'] as const;
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'arthur';

after(async () => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  await rm(home, { recursive: true, force: true });
});

const sessionsByNode = new Map<string, NativeSessionInfo[]>([
  [
    'local',
    [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'lead',
        generation: 'g1',
        hostPid: 1,
        runner: 'claude',
        nativeSessionId: 'ns-1',
        ownerPrincipalId: 'arthur',
        executionNodeId: 'local',
        accountContextId: 'native-local:arthur',
        cwd: '/repo',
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
        },
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        generation: 'g2',
        hostPid: 2,
        runner: 'codex',
        nativeSessionId: 'ns-2',
        ownerPrincipalId: 'arthur',
        executionNodeId: 'local',
        accountContextId: 'native-local:arthur',
        cwd: '/repo',
        executable: 'codex',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        state: 'idle',
        workerManaged: true,
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
        },
      },
    ],
  ],
  [
    'macpro',
    [
      {
        id: '33333333-3333-4333-8333-333333333333',
        name: 'sparks',
        generation: 'g3',
        hostPid: 3,
        runner: 'pi',
        nativeSessionId: 'ns-3',
        ownerPrincipalId: 'arthur',
        executionNodeId: 'macpro',
        accountContextId: 'native-node:["macpro","arthur"]',
        cwd: '/repo',
        executable: 'pi',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        state: 'running',
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
        },
      },
    ],
  ],
]);

const nodeModule = await import('../runners/native/node.js');
const renameCalls: Array<{ owner: string; method: string; params: Record<string, unknown> }> = [];
let unavailableNodes: Array<{ executionNodeId: string; message: string }> = [];
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nodeModule,
    listNativeExecutions: async () => ({
      sessions: [...(sessionsByNode.get('local') ?? []), ...(sessionsByNode.get('macpro') ?? [])],
      unavailableExecutionNodes: unavailableNodes,
    }),
    routeNativeExecution: async (
      owner: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      const executionNodeId =
        typeof params.executionNodeId === 'string' ? params.executionNodeId : 'local';
      const list = sessionsByNode.get(executionNodeId) ?? [];
      if (method === Methods.NATIVE_SESSION_READ) {
        const found = list.find((s) => s.id === params.sessionId);
        if (!found) {
          throw Object.assign(new Error('Native session not found'), { code: 'NOT_FOUND' });
        }
        return {
          session: found,
          events: [],
          cursor: 0,
          hasMore: false,
          commands: [],
          pendingRequests: [],
        };
      }
      if (method === Methods.NATIVE_SESSION_RENAME) {
        renameCalls.push({ owner, method, params });
        const found = list.find((s) => s.id === params.sessionId)!;
        const nextName =
          typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined;
        if (nextName) found.name = nextName;
        else delete found.name;
        return { session: { ...found } };
      }
      throw new Error(`Unexpected routed method: ${method}`);
    },
  },
});

const { nativeSessionRoute } = await import('./native-session.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { onNativeSessionChange } = await import('../resources/native-session-changes.js');

const arthur: Principal = {
  id: 'arthur',
  subject: { type: 'person', displayName: 'Arthur' },
  roles: [],
};

test('native.session.rename enforces auth, validation, cross-node uniqueness, clear, and change notifications', async () => {
  // Unauthenticated / mismatched principal fails closed.
  await assert.rejects(
    nativeSessionRoute(
      Methods.NATIVE_SESSION_RENAME,
      { sessionId: '11111111-1111-4111-8111-111111111111', name: 'x' },
      arthur,
    ),
    { code: 'AUTH_FORBIDDEN' },
  );

  // Rejects control characters, whitespace-only, and missing name.
  for (const badParams of [
    { sessionId: '11111111-1111-4111-8111-111111111111' },
    { sessionId: '11111111-1111-4111-8111-111111111111', name: '   ' },
    { sessionId: '11111111-1111-4111-8111-111111111111', name: 'bad\nline' },
  ]) {
    await assert.rejects(
      runWithSessionOriginator(arthur, () =>
        nativeSessionRoute(Methods.NATIVE_SESSION_RENAME, badParams, arthur),
      ),
      { code: 'INVALID_PARAMS' },
    );
  }

  // Rejects cross-node collision with active session on macpro ('sparks').
  await assert.rejects(
    runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_RENAME,
        { sessionId: '11111111-1111-4111-8111-111111111111', name: 'sparks' },
        arthur,
      ),
    ),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'INVALID_PARAMS');
      assert.match((err as Error).message, /already in use.*macpro/i);
      return true;
    },
  );

  // Rejects worker-managed session rename.
  await assert.rejects(
    runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_RENAME,
        { sessionId: '22222222-2222-4222-8222-222222222222', name: 'worker-alias' },
        arthur,
      ),
    ),
    { code: 'AUTH_FORBIDDEN' },
  );

  // Renaming succeeds and publishes a native session change notification.
  let changes = 0;
  const off = onNativeSessionChange('local', 'arthur', () => {
    changes++;
  });
  try {
    const renamed = (await runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_RENAME,
        { sessionId: '11111111-1111-4111-8111-111111111111', name: '  coordinator  ' },
        arthur,
      ),
    )) as { session: NativeSessionInfo };
    assert.equal(renamed.session.name, 'coordinator');
    assert.equal(changes, 1);

    // Clearing with null succeeds even when another execution node is unavailable.
    unavailableNodes = [{ executionNodeId: 'macpro', message: 'offline' }];
    await assert.rejects(
      runWithSessionOriginator(arthur, () =>
        nativeSessionRoute(
          Methods.NATIVE_SESSION_RENAME,
          { sessionId: '11111111-1111-4111-8111-111111111111', name: 'fresh-alias' },
          arthur,
        ),
      ),
      { code: 'NATIVE_SOURCE_UNAVAILABLE' },
    );

    const cleared = (await runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_RENAME,
        { sessionId: '11111111-1111-4111-8111-111111111111', name: null },
        arthur,
      ),
    )) as { session: NativeSessionInfo };
    assert.equal(cleared.session.name, undefined);
    assert.equal(changes, 2);
    assert.equal(renameCalls.length, 2);
  } finally {
    unavailableNodes = [];
    off();
  }
});
