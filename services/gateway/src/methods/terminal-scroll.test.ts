import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { ExecResult, PoolConfig, Run, TmuxWorkerRef } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

const execCalls: Array<{ kind: 'local' | 'argv' | 'slot'; command: string; argv?: string[] }> = [];
let nextExecResult: ExecResult = { stdout: 'scrolled\n', stderr: '', exitCode: 0 };
let connectedNode: symbol | undefined = Symbol('node');
let nodeLinkEnabled = false;
let workerControlAllowedError: Error | null = null;
let nodeScrollBehavior: 'ok' | 'noop' | 'unknown' | 'error' = 'ok';
const nodeScrollCalls: Array<{ worker: TmuxWorkerRef; direction: string; lines: number }> = [];
const nativeRequestCalls: Array<{
  owner: string;
  machine: string;
  method: string;
  params: unknown;
}> = [];
const nativeExecCalls: Array<{ owner: string; machine: string; argv: string[] }> = [];
let nativeRequestBehavior: 'ok' | 'noop' | 'unknown' | 'error' = 'ok';
let poolLocal = false;

const pool: PoolConfig = {
  machine: 'scroll-fixture',
  host: 'scroll.invalid',
  sshUser: 'operator',
  project: 'fixture',
  platform: 'cli',
  os: 'linux',
  slots: [
    {
      id: 'slot-1',
      enabled: true,
      mode: 'dispatch',
      project: 'fixture',
      repo: '/fixture',
      session: 'slot-1',
    },
  ],
};

const execModule = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...execModule,
    isLocal: () => poolLocal,
    execLocal: async (command: string) => {
      execCalls.push({ kind: 'local', command });
      return nextExecResult;
    },
    execFileArgv: async (argv: string[]) => {
      execCalls.push({ kind: 'argv', command: argv.at(-1) ?? '', argv });
      return nextExecResult;
    },
    execOnSlot: async (_vars: unknown, command: string) => {
      execCalls.push({ kind: 'slot', command });
      return nextExecResult;
    },
  },
});

const configModule = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...configModule,
    loadSlotVars: async (slotId: string) => ({
      slotId,
      machine: pool.machine,
      host: pool.host,
      sshUser: pool.sshUser,
      remoteRepo: '/fixture',
      session: slotId,
      osType: 'linux',
    }),
  },
});

const fleetModule = await import('../fleet/state.js');
mock.module('../fleet/state.js', {
  namedExports: { ...fleetModule, loadPoolConfigs: async () => [pool] },
});

const registryModule = await import('../fleet/machine-registry.js');
mock.module('../fleet/machine-registry.js', {
  namedExports: {
    ...registryModule,
    getNode: () => connectedNode,
  },
});

const policyModule = await import('../fleet/node-link-policy.js');
mock.module('../fleet/node-link-policy.js', {
  namedExports: {
    ...policyModule,
    usesNodeLink: () => nodeLinkEnabled,
  },
});

const contextsModule = await import('../agents/contexts.js');
mock.module('../agents/contexts.js', {
  namedExports: {
    ...contextsModule,
    resolveAgentTarget: async (slotId: string) => ({
      target: slotId,
      session: slotId,
    }),
  },
});

const workerStreamModule = await import('../runtime/worker-terminal-stream.js');
mock.module('../runtime/worker-terminal-stream.js', {
  namedExports: {
    ...workerStreamModule,
    scrollWorkerTerminal: async (
      worker: TmuxWorkerRef,
      direction: 'up' | 'down',
      lines: number,
    ) => {
      nodeScrollCalls.push({ worker, direction, lines });
      if (nodeScrollBehavior === 'unknown') throw new Error('Unknown method: tmux.scroll');
      if (nodeScrollBehavior === 'error') throw new Error('tmux server unreachable');
      return { scrolled: nodeScrollBehavior !== 'noop' };
    },
  },
});

const nativeNodeModule = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nativeNodeModule,
    requestNativeNode: async (owner: string, machine: string, method: string, params: unknown) => {
      nativeRequestCalls.push({ owner, machine, method, params });
      if (nativeRequestBehavior === 'unknown') throw new Error('Unknown method: tmux.scroll');
      if (nativeRequestBehavior === 'error') throw new Error('native node failed');
      return { scrolled: nativeRequestBehavior !== 'noop' };
    },
    execNativeNodeArgv: async (owner: string, machine: string, argv: string[]) => {
      nativeExecCalls.push({ owner, machine, argv });
      return nextExecResult;
    },
  },
});

const nativeOwnerModule = await import('../security/native-worker-owner.js');
let nativeOwnerError: Error | null = null;
mock.module('../security/native-worker-owner.js', {
  namedExports: {
    ...nativeOwnerModule,
    assertNativeRunOwner: () => {
      if (nativeOwnerError) throw nativeOwnerError;
    },
  },
});

const runStoreModule = await import('../runs/store.js');
const fixtureRuns = new Map<string, Run>();
mock.module('../runs/store.js', {
  namedExports: {
    ...runStoreModule,
    getRun: (id: string) => fixtureRuns.get(id),
  },
});

const reviewPoolModule = await import('../review-workspaces/pool.js');
mock.module('../review-workspaces/pool.js', {
  namedExports: {
    ...reviewPoolModule,
    resolveReviewWorkspacePool: () => pool,
  },
});

const tmuxWorkersModule = await import('./tmux-workers.js');
mock.module('./tmux-workers.js', {
  namedExports: {
    ...tmuxWorkersModule,
    assertTmuxWorkerControlAllowed: async () => {
      if (workerControlAllowedError) throw workerControlAllowedError;
      return { paneId: '%10', window: '0', pane: '0' };
    },
  },
});

const { terminalScroll } = await import('./terminal.js');
const { terminalWorkerScroll } = await import('./terminal-worker.js');

function makeWorkspaceRun(overrides: {
  id: string;
  executionNodeId: string;
  transferredTo?: { runId: string; transferredAt: string };
  nativeOwnerPrincipalId?: string;
}): Run {
  return {
    id: overrides.id,
    slotId: null,
    project: 'fixture',
    transport: 'native',
    nativeOwnerPrincipalId: overrides.nativeOwnerPrincipalId ?? 'principal-owner-1',
    reviewWorkspace: {
      workspaceId: `ws_${overrides.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      machine: pool.machine,
      executionNodeId: overrides.executionNodeId,
      checkoutPath: '/tmp/ws',
      taskPath: '/tmp/task',
      ...(overrides.transferredTo ? { transferredTo: overrides.transferredTo } : {}),
    },
  } as unknown as Run;
}

function resetFixtures() {
  execCalls.length = 0;
  nodeScrollCalls.length = 0;
  nativeRequestCalls.length = 0;
  nativeExecCalls.length = 0;
  fixtureRuns.clear();
  nextExecResult = { stdout: 'scrolled\n', stderr: '', exitCode: 0 };
  connectedNode = Symbol('node');
  nodeLinkEnabled = false;
  poolLocal = false;
  workerControlAllowedError = null;
  nativeOwnerError = null;
  nodeScrollBehavior = 'ok';
  nativeRequestBehavior = 'ok';
}

test('terminalWorkerScroll enforces authority before calling node or fallback', async () => {
  resetFixtures();
  workerControlAllowedError = new GatewayMethodError('AUTH_FORBIDDEN', 'Worker control denied');
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: '%10' };

  await assert.rejects(
    terminalWorkerScroll({ worker, direction: 'up', lines: 5 }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_FORBIDDEN',
  );
  assert.equal(nodeScrollCalls.length, 0);
  assert.equal(execCalls.length, 0);
});

test('terminalWorkerScroll falls back to safe pinned-pane local/SSH copy-mode script on older node', async () => {
  resetFixtures();
  nodeScrollBehavior = 'unknown';
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: 's:0.0' };

  // SSH fallback when pool is remote and not node-link
  assert.deepEqual(await terminalWorkerScroll({ worker, direction: 'up', lines: 7 }), {
    scrolled: true,
  });
  assert.equal(nodeScrollCalls.length, 1);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'argv');
  assert.equal(execCalls[0]?.argv?.[0], 'ssh');
  const upScript = execCalls[0]?.command ?? '';
  assert.match(upScript, /display-message -p -t 's:0\.0' '#\{pane_id\}'/);
  assert.match(upScript, /display-message -p -t "\$pane_id" '#\{pane_in_mode\}'/);
  assert.match(upScript, /copy-mode -e -t "\$pane_id"/);
  assert.match(upScript, /send-keys -t "\$pane_id" -X -N 7 scroll-up/);

  // Local fallback when pool is local and node is disconnected
  resetFixtures();
  connectedNode = undefined;
  poolLocal = true;
  nextExecResult = { stdout: 'noop\n', stderr: '', exitCode: 0 };
  assert.deepEqual(await terminalWorkerScroll({ worker, direction: 'down', lines: 4 }), {
    scrolled: false,
  });
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'local');
  const downScript = execCalls[0]?.command ?? '';
  assert.match(downScript, /display-message -p -t 's:0\.0' '#\{pane_id\}'/);
  assert.match(downScript, /display-message -p -t "\$pane_id" '#\{pane_in_mode\}'/);
  assert.match(downScript, /send-keys -t "\$pane_id" -X -N 4 scroll-down/);
  assert.doesNotMatch(downScript, /copy-mode/);
});

test('terminalWorkerScroll reports UNSUPPORTED_OPERATION when older node-link node lacks tmux.scroll', async () => {
  resetFixtures();
  nodeLinkEnabled = true;
  nodeScrollBehavior = 'unknown';
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: '%10' };

  await assert.rejects(
    terminalWorkerScroll({ worker, direction: 'up', lines: 5 }),
    (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_OPERATION',
  );
  assert.equal(execCalls.length, 0);
});

test('terminalScroll validates params, forwards to node, and falls back to execOnSlot', async () => {
  resetFixtures();
  await assert.rejects(
    terminalScroll({ slotId: '', direction: 'up', lines: 3 }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    terminalScroll({ slotId: 'slot-1', direction: 'up', lines: 99 }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_PARAMS',
  );

  // Connected node path
  assert.deepEqual(await terminalScroll({ slotId: 'slot-1', direction: 'up', lines: 6 }), {
    scrolled: true,
  });
  assert.equal(nodeScrollCalls.length, 1);
  assert.deepEqual(nodeScrollCalls[0], {
    worker: { nodeId: pool.machine, session: 'slot-1', target: 'slot-1' },
    direction: 'up',
    lines: 6,
  });

  // Older node fallback to execOnSlot
  resetFixtures();
  nodeScrollBehavior = 'unknown';
  assert.deepEqual(await terminalScroll({ slotId: 'slot-1', direction: 'down', lines: 4 }), {
    scrolled: true,
  });
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'slot');
  assert.match(execCalls[0]?.command ?? '', /display-message -p -t 'slot-1' '#\{pane_id\}'/);
  assert.match(execCalls[0]?.command ?? '', /send-keys -t "\$pane_id" -X -N 4 scroll-down/);
});

test('terminalScroll refuses transferred review workspaces and enforces owner authority', async () => {
  resetFixtures();
  fixtureRuns.set(
    'run-transferred',
    makeWorkspaceRun({
      id: 'run-transferred',
      executionNodeId: pool.machine,
      transferredTo: { runId: 'run-successor', transferredAt: '2026-12-01T10:00:00Z' },
    }),
  );
  await assert.rejects(
    terminalScroll({ runId: 'run-transferred', direction: 'up', lines: 5 }),
    (error: unknown) =>
      (error as { code?: string }).code === 'STALE_AUTHORITY' &&
      /run-successor/.test((error as Error).message),
  );
  assert.equal(nativeRequestCalls.length, 0);
  assert.equal(nodeScrollCalls.length, 0);
  assert.equal(execCalls.length, 0);

  // Non-owner principal is rejected before touching any tmux target.
  resetFixtures();
  fixtureRuns.set(
    'run-owned',
    makeWorkspaceRun({ id: 'run-owned', executionNodeId: pool.machine }),
  );
  nativeOwnerError = new GatewayMethodError('AUTH_FORBIDDEN', 'Not workspace owner');
  await assert.rejects(
    terminalScroll({ runId: 'run-owned', direction: 'up', lines: 3 }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_FORBIDDEN',
  );
  assert.equal(nativeRequestCalls.length, 0);
});

test('terminalScroll routes local workspaces locally and remote workspaces through owner-bound requestNativeNode', async () => {
  // Local workspace must run locally via executionNodeId === 'local' even when a node is connected for machine.
  resetFixtures();
  poolLocal = true;
  connectedNode = Symbol('registered-node-for-machine');
  fixtureRuns.set('run-local', makeWorkspaceRun({ id: 'run-local', executionNodeId: 'local' }));
  assert.deepEqual(await terminalScroll({ runId: 'run-local', direction: 'up', lines: 6 }), {
    scrolled: true,
  });
  assert.equal(nodeScrollCalls.length, 0);
  assert.equal(nativeRequestCalls.length, 0);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'argv');
  assert.equal(execCalls[0]?.argv?.[0], 'bash');
  assert.match(
    execCalls[0]?.command ?? '',
    /display-message -p -t 'review-shell-ws_run-local' '#\{pane_id\}'/,
  );

  // Remote workspace must route through owner-bound requestNativeNode (never raw node registry).
  resetFixtures();
  fixtureRuns.set(
    'run-remote',
    makeWorkspaceRun({
      id: 'run-remote',
      executionNodeId: pool.machine,
      nativeOwnerPrincipalId: 'principal-alice',
    }),
  );
  assert.deepEqual(await terminalScroll({ runId: 'run-remote', direction: 'up', lines: 8 }), {
    scrolled: true,
  });
  assert.equal(nodeScrollCalls.length, 0);
  assert.deepEqual(nativeRequestCalls, [
    {
      owner: 'principal-alice',
      machine: pool.machine,
      method: 'tmux.scroll',
      params: { session: 'review-shell-ws_run-remote', direction: 'up', lines: 8 },
    },
  ]);

  // Older remote workspace node falls back through owner-bound execNativeNodeArgv.
  resetFixtures();
  nativeRequestBehavior = 'unknown';
  fixtureRuns.set(
    'run-remote-old',
    makeWorkspaceRun({
      id: 'run-remote-old',
      executionNodeId: pool.machine,
      nativeOwnerPrincipalId: 'principal-bob',
    }),
  );
  assert.deepEqual(await terminalScroll({ runId: 'run-remote-old', direction: 'down', lines: 4 }), {
    scrolled: true,
  });
  assert.equal(nativeRequestCalls.length, 1);
  assert.equal(nativeExecCalls.length, 1);
  assert.equal(nativeExecCalls[0]?.owner, 'principal-bob');
  assert.equal(nativeExecCalls[0]?.machine, pool.machine);
  assert.match(nativeExecCalls[0]?.argv[2] ?? '', /send-keys -t "\$pane_id" -X -N 4 scroll-down/);
});
