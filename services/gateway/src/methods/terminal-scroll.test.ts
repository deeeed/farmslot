import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { ExecResult, PoolConfig, TmuxWorkerRef } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

const execCalls: Array<{ kind: 'local' | 'argv' | 'slot'; command: string; argv?: string[] }> = [];
let nextExecResult: ExecResult = { stdout: 'scrolled\n', stderr: '', exitCode: 0 };
let connectedNode: symbol | undefined = Symbol('node');
let nodeLinkEnabled = false;
let workerControlAllowedError: Error | null = null;
let nodeScrollBehavior: 'ok' | 'noop' | 'unknown' | 'error' = 'ok';
const nodeScrollCalls: Array<{ worker: TmuxWorkerRef; direction: string; lines: number }> = [];
const workspaceFallbackCalls: Array<{ session: string; direction: string; lines: number }> = [];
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

const workspaceModule = await import('../runtime/workspace-terminal.js');
let workspaceAuthError: Error | null = null;
mock.module('../runtime/workspace-terminal.js', {
  namedExports: {
    ...workspaceModule,
    resolveWorkspaceTerminal: async (params: { runId?: string }) => {
      if (workspaceAuthError) throw workspaceAuthError;
      return {
        run: {
          id: params.runId!,
          reviewWorkspace: { machine: pool.machine, executionNodeId: pool.machine },
        },
        key: `workspace:${params.runId!}`,
        session: `review-shell-${params.runId!}`,
        sshTarget: undefined,
      };
    },
    scrollWorkspaceTerminalFallback: async (
      _run: unknown,
      session: string,
      direction: 'up' | 'down',
      lines: number,
    ) => {
      workspaceFallbackCalls.push({ session, direction, lines });
      return { scrolled: true };
    },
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

function resetFixtures() {
  execCalls.length = 0;
  nodeScrollCalls.length = 0;
  workspaceFallbackCalls.length = 0;
  nextExecResult = { stdout: 'scrolled\n', stderr: '', exitCode: 0 };
  connectedNode = Symbol('node');
  nodeLinkEnabled = false;
  poolLocal = false;
  workerControlAllowedError = null;
  workspaceAuthError = null;
  nodeScrollBehavior = 'ok';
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

test('terminalWorkerScroll falls back to safe local/SSH copy-mode script on older node', async () => {
  resetFixtures();
  nodeScrollBehavior = 'unknown';
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: '%10' };

  // SSH fallback when pool is remote and not node-link
  assert.deepEqual(await terminalWorkerScroll({ worker, direction: 'up', lines: 7 }), {
    scrolled: true,
  });
  assert.equal(nodeScrollCalls.length, 1);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'argv');
  assert.equal(execCalls[0]?.argv?.[0], 'ssh');
  assert.match(execCalls[0]?.command ?? '', /#\{pane_in_mode\}/);
  assert.match(execCalls[0]?.command ?? '', /copy-mode -e -t '%10'/);
  assert.match(execCalls[0]?.command ?? '', /send-keys -t '%10' -X -N 7 scroll-up/);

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
  assert.match(execCalls[0]?.command ?? '', /#\{pane_in_mode\}/);
  assert.match(execCalls[0]?.command ?? '', /send-keys -t '%10' -X -N 4 scroll-down/);
  assert.doesNotMatch(execCalls[0]?.command ?? '', /copy-mode/);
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
  assert.match(execCalls[0]?.command ?? '', /send-keys -t 'slot-1' -X -N 4 scroll-down/);
});

test('terminalScroll enforces workspace authority and falls back on older workspace node', async () => {
  resetFixtures();
  workspaceAuthError = new GatewayMethodError('AUTH_FORBIDDEN', 'Not workspace owner');
  await assert.rejects(
    terminalScroll({ runId: 'run-9', direction: 'up', lines: 3 }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_FORBIDDEN',
  );
  assert.equal(nodeScrollCalls.length, 0);

  resetFixtures();
  nodeScrollBehavior = 'unknown';
  assert.deepEqual(await terminalScroll({ runId: 'run-9', direction: 'up', lines: 8 }), {
    scrolled: true,
  });
  assert.deepEqual(workspaceFallbackCalls, [
    { session: 'review-shell-run-9', direction: 'up', lines: 8 },
  ]);
});
