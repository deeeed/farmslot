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
const createCalls: Array<{ owner: string; method: string; params: Record<string, unknown> }> = [];
let unavailableNodes: Array<{ executionNodeId: string; message: string }> = [];
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nodeModule,
    listNativeExecutions: async () => ({
      sessions: [
        ...(sessionsByNode.get('local') ?? []),
        ...(sessionsByNode.get('macpro') ?? []),
      ].filter((s) => !unavailableNodes.some((u) => u.executionNodeId === s.executionNodeId)),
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
      if (method === Methods.NATIVE_SESSION_CREATE) {
        createCalls.push({ owner, method, params });
        const nextName =
          typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined;
        return {
          session: {
            id: '44444444-4444-4444-8444-444444444444',
            ...(nextName ? { name: nextName } : {}),
            generation: 'g4',
            hostPid: 4,
            runner: typeof params.runner === 'string' ? params.runner : 'claude',
            nativeSessionId: 'ns-4',
            ownerPrincipalId: owner,
            executionNodeId,
            accountContextId: 'native-local:arthur',
            cwd: '/repo',
            executable: 'claude',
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
        };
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

    // Renaming on local succeeds when an unrelated execution node ('macpro') is offline,
    // while failing closed when the target node ('local') itself is unavailable. Clearing with null
    // still succeeds even when the target node is marked unavailable in inventory.
    unavailableNodes = [{ executionNodeId: 'macpro', message: 'offline' }];
    const renamedOfflinePeer = (await runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_RENAME,
        { sessionId: '11111111-1111-4111-8111-111111111111', name: 'fresh-alias' },
        arthur,
      ),
    )) as { session: NativeSessionInfo };
    assert.equal(renamedOfflinePeer.session.name, 'fresh-alias');
    assert.equal(changes, 2);

    unavailableNodes = [{ executionNodeId: 'local', message: 'offline' }];
    await assert.rejects(
      runWithSessionOriginator(arthur, () =>
        nativeSessionRoute(
          Methods.NATIVE_SESSION_RENAME,
          { sessionId: '11111111-1111-4111-8111-111111111111', name: 'blocked-alias' },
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
    assert.equal(changes, 3);
    assert.equal(renameCalls.length, 3);
  } finally {
    unavailableNodes = [];
    off();
  }
});

test('native.session.create allows naming and alias-preserving resume when only unrelated nodes are offline', async () => {
  const localSessions = sessionsByNode.get('local')!;
  const closedSession: NativeSessionInfo = {
    id: '55555555-5555-4555-8555-555555555555',
    name: 'resume-alias',
    generation: 'g5',
    hostPid: 5,
    runner: 'claude',
    nativeSessionId: 'ns-resume-src',
    ownerPrincipalId: 'arthur',
    executionNodeId: 'local',
    accountContextId: 'native-local:arthur',
    cwd: '/repo',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'closed',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  localSessions.push(closedSession);
  const previousLocalName = localSessions[0]!.name;
  try {
    unavailableNodes = [{ executionNodeId: 'macpro', message: 'offline' }];
    createCalls.length = 0;

    // Creating a named session on local succeeds when macpro is offline.
    const created = (await runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_CREATE,
        { runner: 'claude', cwd: '/repo', name: 'mini-engineer-pilot' },
        arthur,
      ),
    )) as { session: NativeSessionInfo };
    assert.equal(created.session.name, 'mini-engineer-pilot');

    // Resuming without an explicit name preserves params when no reachable collision exists.
    await runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_CREATE,
        { runner: 'claude', cwd: '/repo', resumeSessionId: 'ns-resume-src' },
        arthur,
      ),
    );
    assert.equal(createCalls.at(-1)?.params.name, undefined);

    // Collisions against reachable active sessions on local still fail.
    localSessions[0]!.name = 'active-local-alias';
    await assert.rejects(
      runWithSessionOriginator(arthur, () =>
        nativeSessionRoute(
          Methods.NATIVE_SESSION_CREATE,
          { runner: 'claude', cwd: '/repo', name: 'active-local-alias' },
          arthur,
        ),
      ),
      { code: 'INVALID_PARAMS' },
    );

    // Reject named create and clear inherited alias on anonymous resume when target node ('local') is unavailable.
    unavailableNodes = [{ executionNodeId: 'local', message: 'offline' }];
    await assert.rejects(
      runWithSessionOriginator(arthur, () =>
        nativeSessionRoute(
          Methods.NATIVE_SESSION_CREATE,
          { runner: 'claude', cwd: '/repo', name: 'blocked-on-local' },
          arthur,
        ),
      ),
      { code: 'NATIVE_SOURCE_UNAVAILABLE' },
    );

    await runWithSessionOriginator(arthur, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_CREATE,
        { runner: 'claude', cwd: '/repo', resumeSessionId: 'ns-resume-src' },
        arthur,
      ),
    );
    assert.equal(createCalls.at(-1)?.params.name, '');
  } finally {
    unavailableNodes = [];
    if (previousLocalName === undefined) delete localSessions[0]!.name;
    else localSessions[0]!.name = previousLocalName;
    const idx = localSessions.findIndex((s) => s.id === closedSession.id);
    if (idx >= 0) localSessions.splice(idx, 1);
  }
});
