import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { Methods, type NativeSessionInfo, type Principal } from '@farmslot/protocol';

const home = await mkdtemp(path.join(tmpdir(), 'native-queued-gw-'));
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
        state: 'running',
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
          cancelQueued: true,
          editQueued: true,
          steerAllQueued: true,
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
        state: 'running',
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
          cancelQueued: true,
          editQueued: true,
          steerAllQueued: true,
        },
      },
    ],
  ],
]);

const nodeModule = await import('../runners/native/node.js');
const forwardedCalls: Array<{ owner: string; method: string; params: Record<string, unknown> }> =
  [];
let nextError: Error | undefined;

mock.module('../runners/native/node.js', {
  namedExports: {
    ...nodeModule,
    routeNativeExecution: async (
      owner: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      const node = typeof params.executionNodeId === 'string' ? params.executionNodeId : 'local';
      if (method === Methods.NATIVE_SESSION_READ) {
        const found = (sessionsByNode.get(node) ?? []).find((s) => s.id === params.sessionId);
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
      forwardedCalls.push({ owner, method, params });
      if (nextError) {
        const err = nextError;
        nextError = undefined;
        throw err;
      }
      if (method === Methods.NATIVE_SESSION_EDIT_QUEUED) {
        return {
          receipt: {
            generation: 'g1',
            commandId: params.commandId,
            state: 'pending',
            submitted: false,
            accepted: false,
            queued: true,
            text: params.text,
          },
        };
      }
      if (method === Methods.NATIVE_SESSION_STEER_ALL_QUEUED) {
        return {
          steered: true,
          count: 2,
          mergedCommandIds: ['q-1', 'q-2'],
          commandId: 'combined-1',
          submitted: true,
          accepted: false,
          state: 'unknown',
        };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  },
});

const { AUTHORIZATION_METHOD_CLASSIFICATION } =
  await import('../security/authorization-classification.generated.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { nativeSessionRoute } = await import('./native-session.js');

const arthurPrincipal: Principal = {
  id: 'arthur',
  generation: 0,
  subject: { type: 'operator', displayName: 'Arthur' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
  createdAt: '2026-01-01T00:00:00.000Z',
};

test('authorization classifies editQueued and steerAllQueued as native-owner', () => {
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION[Methods.NATIVE_SESSION_EDIT_QUEUED].classification,
    'native-owner',
  );
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION[Methods.NATIVE_SESSION_STEER_ALL_QUEUED].classification,
    'native-owner',
  );
});

test('nativeSessionRoute forwards editQueued and steerAllQueued to local and remote nodes and preserves ALREADY_CONSUMED', async () => {
  forwardedCalls.length = 0;

  // Local editQueued
  const localEdit = (await runWithSessionOriginator(arthurPrincipal, () =>
    nativeSessionRoute(
      Methods.NATIVE_SESSION_EDIT_QUEUED,
      {
        sessionId: '11111111-1111-4111-8111-111111111111',
        commandId: 'q-1',
        text: 'Updated local prompt',
      },
      arthurPrincipal,
    ),
  )) as { receipt: { commandId: string; text: string } };
  assert.equal(localEdit.receipt.commandId, 'q-1');
  assert.equal(localEdit.receipt.text, 'Updated local prompt');

  // Remote steerAllQueued
  const remoteSteer = (await runWithSessionOriginator(arthurPrincipal, () =>
    nativeSessionRoute(
      Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
      {
        executionNodeId: 'macpro',
        sessionId: '33333333-3333-4333-8333-333333333333',
        commandIds: ['q-1', 'q-2'],
      },
      arthurPrincipal,
    ),
  )) as { steered: boolean; count: number; mergedCommandIds: string[] };
  assert.equal(remoteSteer.steered, true);
  assert.equal(remoteSteer.count, 2);
  assert.deepEqual(remoteSteer.mergedCommandIds, ['q-1', 'q-2']);

  assert.equal(forwardedCalls.length, 2);
  assert.equal(forwardedCalls[0]?.method, Methods.NATIVE_SESSION_EDIT_QUEUED);
  assert.equal(forwardedCalls[0]?.params.executionNodeId, undefined);
  assert.equal(forwardedCalls[1]?.method, Methods.NATIVE_SESSION_STEER_ALL_QUEUED);
  assert.equal(forwardedCalls[1]?.params.executionNodeId, 'macpro');

  // Preserves ALREADY_CONSUMED conflict error cleanly.
  nextError = Object.assign(new Error('Queued message already started or was removed'), {
    code: 'ALREADY_CONSUMED',
  });
  await assert.rejects(
    runWithSessionOriginator(arthurPrincipal, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_EDIT_QUEUED,
        {
          sessionId: '11111111-1111-4111-8111-111111111111',
          commandId: 'q-consumed',
          text: 'Too late',
        },
        arthurPrincipal,
      ),
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'ALREADY_CONSUMED' &&
      /already started or was removed/i.test((error as Error).message),
  );

  // Worker-managed session is refused on standalone route.
  await assert.rejects(
    runWithSessionOriginator(arthurPrincipal, () =>
      nativeSessionRoute(
        Methods.NATIVE_SESSION_STEER_ALL_QUEUED,
        {
          sessionId: '22222222-2222-4222-8222-222222222222',
        },
        arthurPrincipal,
      ),
    ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_FORBIDDEN',
  );
});
