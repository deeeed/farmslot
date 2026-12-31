import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { promisify } from 'node:util';

import type {
  ExecResult,
  PoolConfig,
  ReviewWorkspaceBinding,
  Run,
  TmuxWorkerRef,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { PtyAttachOptions } from '../runtime/pty-stream.js';
import {
  clearTerminalScrolledScope,
  parseResolvedPaneState,
  parseTmuxScrollShellResult,
  tmuxExitCopyModeShellCommand,
} from '../runtime/terminal-scroll.js';

import { makeRun } from './run/test-fixtures.js';

const execFileAsync = promisify(execFile);

const execCalls: Array<{ kind: 'local' | 'argv' | 'slot'; command: string; argv?: string[] }> = [];
let nextExecResult: ExecResult = { stdout: 'scrolled\n', stderr: '', exitCode: 0 };
let customExecHandler:
  | ((call: {
      kind: 'local' | 'argv' | 'slot';
      command: string;
      argv?: string[];
    }) => Promise<ExecResult>)
  | null = null;
const admitCalls: Array<{ runId: string; commandId: string }> = [];
let connectedNode: symbol | undefined = Symbol('node');
let nodeLinkEnabled = false;
let workerControlAllowedError: Error | null = null;
let nodeScrollBehavior: 'ok' | 'noop' | 'unknown' | 'error' = 'ok';
let nodeScrollPaneId: string | undefined = '%10';
let resolvedSlotTarget: string | null = null;
const ptyKeys = new Set<string>();
/** Open terminals that run over the node link. */
const linkedPtyKeys = new Set<string>();
const ptyWrites: Array<{ key: string; data: string }> = [];
const nodeScrollCalls: Array<{ worker: TmuxWorkerRef; direction: string; lines: number }> = [];
const nativeRequestCalls: Array<{
  owner: string;
  machine: string;
  method: string;
  params: unknown;
}> = [];
const nativeExecCalls: Array<{ owner: string; machine: string; argv: string[] }> = [];
let nativeRequestBehavior: 'ok' | 'noop' | 'unknown' | 'error' = 'ok';
let onNativeRequestBeforeThrow: (() => void) | null = null;
let poolLocal = true;
/** Runs while a request waits, as an edit of the pool file may. */
let onResolveTarget: (() => void) | null = null;
let onNativeExec: (() => void) | null = null;
let onWorkerCheck: (() => void) | null = null;
let onLoadPools: (() => void) | null = null;
let linkTurnedOff = false;
/** Every terminal opened: the node it runs on, or this machine. */
const attaches: string[] = [];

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
      const call = { kind: 'local' as const, command };
      execCalls.push(call);
      return customExecHandler ? customExecHandler(call) : nextExecResult;
    },
    execFileArgv: async (argv: string[]) => {
      const call = { kind: 'argv' as const, command: argv.at(-1) ?? '', argv };
      execCalls.push(call);
      return customExecHandler ? customExecHandler(call) : nextExecResult;
    },
    execOnSlot: async (_vars: unknown, command: string) => {
      const call = { kind: 'slot' as const, command };
      execCalls.push(call);
      return customExecHandler ? customExecHandler(call) : nextExecResult;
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
  namedExports: {
    ...fleetModule,
    loadPoolConfigs: async () => {
      onLoadPools?.();
      return [pool];
    },
  },
});

const nodeRpcModule = await import('../fleet/node-rpc.js');
mock.module('../fleet/node-rpc.js', {
  namedExports: {
    ...nodeRpcModule,
    getSlotLocality: async () => ({
      isLocal: poolLocal,
      sshTarget: poolLocal ? undefined : `${pool.sshUser}@${pool.host}`,
      machine: pool.machine,
    }),
  },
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
    nodeLinkTurnedOff: () => linkTurnedOff,
  },
});

const ptyStreamModule = await import('../runtime/pty-stream.js');
mock.module('../runtime/pty-stream.js', {
  namedExports: {
    ...ptyStreamModule,
    hasPty: (key: string) => ptyKeys.has(key),
    writePty: (key: string, data: string) => {
      ptyWrites.push({ key, data });
    },
    writeLinkedPty: async () => false,
    getLinkedPtyTarget: (key: string) =>
      linkedPtyKeys.has(key) ? { nodeId: pool.machine, session: 's', target: 's' } : undefined,
    reinitTmuxSession: () => attaches.push('local session'),
    subscribePty: async (
      _key: string,
      _session: string,
      _handler: unknown,
      _cols: unknown,
      _rows: unknown,
      options?: PtyAttachOptions,
    ) => {
      await options?.assertCurrent?.();
      attaches.push(options?.nodeId ?? 'local');
      return { joined: false };
    },
  },
});

const contextsModule = await import('../agents/contexts.js');
mock.module('../agents/contexts.js', {
  namedExports: {
    ...contextsModule,
    resolveAgentTarget: async (slotId: string) => {
      onResolveTarget?.();
      return { target: resolvedSlotTarget ?? slotId, session: slotId };
    },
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
      return {
        scrolled: nodeScrollBehavior !== 'noop',
        ...(nodeScrollPaneId ? { paneId: nodeScrollPaneId } : {}),
      };
    },
  },
});

const nativeNodeModule = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nativeNodeModule,
    requestNativeNode: async (owner: string, machine: string, method: string, params: unknown) => {
      nativeRequestCalls.push({ owner, machine, method, params });
      if (nativeRequestBehavior === 'unknown') {
        onNativeRequestBeforeThrow?.();
        throw new Error('Unknown method: tmux.scroll');
      }
      if (nativeRequestBehavior === 'error') throw new Error('native node failed');
      return { scrolled: nativeRequestBehavior !== 'noop' };
    },
    execNativeNodeArgv: async (owner: string, machine: string, argv: string[]) => {
      nativeExecCalls.push({ owner, machine, argv });
      onNativeExec?.();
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

const reviewTmuxModule = await import('../runners/review-tmux.js');
mock.module('../runners/review-startup.js', {
  namedExports: {
    reviewWorkspaceRunnerVars: async (run: Run) => ({
      slotId: `review-${run.id}`,
      machine: run.reviewWorkspace?.machine ?? pool.machine,
      host: pool.host,
      sshUser: pool.sshUser,
      remoteRepo: run.reviewWorkspace?.checkoutPath ?? '/tmp/ws',
      session: reviewTmuxModule.reviewTmuxSession(run),
      osType: 'linux',
    }),
  },
});

mock.module('../review-workspaces/admission.js', {
  namedExports: {
    admitReviewWorkspaceFollowup: async (runId: string, commandId: string) => {
      admitCalls.push({ runId, commandId });
    },
    settleReviewWorkspaceFollowups: async () => {},
  },
});

const runnerRegistryModule = await import('../runners/registry.js');
mock.module('../runners/registry.js', {
  namedExports: {
    ...runnerRegistryModule,
    captureRunnerPromptAcceptanceBaseline: async () => '2026-12-01T00:00:00Z',
  },
});

const tmuxWorkersModule = await import('./tmux-workers.js');
mock.module('./tmux-workers.js', {
  namedExports: {
    ...tmuxWorkersModule,
    assertTmuxWorkerControlAllowed: async () => {
      if (workerControlAllowedError) throw workerControlAllowedError;
      onWorkerCheck?.();
      return { paneId: '%10', window: '0', pane: '0' };
    },
  },
});

const { terminalInput, terminalReinit, terminalScroll, terminalSubscribe } =
  await import('./terminal.js');
const { terminalWorkerInput, terminalWorkerScroll, terminalWorkerSubscribe } =
  await import('./terminal-worker.js');

function makeWorkspaceRun(overrides: {
  id: string;
  executionNodeId: string;
  transport?: Run['transport'];
  retained?: boolean;
  transferredTo?: ReviewWorkspaceBinding['transferredTo'];
  nativeOwnerPrincipalId?: string;
}): Run {
  const run = makeRun({
    id: overrides.id,
    slotId: null,
    project: 'fixture',
    flowType: 'review-pr',
  });
  run.transport = overrides.transport ?? 'native';
  run.nativeOwnerPrincipalId = overrides.nativeOwnerPrincipalId ?? 'principal-owner-1';
  run.reviewWorkspace = {
    workspaceId: `ws_${overrides.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    machine: pool.machine,
    executionNodeId: overrides.executionNodeId,
    checkoutPath: '/tmp/ws',
    taskPath: '/tmp/task',
    artifactPath: '/tmp/artifacts',
    ...(overrides.retained ? { retainedAt: '2026-12-01T00:00:00Z' } : {}),
    ...(overrides.transferredTo ? { transferredTo: overrides.transferredTo } : {}),
  };
  if (overrides.retained) {
    run.reviewResult = {
      recommendation: 'APPROVE',
      reviewMd: 'Saved review',
      lineComments: [],
      artifactManifest: [],
    };
    const session = reviewTmuxModule.reviewTmuxSession(run);
    run.agentContexts = [
      {
        id: 'review',
        role: 'review',
        label: 'Review',
        status: 'idle',
        slotId: null,
        runId: run.id,
        runner: 'codex',
        runnerSessionId: 'session-1',
        runnerSessionPath: '/tmp/session-1.jsonl',
        target: { session, target: session },
      },
    ];
  }
  return run;
}

function resetFixtures() {
  clearTerminalScrolledScope('slot:slot-1');
  execCalls.length = 0;
  admitCalls.length = 0;
  customExecHandler = null;
  nodeScrollCalls.length = 0;
  nativeRequestCalls.length = 0;
  nativeExecCalls.length = 0;
  ptyKeys.clear();
  linkedPtyKeys.clear();
  ptyWrites.length = 0;
  fixtureRuns.clear();
  nextExecResult = { stdout: 'scrolled\t%10\n', stderr: '', exitCode: 0 };
  connectedNode = Symbol('node');
  nodeLinkEnabled = false;
  poolLocal = true;
  onResolveTarget = null;
  onNativeExec = null;
  onWorkerCheck = null;
  onLoadPools = null;
  linkTurnedOff = false;
  attaches.length = 0;
  workerControlAllowedError = null;
  nativeOwnerError = null;
  nodeScrollBehavior = 'ok';
  nodeScrollPaneId = '%10';
  resolvedSlotTarget = null;
  nativeRequestBehavior = 'ok';
  onNativeRequestBeforeThrow = null;
}

function useRemotePool() {
  poolLocal = false;
  nodeLinkEnabled = true;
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

test('terminalWorkerScroll falls back to a safe pinned-pane copy-mode script on this machine only', async () => {
  resetFixtures();
  nodeScrollBehavior = 'unknown';
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: 's:0.0' };

  // A remote worker has no path but its node link.
  poolLocal = false;
  await assert.rejects(terminalWorkerScroll({ worker, direction: 'up', lines: 7 }), {
    code: 'NODE_LINK_DISABLED',
  });
  assert.equal(nodeScrollCalls.length, 0);
  nodeLinkEnabled = true;
  connectedNode = undefined;
  await assert.rejects(terminalWorkerScroll({ worker, direction: 'up', lines: 7 }), {
    code: 'NODE_TRANSPORT_UNAVAILABLE',
  });
  assert.equal(execCalls.length, 0);

  // Local fallback when this machine's node predates tmux.scroll
  resetFixtures();
  nodeScrollBehavior = 'unknown';
  assert.deepEqual(await terminalWorkerScroll({ worker, direction: 'up', lines: 7 }), {
    scrolled: true,
  });
  assert.equal(nodeScrollCalls.length, 1);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'local');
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
  useRemotePool();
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

test('a remote terminal never opens on this machine when its link setting changes meanwhile', async () => {
  const slot = { slotId: 'slot-1', interactive: true };
  resetFixtures();
  poolLocal = false;
  onResolveTarget = () => (nodeLinkEnabled = true);
  await assert.rejects(
    terminalSubscribe(slot, () => undefined),
    { code: 'NODE_LINK_DISABLED' },
  );
  assert.deepEqual(attaches, []);

  resetFixtures();
  poolLocal = false;
  nodeLinkEnabled = true;
  fixtureRuns.set('run-flip', makeWorkspaceRun({ id: 'run-flip', executionNodeId: pool.machine }));
  nextExecResult = { stdout: '', stderr: '', exitCode: 0 };
  onNativeExec = () => (nodeLinkEnabled = false);
  await assert.rejects(
    terminalSubscribe({ slotId: '', runId: 'run-flip', interactive: true }, () => undefined),
    { code: 'NODE_LINK_DISABLED' },
  );
  assert.deepEqual(attaches, []);

  // The link is off now: nothing about the workspace terminal reaches its node.
  nativeExecCalls.length = 0;
  const workspace = { slotId: '', runId: 'run-flip' };
  for (const attempt of [
    () => terminalSubscribe({ ...workspace, interactive: true }, () => undefined),
    () => terminalReinit(workspace),
    () => terminalScroll({ ...workspace, direction: 'up', lines: 3 }),
  ])
    await assert.rejects(attempt, { code: 'NODE_LINK_DISABLED' });
  assert.deepEqual([attaches.length, nativeExecCalls.length, nativeRequestCalls.length], [0, 0, 0]);

  // A worker terminal reports the transport it opened on, not the setting at the end.
  resetFixtures();
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: '%10' };
  onWorkerCheck = () => (nodeLinkEnabled = true);
  const opened = await terminalWorkerSubscribe({ worker }, () => undefined);
  assert.deepEqual([attaches, opened.inputDelivery], [['local'], 'pty']);

  // The loader returns no pool for this machine, whose own setting turns the link off: before the
  // request, or while it reads the pools.
  const rejected = {
    worker: { ...worker, nodeId: 'rejected' },
    direction: 'up',
    lines: 3,
  } as const;
  for (const setting of ['before', 'meanwhile']) {
    resetFixtures();
    if (setting === 'before') linkTurnedOff = true;
    else {
      nodeLinkEnabled = true;
      onLoadPools = () => {
        nodeLinkEnabled = false;
        linkTurnedOff = true;
      };
    }
    await assert.rejects(terminalWorkerScroll(rejected), { code: 'NODE_LINK_DISABLED' }, setting);
    assert.equal(nodeScrollCalls.length, 0, setting);
  }
});

test('an open terminal whose link was turned off refuses input and leaves copy mode alone', async () => {
  resetFixtures();
  useRemotePool();
  const worker: TmuxWorkerRef = { nodeId: pool.machine, session: 's', target: '%10' };
  fixtureRuns.set('run-open', makeWorkspaceRun({ id: 'run-open', executionNodeId: pool.machine }));
  const opened = {
    'slot-1': { slotId: 'slot-1' },
    'workspace:run-open': { slotId: '', runId: 'run-open' },
  };
  for (const [key, target] of Object.entries(opened)) {
    ptyKeys.add(key);
    linkedPtyKeys.add(key);
    await terminalScroll({ ...target, direction: 'up', lines: 3 });
  }
  const workerKey = `${worker.nodeId}:${worker.target}`;
  ptyKeys.add(workerKey);
  linkedPtyKeys.add(workerKey);
  await terminalWorkerScroll({ worker, direction: 'up', lines: 3 });

  nodeLinkEnabled = false;
  for (const attempt of [
    ...Object.values(opened).map((target) => () => terminalInput({ ...target, data: 'x' })),
    () => terminalWorkerInput({ worker, data: 'x' }),
  ])
    await assert.rejects(attempt, { code: 'NODE_LINK_DISABLED' });
  assert.deepEqual([execCalls.length, nativeExecCalls.length, ptyWrites.length], [0, 0, 0]);
});

test('terminalScroll refuses transferred review workspaces and enforces owner authority', async () => {
  resetFixtures();
  useRemotePool();
  fixtureRuns.set(
    'run-transferred',
    makeWorkspaceRun({
      id: 'run-transferred',
      executionNodeId: pool.machine,
      transferredTo: { runId: 'run-successor', generation: 2 },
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
  useRemotePool();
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
  useRemotePool();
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
  useRemotePool();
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

  // If workspace transfers while requestNativeNode is failing with unknown method, fallback must refuse.
  resetFixtures();
  useRemotePool();
  nativeRequestBehavior = 'unknown';
  const racingRun = makeWorkspaceRun({
    id: 'run-transfer-race',
    executionNodeId: pool.machine,
    nativeOwnerPrincipalId: 'principal-carol',
  });
  fixtureRuns.set('run-transfer-race', racingRun);
  onNativeRequestBeforeThrow = () => {
    racingRun.reviewWorkspace!.transferredTo = { runId: 'run-next', generation: 3 };
  };
  await assert.rejects(
    terminalScroll({ runId: 'run-transfer-race', direction: 'up', lines: 4 }),
    (error: unknown) =>
      (error as { code?: string }).code === 'STALE_AUTHORITY' &&
      /run-next/.test((error as Error).message),
  );
  assert.equal(nativeRequestCalls.length, 1);
  assert.equal(nativeExecCalls.length, 0);
});

test('tmuxExitCopyModeShellCommand continues outer script on benign not-in-a-mode and aborts on real errors', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-exit-copy-mode-'));
  try {
    const fakeBin = path.join(dir, 'tmux');
    // Fake tmux script controlled by FAKE_CANCEL_MODE env var (never touches any real tmux server).
    writeFileSync(
      fakeBin,
      [
        '#!/bin/sh',
        'if [ "$1" = "display-message" ]; then',
        '  case "$5" in',
        '    "#{pane_id}") echo "%7" ;;',
        '    "#{pane_in_mode}") echo "1" ;;',
        '  esac',
        '  exit 0',
        'fi',
        'if [ "$1" = "send-keys" ]; then',
        '  if [ "$FAKE_CANCEL_MODE" = "not-in-mode" ]; then',
        '    echo "not in a mode" >&2',
        '    exit 1',
        '  fi',
        '  echo "server exited unexpectedly" >&2',
        '  exit 1',
        'fi',
        'exit 0',
      ].join('\n'),
    );
    chmodSync(fakeBin, 0o755);

    // Strip the host TMUX_BIN lookup so our fake binary is guaranteed to run.
    const composed = `${tmuxExitCopyModeShellCommand('%7').replace(/^[\s\S]*?exit 127; \}/, `TMUX_BIN=${JSON.stringify(fakeBin)}`)}\necho AFTER`;

    // Benign "not in a mode" race exits only the subshell: outer script MUST still run echo AFTER.
    const benign = await execFileAsync('bash', ['-c', composed], {
      env: { ...process.env, FAKE_CANCEL_MODE: 'not-in-mode' },
    });
    assert.equal(benign.stdout.trim(), 'AFTER');

    // Genuine error MUST abort before echo AFTER.
    await assert.rejects(
      execFileAsync('bash', ['-c', composed], {
        env: { ...process.env, FAKE_CANCEL_MODE: 'fatal' },
      }),
      (error: unknown) => {
        const execError = error as { stdout?: string; stderr?: string };
        return (
          !(execError.stdout ?? '').includes('AFTER') &&
          /server exited unexpectedly/.test(execError.stderr ?? '')
        );
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('direct slot PTY matches scrolled state by stable pane_id and cancels copy-mode through the slot executor', async () => {
  resetFixtures();
  nodeScrollPaneId = '%77';
  // Scroll via bare session alias `slot-1`, which resolves to stable pane_id `%77`.
  assert.deepEqual(await terminalScroll({ slotId: 'slot-1', direction: 'up', lines: 5 }), {
    scrolled: true,
  });

  // Attach a direct PTY; type via `%77` target.
  ptyKeys.add('slot-1');
  resolvedSlotTarget = '%77';
  execCalls.length = 0;
  nextExecResult = { stdout: '', stderr: '', exitCode: 0 };

  await terminalInput({ slotId: 'slot-1', data: 'ls\r' });

  // Must cancel copy-mode on the slot's machine, targeting %77, then writePty.
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0]?.kind, 'slot');
  const cancelScript = execCalls[0]?.command ?? '';
  assert.match(cancelScript, /display-message -p -t '%77' '#\{pane_id\}'/);
  assert.match(cancelScript, /send-keys -t "\$pane_id" -X cancel/);
  assert.deepEqual(ptyWrites, [{ key: 'slot-1', data: 'ls\r' }]);

  // Subsequent keystroke pays zero extra probes because scrolled state was cleared.
  execCalls.length = 0;
  await terminalInput({ slotId: 'slot-1', data: 'pwd\r' });
  assert.equal(execCalls.length, 0);
  assert.equal(ptyWrites.length, 2);

  // Bounded tracked-pane probe: checks ONLY tracked %81 (never `list-panes -a`),
  // handles login-shell .zprofile banner noise via framed output, and evicts stale markers.
  nodeScrollPaneId = '%81';
  assert.deepEqual(await terminalScroll({ slotId: 'slot-1', direction: 'up', lines: 3 }), {
    scrolled: true,
  });
  resolvedSlotTarget = null; // bare alias 'slot-1'
  execCalls.length = 0;
  // Login shell banner noise before/after framed __FS_TMUX_PANE__ output must be ignored,
  // and reporting empty in-mode list prunes stale/exited %81 immediately.
  nextExecResult = {
    stdout: 'Welcome from .zprofile!\n__FS_TMUX_PANE__\t%82\t\nlogout banner\n',
    stderr: '',
    exitCode: 0,
  };
  await terminalInput({ slotId: 'slot-1', data: 'a' });
  assert.equal(execCalls.length, 1, 'probes tracked %81 once and evicts it');
  const probeScript = execCalls[0]?.command ?? '';
  assert.match(probeScript, /for pid in '%81'; do/);
  assert.doesNotMatch(probeScript, /list-panes -a/);

  // Once stale %81 is evicted, subsequent keystrokes pay ZERO probes.
  await terminalInput({ slotId: 'slot-1', data: 'b' });
  await terminalInput({ slotId: 'slot-1', data: 'c' });
  assert.equal(
    execCalls.length,
    1,
    'after pruning stale %81, subsequent keystrokes pay zero probes',
  );

  // Framed output parsers also ignore .zprofile noise on scroll fallback results.
  assert.deepEqual(
    parseTmuxScrollShellResult(
      {
        stdout: 'banner line\n__FS_TMUX_SCROLL__\tscrolled\t%91\ntrailing noise\n',
        stderr: '',
        exitCode: 0,
      },
      'slot-1',
    ),
    { scrolled: true, paneId: '%91' },
  );
  assert.deepEqual(
    parseResolvedPaneState(
      {
        stdout: 'banner line\n__FS_TMUX_PANE__\t%82\t%81\n',
        stderr: '',
        exitCode: 0,
      },
      'slot-1',
    ),
    { paneId: '%82', inModePaneIds: new Set(['%81']) },
  );
});

test('review workspace PTY input serializes with scroll, cancels copy-mode before reserving followup, and aborts on cancel failure', async () => {
  resetFixtures();
  poolLocal = true;
  const run = makeWorkspaceRun({
    id: 'run-pty-cancel',
    executionNodeId: 'local',
    transport: 'tmux',
    retained: true,
  });
  fixtureRuns.set('run-pty-cancel', run);
  ptyKeys.add('workspace:run-pty-cancel');

  // Scroll up puts the retained tmux-transport review workspace into copy-mode.
  assert.deepEqual(await terminalScroll({ runId: 'run-pty-cancel', direction: 'up', lines: 4 }), {
    scrolled: true,
  });

  // If copy-mode exit fails, terminalInput must reject BEFORE admitting a follow-up or writing to PTY.
  nextExecResult = { stdout: '', stderr: 'tmux cancel failed', exitCode: 1 };
  await assert.rejects(
    terminalInput({ slotId: '', runId: 'run-pty-cancel', data: 'hello\r' }),
    /tmux exit copy-mode .* failed: tmux cancel failed/,
  );
  assert.equal(
    admitCalls.length,
    0,
    'failed copy-mode cancel must not reserve follow-up admission',
  );
  assert.equal(ptyWrites.length, 0);

  // Serialize concurrent scroll behind in-flight input so earlier input cannot clear a newer scroll marker.
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  let notifyCancelStarted!: () => void;
  const cancelStartedPromise = new Promise<void>((resolve) => {
    notifyCancelStarted = resolve;
  });
  const order: string[] = [];
  customExecHandler = async (call) => {
    if (call.command.includes('-X cancel')) {
      order.push('cancel-start');
      notifyCancelStarted();
      await cancelGate;
      order.push('cancel-done');
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (call.command.includes('scroll-up')) {
      order.push('scroll-up');
      return { stdout: '__FS_TMUX_SCROLL__\tscrolled\t%10\n', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  const inputPromise = terminalInput({ slotId: '', runId: 'run-pty-cancel', data: 'hello\r' });
  await cancelStartedPromise;
  // Issue a new scroll while input is awaiting copy-mode cancel and give the event loop time
  // to run past resolveWorkspaceTerminal if serialization were absent.
  const scrollPromise = terminalScroll({ runId: 'run-pty-cancel', direction: 'up', lines: 3 });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(order, ['cancel-start']);
  releaseCancel();
  await Promise.all([inputPromise, scrollPromise]);

  assert.deepEqual(order, ['cancel-start', 'cancel-done', 'scroll-up']);
  assert.equal(admitCalls.length, 1, 'retained tmux review workspace must admit follow-up once');
  assert.deepEqual(ptyWrites, [{ key: 'workspace:run-pty-cancel', data: 'hello\r' }]);

  // The newer scroll that ran after input must STILL be tracked (next input cancels copy-mode again).
  customExecHandler = null;
  execCalls.length = 0;
  nextExecResult = { stdout: '', stderr: '', exitCode: 0 };
  await terminalInput({ slotId: '', runId: 'run-pty-cancel', data: 'x' });
  assert.ok(
    execCalls.some((c) => c.command.includes('-X cancel')),
    'newer serialized scroll marker must not have been cleared by the earlier input',
  );
});
