import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import {
  NODE_LINK_LIMITS,
  type NodeLinkAuthority,
  nodeLinkCapabilities,
  type NodeLinkCommand,
  nodeLinkCommandDeadline,
  NodeLinkFailure,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { NodeLinkAgent } from '../../../node/src/link/agent.js';
import { NodeLinkCommands } from '../../../node/src/link/commands.js';
import { NodeLinkQueue } from '../../../node/src/link/queue.js';

const suiteRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-rpc-suite-')));
const previousPool = process.env.FARMSLOT_POOL_DIR;
process.env.FARMSLOT_POOL_DIR = path.join(suiteRoot, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR);
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(suiteRoot, 'status.json');
process.env.FARMSLOT_RUNS_DIR = path.join(suiteRoot, 'runs');
process.env.FARMSLOT_PROJECTS_DIR = path.join(suiteRoot, 'projects');
after(async () => {
  if (previousPool === undefined) delete process.env.FARMSLOT_POOL_DIR;
  else process.env.FARMSLOT_POOL_DIR = previousPool;
  await rm(suiteRoot, { recursive: true, force: true });
});
const { getNode, registerNode, unregisterByWs } = await import('./machine-registry.js');
const { acceptNodeLinkStream, invokeNodeLink } = await import('./node-link.js');
const { createNodeLinkCommandId } = await import('./node-link.js');
const { nodeLinkRequestBytes } = await import('./node-link-connection.js');
const { handleNodeResponse, NodeExecUnconfirmedError, NodeTransportUnavailableError } =
  await import('./node-rpc.js');

test('typed node link streams real argv output and reuses the durable receipt without executing twice', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-rpc-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-rpc-fixture';
  const { principal, gatewaySocket } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const authority: NodeLinkAuthority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: principal,
    grantId: 'process-policy',
    approvalId: 'fixture-approval',
    approval: 'framework',
  };
  let output = '';
  const dispatches: ReturnType<typeof getNode>[] = [];
  const dispatchCountsAtSend: number[] = [];
  const send = gatewaySocket.send.bind(gatewaySocket);
  let commandWriteFailure: Error | undefined;
  t.mock.method(
    gatewaySocket,
    'send',
    (raw: string, options: { compress: boolean }, callback?: (error?: Error) => void) => {
      if (JSON.parse(raw).method === 'node.link.command') {
        dispatchCountsAtSend.push(dispatches.length);
        if (commandWriteFailure) {
          callback?.(commandWriteFailure);
          return;
        }
      }
      send(raw, options, callback);
    },
  );
  const invocation = {
    commandId: 'retained-process-command',
    target: { nodeId: machine, resourceId: 'fixture-process' },
    authority,
    assertCurrent: () => undefined,
    onDispatch: (node: ReturnType<typeof getNode>) => dispatches.push(node),
    onOutput: (_stream: 'stdout' | 'stderr', data: string) => {
      output += data;
    },
  };
  const request = {
    operation: 'process.run' as const,
    input: {
      argv: [process.execPath, '-e', 'process.stdout.write("NODE_LINK_REAL_PROCESS")'],
      cwd: root,
      timeoutMs: 1000,
      maxOutputBytes: 1024,
    },
  };
  // Only the pool's own setting turns the link off.
  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({
      machine,
      host: 'ssh.invalid',
      ssh_user: 'fixture',
      env: { FARMSLOT_NODE_LINK_ENABLED: '0' },
    }),
  );
  await assert.rejects(invokeNodeLink(request, invocation), { code: 'NODE_LINK_DISABLED' });
  assert.equal(output, '');
  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({ machine, host: 'ssh.invalid', ssh_user: 'fixture', env: {} }),
  );
  const receipt = await invokeNodeLink(request, invocation);
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.closeoutConfirmed, true);
  assert.deepEqual(dispatchCountsAtSend, [0]);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0], getNode(machine));
  assert.equal(output, 'NODE_LINK_REAL_PROCESS');
  assert.deepEqual(receipt.result, { exitCode: 0, stdout: output, stderr: '' });
  // A repeat cannot emit another process output frame; it reads the settled outcome.
  output = '';
  assert.deepEqual(await invokeNodeLink(request, invocation), receipt);
  assert.equal(dispatches.length, 1);
  assert.equal(output, '');
  await assert.rejects(
    invokeNodeLink(
      {
        ...request,
        input: { ...request.input, argv: [process.execPath, '-e', 'process.exit(9)'] },
      },
      invocation,
    ),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  const writeFailure = new Error('fixture socket write failed before close');
  commandWriteFailure = writeFailure;
  await assert.rejects(
    invokeNodeLink(request, { ...invocation, commandId: 'failed-write-command' }),
    (error: unknown) => {
      assert(error instanceof NodeExecUnconfirmedError);
      assert.equal(error.executionConnection, gatewaySocket);
      assert.equal(dispatches.length, 1);
      assert.equal(error.reason, 'disconnected');
      assert.match(error.message, /send failed: fixture socket write failed before close/);
      assert(error.cause instanceof NodeTransportUnavailableError);
      assert.equal(error.cause.cause, writeFailure);
      return true;
    },
  );
});

/** A node from before `inlineGrant`: the gateway authorizes its commands with their own request. */
function dropInlineGrant(machine: string): void {
  const node = getNode(machine);
  assert(node?.nodeLink?.inlineGrant);
  delete node.nodeLink.inlineGrant;
}

async function linkedNode(
  t: TestContext,
  root: string,
  machine: string,
  dropCommandReply = false,
  fileReadFixture?: string,
  replyDelayMs = 0,
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const accepted = new Promise<WebSocket>((resolve) => server.once('connection', resolve));
  const nodeSocket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const gatewaySocket = await accepted;
  await new Promise<void>((resolve) => nodeSocket.once('open', resolve));
  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({ machine, env: { FARMSLOT_NODE_LINK_ENABLED: '1' } }),
  );
  const principal = { principalId: 'node-fixture', generation: 0 };
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    machine,
    principal,
    () => nodeSocket.readyState === WebSocket.OPEN,
    (frame) => {
      nodeSocket.send(JSON.stringify(frame));
      return true;
    },
  );
  t.after(async () => {
    try {
      await agent.retire();
    } finally {
      unregisterByWs(gatewaySocket);
      nodeSocket.terminate();
      gatewaySocket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  const calls: Array<{ method: string; params: unknown }> = [];
  let cancelRequestId: string | undefined;
  let markCancelAcknowledged!: () => void;
  const cancelAcknowledged = new Promise<void>((resolve) => {
    markCancelAcknowledged = resolve;
  });
  let markDelayedReplyReady!: () => void;
  const delayedReplyReady = new Promise<void>((resolve) => {
    markDelayedReplyReady = resolve;
  });
  let markCommandHandled!: () => void;
  const commandHandled = new Promise<void>((resolve) => {
    markCommandHandled = resolve;
  });
  nodeSocket.on('message', async (raw) => {
    const frame = JSON.parse(raw.toString());
    calls.push({ method: frame.method, params: frame.params });
    if (frame.method === 'node.link.cancel') cancelRequestId = frame.id;
    try {
      const payload =
        frame.method === 'fs.read' && fileReadFixture !== undefined
          ? { content: fileReadFixture }
          : await agent.handle(frame.method, frame.params);
      if (frame.method === 'node.link.command') markCommandHandled();
      if (replyDelayMs && frame.method === 'node.link.command') {
        const delay = new Promise<void>((resolve) => setTimeout(resolve, replyDelayMs));
        markDelayedReplyReady();
        await delay;
      }
      if (!dropCommandReply || frame.method !== 'node.link.command')
        nodeSocket.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload }));
    } catch (error) {
      nodeSocket.send(
        JSON.stringify({
          type: 'res',
          id: frame.id,
          ok: false,
          error: {
            code:
              error instanceof NodeLinkFailure
                ? error.code
                : error instanceof Error &&
                    'code' in error &&
                    (error as { code?: unknown }).code === 'NODE_SHUTTING_DOWN'
                  ? 'NODE_SHUTTING_DOWN'
                  : 'EXECUTION_FAILED',
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      );
    }
  });
  gatewaySocket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === 'res') {
      handleNodeResponse(
        frame.id,
        frame.ok,
        frame.payload,
        frame.error?.message,
        frame.error?.code,
        gatewaySocket,
      );
      if (frame.id === cancelRequestId) markCancelAcknowledged();
    } else if (frame.event === 'node.link.stream')
      acceptNodeLinkStream(gatewaySocket, frame.payload);
  });
  registerNode(
    machine,
    process.pid,
    gatewaySocket,
    PROTOCOL_VERSION,
    PROTOCOL_VERSION,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    () => true,
    true,
    true,
    {
      node: { protocolVersion: PROTOCOL_VERSION },
      nodeLink: nodeLinkCapabilities(agent.capabilities),
      nodePrincipal: principal,
    },
  );
  return {
    agent,
    principal,
    calls,
    cancelAcknowledged,
    delayedReplyReady,
    commandHandled,
    gatewaySocket,
  };
}

test('flagged task staging uses node commands, preserves existing artifacts and publishes executable marker last', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-task-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-task-fixture';
  const { calls } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const task = path.join(root, 'source'),
    workspace = path.join(root, 'workspace');
  await mkdir(path.join(task, 'inputs'), { recursive: true });
  await mkdir(path.join(task, 'artifacts'));
  await mkdir(path.join(workspace, 'tasks/task/artifacts'), { recursive: true });
  await writeFile(path.join(task, 'TASK.md'), '# Task');
  await writeFile(path.join(task, 'CHECKLIST.md'), '- [ ] one');
  await writeFile(path.join(task, 'mark'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  await writeFile(path.join(task, 'inputs/input.json'), '{"frozen":true}');
  await writeFile(path.join(task, 'inputs/checklist.md.worker'), 'gateway mirror must stay here');
  await writeFile(path.join(task, 'artifacts/existing.txt'), 'gateway must not overwrite');
  await writeFile(path.join(workspace, 'tasks/task/artifacts/existing.txt'), 'node-owned');
  const { createRun } = await import('../runs/store.js');
  const run = createRun(
    {
      project: 'fixture',
      flowType: 'dev',
      ticketOrPr: 'Node task staging',
      slotId: 'fixture-slot',
      taskFile: path.join(task, 'TASK.md'),
      runner: 'codex',
      completionPolicy: 'artifact-only',
      pipelineReview: 'none',
    },
    { deferBackgroundPersist: true },
  );
  await writeFile(
    path.join(suiteRoot, 'status.json'),
    JSON.stringify({ slots: [{ slot: run.slotId, slot_epoch: 1, current_run_id: run.id }] }),
  );
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { copyTaskThroughNodeLink } = await import('./node-link-task-copy.js');
  const vars = makeVars({
    slotId: 'fixture-slot',
    machine,
    host: 'remote.invalid',
    repo: workspace,
    remoteRepo: workspace,
  });
  await copyTaskThroughNodeLink(run, vars, task, path.join(workspace, 'tasks/task'));
  assert.equal(await readFile(path.join(workspace, 'tasks/task/TASK.md'), 'utf8'), '# Task');
  await assert.rejects(readFile(path.join(workspace, 'tasks/task/inputs/checklist.md.worker')), {
    code: 'ENOENT',
  });
  assert.equal(
    await readFile(path.join(workspace, 'tasks/task/inputs/input.json'), 'utf8'),
    '{"frozen":true}',
  );
  assert.equal(
    await readFile(path.join(workspace, 'tasks/task/artifacts/existing.txt'), 'utf8'),
    'node-owned',
  );
  assert.equal((await stat(path.join(workspace, 'tasks/task/mark'))).mode & 0o777, 0o755);
  const writes = calls.flatMap((call) => {
    const value = call.params;
    if (
      call.method !== 'node.link.command' ||
      !value ||
      typeof value !== 'object' ||
      !('command' in value)
    )
      return [];
    const { operation, input } = value.command as NodeLinkCommand;
    if (operation !== 'file.write-files') return [];
    return (input as { files: { path: string }[] }).files.map((file) => file.path);
  });
  assert.equal(writes.at(-1), 'tasks/task/mark');
  assert(
    calls.every((call) => call.method.startsWith('node.link.')),
    'Task staging must not use the legacy exec or SSH adapters',
  );
  const { updateSlotStatus } = await import('../core/state.js');
  const { createNodeLinkTaskStager } = await import('./node-link-task-copy.js');
  const stager = await createNodeLinkTaskStager(
    { runId: run.id, taskFile: run.taskFile! },
    vars,
    task,
    path.join(workspace, 'tasks/task'),
  );
  await updateSlotStatus('fixture-slot', { slot_epoch: 2, current_run_id: 'successor' });
  const beforeStaleWrite = calls.length;
  await assert.rejects(stager.upload(path.join(task, 'TASK.md'), 'TASK.md', false), {
    code: 'STALE_AUTHORITY',
  });
  assert.equal(calls.length, beforeStaleWrite);
});

test(
  'real WebSocket PTY confirms start, resize, streamed data and cancelled closeout',
  { timeout: 10_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-pty-rpc-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-pty-fixture';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const controller = new AbortController();
    t.after(() => controller.abort());
    let started!: () => void;
    let readable!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const data = new Promise<void>((resolve) => {
      readable = resolve;
    });
    let command: import('@farmslot/protocol').NodeLinkCommand | undefined;
    let text = '';
    const result = invokeNodeLink(
      {
        operation: 'process.run',
        input: {
          argv: [
            process.execPath,
            '-e',
            'process.stdout.write("PTY_BEGIN");process.on("SIGWINCH",()=>process.stdout.write("COLS="+process.stdout.columns));setInterval(()=>{},1000)',
          ],
          cwd: root,
          timeoutMs: 5000,
          maxOutputBytes: 65536,
          terminal: { cols: 80, rows: 24 },
        },
      },
      {
        commandId: 'pty-command',
        target: { nodeId: machine, resourceId: 'pty-observer' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'pty-policy',
          approvalId: 'pty-approval',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
        signal: controller.signal,
        timeoutMs: 6000,
        onStarted: (value) => {
          command = value;
          started();
        },
        onOutput: (_stream, value) => {
          text += value;
          if (text.includes('PTY_BEGIN')) readable();
        },
      },
    );
    await ready;
    await data;
    const { getNode } = await import('./machine-registry.js');
    const { sendNodeRequest } = await import('./node-rpc.js');
    const node = getNode(machine);
    assert(node);
    await sendNodeRequest(
      node,
      'node.link.terminal.resize',
      { command, size: { cols: 110, rows: 30 } },
      { requireSameConnection: true },
    );
    controller.abort();
    const receipt = await result;
    assert.equal(receipt.state, 'cancelled');
    assert.equal(receipt.closeoutConfirmed, true);
    assert.match(text, /PTY_BEGIN/);
  },
);

test(
  'lost mutation reply preserves the lifecycle unconfirmed-closeout contract and reconciles without replay',
  { timeout: 10_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-lost-reply-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-lost-reply-fixture';
    const { principal, commandHandled } = await linkedNode(t, root, machine, true);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const { NodeExecUnconfirmedError } = await import('./node-rpc.js');
    const request = {
      operation: 'file.write' as const,
      input: { root, relPath: 'once.txt', content: 'once', expectedHash: null },
    };
    const invocation = {
      commandId: 'lost-mutation',
      target: { nodeId: machine, resourceId: 'workspace' },
      root,
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: principal,
        grantId: 'file-policy',
        approvalId: 'file-approval',
        approval: 'framework' as const,
      },
      timeoutMs: 1000,
      assertCurrent: () => undefined,
    };
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const lost = assert.rejects(invokeNodeLink(request, invocation), NodeExecUnconfirmedError);
    // The node applied the write and dropped its reply. Expire the 1 s + 5 s transport budget.
    await commandHandled;
    t.mock.timers.tick(6000);
    await lost;
    assert.equal(await readFile(path.join(root, 'once.txt'), 'utf8'), 'once');
    const receipt = await invokeNodeLink(request, invocation);
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.closeoutConfirmed, true);
  },
);

test(
  'failed output consumer cancels its producer and retains confirmed closeout',
  { timeout: 5000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-consumer-failure-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-consumer-failure';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const commandId = 'consumer-failure';
    const failure = new Error('Owned fixture consumer failed');
    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'process.run',
          input: {
            argv: [
              process.execPath,
              '-e',
              'process.stdout.write("x".repeat(100000));setInterval(()=>{},1000)',
            ],
            cwd: root,
            timeoutMs: 1000,
            maxOutputBytes: 1024 * 1024,
          },
        },
        {
          commandId,
          target: { nodeId: machine, resourceId: 'process' },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: 'process-policy',
            approvalId: 'process-approval',
            approval: 'framework',
          },
          assertCurrent: () => undefined,
          timeoutMs: 2000,
          onOutput: () => {
            throw failure;
          },
        },
      ),
      (error: unknown) => error === failure,
    );
    const { createHash } = await import('node:crypto');
    const stored = JSON.parse(
      await readFile(
        path.join(
          root,
          'node-link-intents',
          machine,
          createHash('sha256').update(commandId).digest('hex') + '.json',
        ),
        'utf8',
      ),
    );
    assert.equal(stored.receipt.state, 'cancelled');
    assert.equal(stored.receipt.closeoutConfirmed, true);
  },
);

test(
  'changed resource authority stops stream delivery before applying successor output',
  { timeout: 5000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-stream-authority-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-stream-authority';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    let current = true;
    let applied = 0;
    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'process.run',
          input: {
            argv: [process.execPath, '-e', 'setInterval(()=>process.stdout.write("chunk"),10)'],
            cwd: root,
            timeoutMs: 1000,
            maxOutputBytes: 65536,
          },
        },
        {
          commandId: 'authority-output',
          target: { nodeId: machine, resourceId: 'leased-workspace' },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: 'process-policy',
            approvalId: 'process-approval',
            approval: 'framework',
          },
          timeoutMs: 2000,
          assertCurrent: () => {
            if (!current)
              throw new NodeLinkFailure('STALE_AUTHORITY', 'Owned fixture lease changed');
          },
          onOutput: () => {
            applied++;
            current = false;
          },
        },
      ),
      { code: 'STALE_AUTHORITY' },
    );
    assert.equal(applied, 1);
  },
);

test('gateway-local pilot resolves node support on its execution node', async () => {
  const machine = 'node-link-colocated-support';
  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({ machine, env: { FARMSLOT_NODE_LINK_ENABLED: '1' } }),
  );
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { selectedNodeSupportDir } = await import('../node-support/ensure.js');
  let calls = 0;
  const selected = await selectedNodeSupportDir(
    makeVars({ machine, host: '127.0.0.1' }),
    '.agent',
    undefined,
    {
      exec: async () => {
        calls++;
        return { exitCode: 0, stdout: '/node/support/exact-source', stderr: '' };
      },
    },
  );
  assert.equal(selected, '/node/support/exact-source');
  assert.equal(calls, 1);
});

test(
  'output exceeding stream credit drains with integrity while metadata remains usable',
  { timeout: 10_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-bulk-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-bulk-fixture';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const { inspectNodeLinkPrograms } = await import('./node-link.js');
    let metadata: Promise<unknown> | undefined;
    let delivered = 0;
    const receipt = await invokeNodeLink(
      {
        operation: 'process.run',
        input: {
          argv: [
            process.execPath,
            '-e',
            'process.stdout.write("X".repeat(600000));process.stderr.write("Y".repeat(500000))',
          ],
          cwd: root,
          timeoutMs: 5000,
          maxOutputBytes: 2 * 1024 * 1024,
        },
      },
      {
        commandId: 'bulk-output',
        target: { nodeId: machine, resourceId: 'bulk-process' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'bulk-policy',
          approvalId: 'bulk-approval',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
        timeoutMs: 6000,
        onOutput: (_stream, text) => {
          delivered += Buffer.byteLength(text);
          metadata ??= inspectNodeLinkPrograms(machine, ['node']);
        },
      },
    );
    assert(metadata);
    await metadata;
    assert.equal(receipt.state, 'completed');
    assert.equal(delivered, 1_100_000);
    const result = receipt.result;
    assert(
      result &&
        typeof result === 'object' &&
        'stdout' in result &&
        typeof result.stdout === 'string' &&
        'stderr' in result &&
        typeof result.stderr === 'string',
    );
    assert.equal(result.stdout.length, 600000);
    assert.equal(result.stderr.length, 500000);
    assert.equal(result.stdout.replaceAll('X', ''), '');
    assert.equal(result.stderr.replaceAll('Y', ''), '');
  },
);

test('a linked slot command receives private stdin that no durable record keeps', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-stdin-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const machine = 'node-link-stdin';
  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({ machine, env: { FARMSLOT_NODE_LINK_ENABLED: '1' } }),
  );
  const { calls } = await linkedNode(t, root, machine);
  const { execOnSlot } = await import('../core/exec.js');
  const { makeVars } = await import('../runners/test-fixtures.js');
  const vars = makeVars({
    slotId: 'stdin-slot',
    machine,
    host: 'stdin.invalid',
    osType: process.platform,
    remoteRepo: root,
  });
  const stdin = 'dummy-linked-secret';
  // The command reports only the length it read, so its receipt holds no copy either.
  const result = await execOnSlot(vars, 'wc -c', { stdin, timeout: 5000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), String(stdin.length));
  const carriers = calls.filter((call) => JSON.stringify(call).includes(stdin));
  assert.deepEqual(
    carriers.map((call) => call.method),
    ['node.link.command'],
  );
  const saved = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) =>
    entry.isFile(),
  );
  assert.ok(saved.length > 0);
  for (const entry of saved)
    assert.equal((await readFile(path.join(entry.parentPath, entry.name))).includes(stdin), false);
  // Stdin is part of the command's identity: a settled key answers only for the same input.
  const commandId = createNodeLinkCommandId();
  const keyed = (text: string) =>
    execOnSlot(vars, 'wc -c', { stdin: text, timeout: 5000, commandId });
  const queued = t.mock.method(NodeLinkQueue.prototype, 'run');
  const large = 'x'.repeat(100_000);
  const first = await keyed(large);
  assert.equal(first.stdout.trim(), String(large.length));
  // The node's queue budget counts the stdin its frame carried.
  assert.ok(queued.mock.calls.some((call) => Number(call.arguments[1]) > large.length));
  const executed = queued.mock.callCount();
  assert.deepEqual(await keyed(large), first);
  await assert.rejects(keyed('y'.repeat(100_000)), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(execOnSlot(vars, 'wc -c', { timeout: 5000, commandId }), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
  assert.equal(queued.mock.callCount(), executed);
  // Stdin alone can exceed the frame, which would otherwise drop the node's connection.
  await assert.rejects(
    execOnSlot(vars, 'wc -c', { stdin: 'x'.repeat(NODE_LINK_LIMITS.frameBytes), timeout: 5000 }),
    { code: 'FRAME_TOO_LARGE' },
  );
  const request = {
    operation: 'process.run' as const,
    input: { argv: ['true'], cwd: '/', timeoutMs: 1000, maxOutputBytes: 1024 },
  };
  assert.equal(
    nodeLinkRequestBytes(request, large) - nodeLinkRequestBytes(request, undefined),
    large.length + 2,
  );
  // A node that does not take stdin is refused before anything is sent.
  delete getNode(machine)!.nodeLink!.stdin;
  const before = calls.length;
  await assert.rejects(execOnSlot(vars, 'wc -c', { stdin }), { code: 'UNSUPPORTED_OPERATION' });
  assert.equal(calls.length, before);
});

test('explicit account import uses the connected pilot node without reading real credentials', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const machine = 'node-link-import-fixture';
  const fixture = '{"version":1,"profiles":{}}';
  const { calls } = await linkedNode(t, root, machine, false, fixture);
  const { userInfo } = await import('node:os');
  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({
      machine,
      host: `${machine}.invalid`,
      ssh_user: userInfo().username,
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
      slots: [],
    }),
  );
  const { importRemoteOpenClaw } = await import('../llm/auth-resolve.js');
  assert.deepEqual(
    await importRemoteOpenClaw(`${machine}.invalid`, userInfo().username),
    JSON.parse(fixture),
  );
  assert.deepEqual(
    calls.filter((call) => call.method === 'fs.read').map((call) => call.params),
    [{ root: '~', relPath: '.openclaw/agents/main/agent/auth-profiles.json' }],
  );
});

test('repeated task staging applies A to B to A rather than reusing an old completed receipt', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-task-generations-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-task-generations';
  await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { createNodeLinkTaskStager } = await import('./node-link-task-copy.js');
  const slotId = 'staging-generation-slot';
  await writeFile(
    path.join(suiteRoot, 'status.json'),
    JSON.stringify({ slots: [{ slot: slotId, slot_epoch: 1 }] }),
  );
  const task = path.join(root, 'source');
  const workspace = path.join(root, 'workspace');
  await mkdir(task);
  await mkdir(workspace);
  const source = path.join(task, 'TASK.md');
  const vars = makeVars({
    slotId,
    machine,
    host: 'remote.invalid',
    repo: workspace,
    remoteRepo: workspace,
  });
  for (const content of ['A', 'B', 'A']) {
    await writeFile(source, content);
    const stager = await createNodeLinkTaskStager(
      { taskFile: source },
      vars,
      task,
      path.join(workspace, 'tasks/task'),
    );
    await stager.upload(source, 'TASK.md', false);
    assert.equal(await readFile(path.join(workspace, 'tasks/task/TASK.md'), 'utf8'), content);
  }
});

test('a worker tidying its checkout neither sees nor breaks an active task transfer', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-task-hidden-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-task-hidden';
  const { agent } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      encoding: 'utf8',
    });
  const main = path.join(root, 'main');
  const workspace = path.join(root, 'workspace');
  await mkdir(main);
  git(main, 'init', '-q');
  await writeFile(path.join(main, '.gitignore'), 'tasks/\n');
  git(main, 'add', '.');
  git(main, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', workspace);
  const statuses: string[] = [];
  const handle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    const result = await handle(method, value);
    if (method !== 'node.link.command') return result;
    // What the finishing worker of TAT-4648 did between two transfer commands.
    statuses.push(git(workspace, 'status', '--porcelain', '--untracked-files=all'));
    await rm(path.join(workspace, '.node-link-staging'), { recursive: true, force: true });
    git(workspace, 'clean', '-fdq');
    return result;
  });
  const slotId = 'staging-hidden-slot';
  await writeFile(
    path.join(suiteRoot, 'status.json'),
    JSON.stringify({ slots: [{ slot: slotId, slot_epoch: 1 }] }),
  );
  const task = path.join(root, 'source');
  await mkdir(task);
  const source = path.join(task, 'TASK.md');
  const content = 'x'.repeat(NODE_LINK_LIMITS.chunkBytes * 2 + 1);
  await writeFile(source, content);
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { createNodeLinkTaskStager } = await import('./node-link-task-copy.js');
  const stager = await createNodeLinkTaskStager(
    { taskFile: source },
    makeVars({
      slotId,
      machine,
      host: 'remote.invalid',
      repo: workspace,
      remoteRepo: workspace,
    }),
    task,
    path.join(workspace, 'tasks/task'),
  );
  await stager.upload(source, 'TASK.md', false);
  // mkdir, three ranges and the commit.
  assert.deepEqual(statuses, ['', '', '', '', '']);
  assert.equal(await readFile(path.join(workspace, 'tasks/task/TASK.md'), 'utf8'), content);
});

test('a process timeout returns its confirmed result after teardown rather than a transport timeout', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-deadline-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-deadline';
  const { principal, agent } = await linkedNode(t, root, machine);
  const handle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    // Admission can take longer than the process's own execution budget.
    if (method === 'node.link.command')
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
    return handle(method, value);
  });
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const receipt = await invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'],
        cwd: root,
        timeoutMs: 100,
        maxOutputBytes: 1024,
      },
    },
    {
      commandId: 'process-deadline',
      target: { nodeId: machine, resourceId: 'process' },
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: principal,
        grantId: 'policy',
        approvalId: 'approval',
        approval: 'framework',
      },
      assertCurrent: () => undefined,
      // Keep admission separate from the 100 ms process timeout above.
      timeoutMs: 5000,
    },
  );
  assert.equal(receipt.closeoutConfirmed, true);
  assert.equal(receipt.error, undefined);
  assert(receipt.result && typeof receipt.result === 'object' && 'exitCode' in receipt.result);
  assert.equal(receipt.result.exitCode, 124);
});

test('historical completed task can stage artifacts after an explicit destination claim', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-historical-bind-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-historical-bind';
  await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createRun, updateRun } = await import('../runs/store.js');
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { copyTaskThroughNodeLink } = await import('./node-link-task-copy.js');
  const task = path.join(root, 'source');
  const destination = path.join(root, 'destination');
  await mkdir(path.join(task, 'artifacts'), { recursive: true });
  await mkdir(destination);
  await writeFile(path.join(task, 'TASK.md'), 'Historical task');
  await writeFile(path.join(task, 'artifacts/report.md'), 'Retained proof');
  const run = createRun(
    {
      project: 'fixture',
      flowType: 'dev',
      ticketOrPr: 'Historical bind',
      slotId: 'original-slot',
      taskFile: path.join(task, 'TASK.md'),
      runner: 'codex',
      completionPolicy: 'artifact-only',
      pipelineReview: 'none',
    },
    { deferBackgroundPersist: true },
  );
  updateRun(run.id, { status: 'done' });
  const vars = makeVars({
    slotId: 'destination-slot',
    machine,
    host: 'remote.invalid',
    repo: destination,
    remoteRepo: destination,
  });
  await writeFile(
    path.join(suiteRoot, 'status.json'),
    JSON.stringify({ slots: [{ slot: vars.slotId, slot_epoch: 1, current_run_id: run.id }] }),
  );
  await copyTaskThroughNodeLink(run, vars, task, path.join(destination, 'tasks/task'), true);
  assert.equal(
    await readFile(path.join(destination, 'tasks/task/artifacts/report.md'), 'utf8'),
    'Retained proof',
  );
  await assert.rejects(readFile(path.join(destination, 'tasks/task/TASK.md')), { code: 'ENOENT' });
  await writeFile(
    path.join(suiteRoot, 'status.json'),
    JSON.stringify({
      slots: [{ slot: vars.slotId, slot_epoch: 1, current_run_id: 'another-run' }],
    }),
  );
  await assert.rejects(
    copyTaskThroughNodeLink(run, vars, task, path.join(destination, 'tasks/task'), true),
    { code: 'STALE_AUTHORITY' },
  );
});

test('artifactsOnly copy skips already-present remote files with zero redundant uploads', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-skip-existing-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-skip-existing';
  const { calls } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createRun } = await import('../runs/store.js');
  const { makeVars } = await import('../runners/test-fixtures.js');
  const { copyTaskThroughNodeLink } = await import('./node-link-task-copy.js');
  const task = path.join(root, 'source');
  const destination = path.join(root, 'destination');
  const workerTask = path.join(destination, 'tasks/task');
  await mkdir(path.join(task, 'artifacts/nested'), { recursive: true });
  await mkdir(path.join(workerTask, 'artifacts/nested'), { recursive: true });
  await writeFile(path.join(task, 'TASK.md'), '# Task');
  await writeFile(path.join(task, 'artifacts/report.md'), 'gateway-copy');
  await writeFile(path.join(task, 'artifacts/nested/large.bin'), Buffer.alloc(70_000, 0x61));
  await writeFile(path.join(workerTask, 'artifacts/report.md'), 'slot-owned');
  await writeFile(path.join(workerTask, 'artifacts/nested/large.bin'), Buffer.alloc(70_000, 0x62));
  const run = createRun(
    {
      project: 'fixture',
      flowType: 'dev',
      ticketOrPr: 'Skip existing artifacts',
      slotId: 'skip-slot',
      taskFile: path.join(task, 'TASK.md'),
      runner: 'codex',
      completionPolicy: 'artifact-only',
      pipelineReview: 'none',
    },
    { deferBackgroundPersist: true },
  );
  const vars = makeVars({
    slotId: 'skip-slot',
    machine,
    host: 'remote.invalid',
    repo: destination,
    remoteRepo: destination,
  });
  await writeFile(
    path.join(suiteRoot, 'status.json'),
    JSON.stringify({ slots: [{ slot: vars.slotId, slot_epoch: 1, current_run_id: run.id }] }),
  );
  const writeOps = (since: number) =>
    calls.slice(since).flatMap((call) => {
      const value = call.params;
      if (
        call.method !== 'node.link.command' ||
        !value ||
        typeof value !== 'object' ||
        !('command' in value)
      )
        return [];
      const { operation } = value.command as NodeLinkCommand;
      return ['file.mkdir', 'file.write-files', 'file.write-range', 'file.commit'].includes(
        operation,
      )
        ? [operation]
        : [];
    });

  const beforeFirst = calls.length;
  await copyTaskThroughNodeLink(run, vars, task, workerTask, true);
  assert.deepEqual(writeOps(beforeFirst), []);
  assert.equal(await readFile(path.join(workerTask, 'artifacts/report.md'), 'utf8'), 'slot-owned');

  // Adding one missing artifact uploads only that missing file and skips the rest.
  await writeFile(path.join(task, 'artifacts/missing.md'), 'restored-only');
  const beforeSecond = calls.length;
  await copyTaskThroughNodeLink(run, vars, task, workerTask, true);
  assert.deepEqual(writeOps(beforeSecond), ['file.mkdir', 'file.write-files']);
  assert.equal(
    await readFile(path.join(workerTask, 'artifacts/missing.md'), 'utf8'),
    'restored-only',
  );
  assert.equal(await readFile(path.join(workerTask, 'artifacts/report.md'), 'utf8'), 'slot-owned');

  // A dangling symlink on the remote destination is never treated as an existing regular file
  // (it must not bypass node checkPath by skipping the upload).
  await writeFile(path.join(task, 'artifacts/dangling.md'), 'real-content');
  await symlink(
    path.join(root, 'nonexistent-target'),
    path.join(workerTask, 'artifacts/dangling.md'),
  );
  await assert.rejects(
    copyTaskThroughNodeLink(run, vars, task, workerTask, true),
    (err: unknown) => err instanceof Error,
  );
});

test(
  'authored process cancellation retains its thirty-second cleanup budget',
  { timeout: 15_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-long-closeout-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-long-closeout';
    const cleanup = path.join(root, 'cleanup-complete');
    const terminated = path.join(root, 'sigterm-received');
    const release = path.join(root, 'cleanup-release');
    // After hooks run in registration order, so this one runs before linkedNode's retire, which
    // waits for the child. Restoring real timers and releasing the child lets teardown finish
    // when the test fails before it writes the release itself.
    t.after(async () => {
      t.mock.timers.reset();
      await writeFile(release, '');
    });
    const { principal, cancelAcknowledged } = await linkedNode(t, root, machine);
    const controller = new AbortController();
    t.after(() => controller.abort());
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    // The child's cleanup outlives the 5 s default closeout: it starts on SIGTERM and only ends when
    // the test releases it, after the gateway clock has moved 6 s past the SIGTERM. Its own real
    // 20 s ceiling ends it if nothing releases it.
    // Polls on a real interval and clock (neither is mocked) rather than a native fs watch.
    const sigterm = new Promise<void>((resolve, reject) => {
      const deadline = performance.now() + 10_000;
      const poll = setInterval(() => {
        if (existsSync(terminated)) {
          clearInterval(poll);
          resolve();
        } else if (performance.now() > deadline) {
          clearInterval(poll);
          reject(new Error('the child never received SIGTERM'));
        }
      }, 10);
      t.after(() => clearInterval(poll));
    });
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const pending = invokeNodeLink(
      {
        operation: 'process.run',
        input: {
          argv: [
            process.execPath,
            '-e',
            'const fs=require("node:fs");const [cleanup,terminated,release]=process.argv.slice(1);process.on("SIGTERM",()=>{fs.writeFileSync(terminated,"term");setTimeout(()=>process.exit(1),20000);setInterval(()=>{if(!fs.existsSync(release)&&fs.existsSync(terminated))return;fs.writeFileSync(cleanup,"closed");process.exit(0)},10)});process.stdout.write("READY");setInterval(()=>{},1000)',
            cleanup,
            terminated,
            release,
          ],
          cwd: root,
          timeoutMs: 10000,
          closeoutTimeoutMs: 30_000,
          maxOutputBytes: 1024,
        },
      },
      {
        commandId: 'long-closeout',
        target: { nodeId: machine, resourceId: 'recipe' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'policy',
          approvalId: 'approval',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
        timeoutMs: 10000,
        signal: controller.signal,
        onOutput: () => controller.abort(),
      },
    );
    const [receipt] = await Promise.all([
      pending,
      (async () => {
        await sigterm;
        // The child signal does not prove the cancel ACK cleared its 5 s transport timer.
        await cancelAcknowledged;
        t.mock.timers.tick(6000);
        await writeFile(release, '');
      })(),
    ]);
    assert.equal(receipt.state, 'cancelled');
    assert.equal(receipt.closeoutConfirmed, true);
    assert.equal(await readFile(cleanup, 'utf8'), 'closed');
  },
);

test(
  'a late original response resolves the unconfirmed closeout on the same socket',
  { timeout: 5000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-late-closeout-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-late-closeout';
    const { principal, delayedReplyReady } = await linkedNode(
      t,
      root,
      machine,
      false,
      undefined,
      6500,
    );
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const { NodeExecUnconfirmedError } = await import('./node-rpc.js');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const failure = invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'once', content: 'written', expectedHash: null },
      },
      {
        commandId: 'late-closeout',
        target: { nodeId: machine, resourceId: 'workspace' },
        root,
        timeoutMs: 1000,
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'policy',
          approvalId: 'approval',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    ).then(
      () => assert.fail('Expected the deliberately delayed exchange to time out'),
      (error: unknown) => {
        assert(error instanceof NodeExecUnconfirmedError);
        return error;
      },
    );
    // Complete admission and execution before advancing the transport clock.
    await delayedReplyReady;
    t.mock.timers.tick(6000);
    const unconfirmed = await failure;
    t.mock.timers.tick(500);
    await unconfirmed.closeout;
    assert.equal(await readFile(path.join(root, 'once'), 'utf8'), 'written');
  },
);

test('pruned gateway intents cannot renew an expired command key and repeat its effect', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-expired-key-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-expired-key';
  const { principal } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const { createHash } = await import('node:crypto');
  const commandId = createNodeLinkCommandId(1000);
  const request = {
    operation: 'file.write' as const,
    input: { root, relPath: 'once', content: 'first', expectedHash: null },
  };
  const invocation = {
    commandId,
    target: { nodeId: machine, resourceId: 'workspace' },
    root,
    authority: {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: 'once',
      approvalId: 'once',
      approval: 'framework' as const,
    },
    assertCurrent: () => undefined,
  };
  await invokeNodeLink(request, invocation);
  t.mock.timers.tick(10 * 60_000);
  // Admitting another durable command prunes expired intents.
  await invokeNodeLink(
    { ...request, input: { ...request.input, relPath: 'other' } },
    { ...invocation, commandId: createNodeLinkCommandId(1000) },
  );
  const intent = path.join(
    root,
    'node-link-intents',
    machine,
    createHash('sha256').update(commandId).digest('hex') + '.json',
  );
  await assert.rejects(readFile(intent), { code: 'ENOENT' });
  await assert.rejects(invokeNodeLink(request, invocation), { code: 'COMMAND_EXPIRED' });
  assert.equal(await readFile(path.join(root, 'once'), 'utf8'), 'first');
});

test(
  'expired definitely-unsent intents reclaim capacity even after thousands of refusals',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-refused-intents-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-refused-intents';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const { createHash } = await import('node:crypto');
    const { createNodeLinkCommandId } = await import('./node-link.js');
    const directory = path.join(root, 'node-link-intents', machine);
    await mkdir(directory, { recursive: true });
    const expiresAt = Date.now() - 10 * 60_000;
    const authority = {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: 'expired-refusal',
      approvalId: 'expired-refusal',
      approval: 'framework' as const,
    };
    const target = { nodeId: machine, resourceId: 'workspace' };
    for (let start = 0; start < 4096; start += 32) {
      await Promise.all(
        Array.from({ length: 32 }, (_, offset) => {
          const commandId = `nl1:${expiresAt}:refused-${start + offset}`;
          return writeFile(
            path.join(directory, createHash('sha256').update(commandId).digest('hex') + '.json'),
            JSON.stringify({
              command: {
                commandId,
                operation: 'file.write',
                input: { root, relPath: 'never-admitted', content: 'no' },
                target,
                authority,
                expiresAt,
              },
              grant: { target, authority, expiresAt, operations: ['file.write'], root },
              sent: false,
            }),
          );
        }),
      );
    }
    const receipt = await invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'after-refusals', content: 'ok', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target,
        authority,
        root,
        assertCurrent: () => undefined,
      },
    );
    assert.equal(receipt.state, 'completed');
    assert.equal(await readFile(path.join(root, 'after-refusals'), 'utf8'), 'ok');
    await assert.rejects(readFile(path.join(root, 'never-admitted')), { code: 'ENOENT' });
  },
);

test('a corrupt intent mid-prune fails admission after its batch settles and stops later batches', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-corrupt-prune-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-corrupt-prune';
  const { principal } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createHash } = await import('node:crypto');
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const directory = path.join(root, 'node-link-intents', machine);
  await mkdir(directory, { recursive: true });
  const expiresAt = Date.now() - 10 * 60_000;
  const authority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: principal,
    grantId: 'corrupt-prune',
    approvalId: 'corrupt-prune',
    approval: 'framework' as const,
  };
  const target = { nodeId: machine, resourceId: 'workspace' };
  // Three prune batches of 32 settled (expired, never sent) intents.
  await Promise.all(
    Array.from({ length: 96 }, (_, index) => {
      const commandId = `nl1:${expiresAt}:settled-${index}`;
      return writeFile(
        path.join(directory, createHash('sha256').update(commandId).digest('hex') + '.json'),
        JSON.stringify({
          command: {
            commandId,
            operation: 'file.write',
            input: { root, relPath: 'never-admitted', content: 'no' },
            target,
            authority,
            expiresAt,
          },
          grant: { target, authority, expiresAt, operations: ['file.write'], root },
          sent: false,
        }),
      );
    }),
  );
  // The prune walks the directory in this order; corrupt the ninth entry of the second batch.
  const order = await readdir(directory);
  assert.equal(order.length, 96);
  // Padding makes the corrupt intent's read finish after the later malformed entry's, so its
  // failure is first in file order but not in completion order.
  await writeFile(
    path.join(directory, order[40]!),
    JSON.stringify({ not: 'an intent', padding: 'x'.repeat(4 * 1024 * 1024) }),
  );
  await writeFile(path.join(directory, order[50]!), '{ not json');
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'after-corrupt', content: 'no', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target,
        authority,
        root,
        assertCurrent: () => undefined,
      },
    ),
    { code: 'INTENT_CORRUPT', message: 'Cannot prune an invalid intent.' },
  );
  const remaining = new Set(await readdir(directory));
  assert.deepEqual(
    order.slice(0, 32).filter((entry) => remaining.has(entry)),
    [],
    'settled intents in the batch before the corrupt one are pruned',
  );
  assert.ok(remaining.has(order[40]!), 'the corrupt intent is retained for reconciliation');
  assert.ok(remaining.has(order[50]!), 'the malformed intent is retained for reconciliation');
  assert.deepEqual(
    order
      .slice(41, 64)
      .filter((entry) => entry !== order[50])
      .filter((entry) => remaining.has(entry)),
    [],
    'settled intents after the corrupt one in its batch are pruned before the rejection',
  );
  assert.deepEqual(
    order.slice(64).filter((entry) => !remaining.has(entry)),
    [],
    'no batch starts after the corrupt one',
  );
  await assert.rejects(readFile(path.join(root, 'after-corrupt')), { code: 'ENOENT' });
});

test('burst of 40 concurrent invokeNodeLink calls queues cleanly below node grant capacity', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-burst-queue-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-burst-queue';
  const { principal, agent } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  let inFlight = 0;
  let peakInFlight = 0;
  const origHandle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    if (method === 'node.link.command') {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return await origHandle(method, value);
      } finally {
        inFlight -= 1;
      }
    }
    return origHandle(method, value);
  });
  const { createNodeLinkCommandId, NODE_LINK_GATEWAY_CONCURRENCY } = await import('./node-link.js');
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: `burst-${i}.txt`, content: `v-${i}`, expectedHash: null },
        },
        {
          commandId: createNodeLinkCommandId(),
          target: { nodeId: machine, resourceId: `slot-${i}` },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: `grant-${i}`,
            approvalId: `approval-${i}`,
            approval: 'framework',
          },
          root,
          assertCurrent: () => undefined,
        },
      ),
    ),
  );
  assert.equal(results.length, 40);
  for (const r of results) {
    assert.equal(r.state, 'completed');
    assert.equal(r.closeoutConfirmed, true);
  }
  assert.ok(
    peakInFlight <= NODE_LINK_GATEWAY_CONCURRENCY,
    `peak concurrent node commands (${peakInFlight}) must stay <= NODE_LINK_GATEWAY_CONCURRENCY (${NODE_LINK_GATEWAY_CONCURRENCY})`,
  );
  assert.equal(await readFile(path.join(root, 'burst-39.txt'), 'utf8'), 'v-39');
});

test('cleanup control lane bypasses saturated normal permits and expired waiters reject cleanly', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-control-lane-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-control-lane';
  const { principal } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createNodeLinkCommandId, NODE_LINK_GATEWAY_CONCURRENCY } = await import('./node-link.js');
  const { withCleanupSignal } = await import('../core/cleanup-scope.js');
  let releaseHolders!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHolders = resolve;
  });
  t.after(() => releaseHolders());
  let heldCount = 0;
  let allHeld!: () => void;
  const allHeldPromise = new Promise<void>((resolve) => {
    allHeld = resolve;
  });
  // Pause inside the real NodeLinkCommands executor (after NodeLinkQueue admission) so the
  // node's bulk lane is genuinely saturated at 24 active writes while cleanup runs.
  const origExecute = NodeLinkCommands.prototype.execute;
  t.mock.method(
    NodeLinkCommands.prototype,
    'execute',
    async function (this: NodeLinkCommands, command: NodeLinkCommand) {
      const relPath =
        command.input && typeof command.input === 'object' && 'relPath' in command.input
          ? (command.input as { relPath?: unknown }).relPath
          : undefined;
      if (typeof relPath === 'string' && relPath.startsWith('hold-')) {
        heldCount += 1;
        if (heldCount === NODE_LINK_GATEWAY_CONCURRENCY) allHeld();
        await holdPromise;
      }
      return origExecute.call(this, command);
    },
  );

  // Saturate all 24 normal (and node bulk) permits.
  const holders = Array.from({ length: NODE_LINK_GATEWAY_CONCURRENCY }, (_, i) =>
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: `hold-${i}.txt`, content: 'h', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(10_000),
        target: { nodeId: machine, resourceId: `slot-${i}` },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: `hold-grant-${i}`,
          approvalId: `hold-approval-${i}`,
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
  );
  await allHeldPromise;

  // 1. Cleanup control command must succeed immediately using reservedControl headroom.
  const cleanupController = new AbortController();
  const cleanupReceipt = await withCleanupSignal(cleanupController.signal, () =>
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'cleanup.txt', content: 'cleaned', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(5_000),
        target: { nodeId: machine, resourceId: 'cleanup-slot' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'cleanup-grant',
          approvalId: 'cleanup-approval',
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
  );
  assert.equal(cleanupReceipt.state, 'completed');
  assert.equal(await readFile(path.join(root, 'cleanup.txt'), 'utf8'), 'cleaned');

  // 2. A fresh normal invocation whose deadline expires while queued rejects with COMMAND_EXPIRED.
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'expired-waiter.txt', content: 'never', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(40),
        target: { nodeId: machine, resourceId: 'late-slot' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'late-grant',
          approvalId: 'late-approval',
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
    { code: 'COMMAND_EXPIRED' },
  );

  // 3. Duplicate concurrent invocations coalesce while queued (and reject conflicts immediately).
  const dupId = createNodeLinkCommandId(10_000);
  const dupReq = {
    operation: 'file.write' as const,
    input: { root, relPath: 'dup-queued.txt', content: 'once', expectedHash: null },
  };
  const dupInv = {
    commandId: dupId,
    target: { nodeId: machine, resourceId: 'dup-slot' },
    authority: {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: 'dup-grant',
      approvalId: 'dup-approval',
      approval: 'framework' as const,
    },
    root,
    assertCurrent: () => undefined,
  };
  const dupA = invokeNodeLink(dupReq, dupInv);
  const dupB = invokeNodeLink(dupReq, dupInv);
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'dup-queued.txt', content: 'conflict', expectedHash: null },
      },
      dupInv,
    ),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  // 4. Terminal attachment uses the control lane and completes even while normal permits are full.
  const termReceipt = await invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv: [process.execPath, '-e', 'process.stdout.write("term-ok")'],
        cwd: root,
        timeoutMs: 5000,
        maxOutputBytes: 1024,
        terminal: { cols: 80, rows: 24 },
      },
    },
    {
      commandId: createNodeLinkCommandId(5_000),
      target: { nodeId: machine, resourceId: 'term-slot' },
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: principal,
        grantId: 'term-grant',
        approvalId: 'term-approval',
        approval: 'framework',
      },
      assertCurrent: () => undefined,
    },
  );
  assert.equal(termReceipt.state, 'completed');

  releaseHolders();
  const [rA, rB] = await Promise.all([dupA, dupB]);
  assert.equal(rA.state, 'completed');
  assert.equal(rB.state, 'completed');
  assert.equal(await readFile(path.join(root, 'dup-queued.txt'), 'utf8'), 'once');
  await Promise.all(holders);
});

test('normal queue byte saturation preserves reserved queue bytes for control operations', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-queue-bytes-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-queue-bytes';
  const { principal, agent } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createNodeLinkCommandId, NODE_LINK_GATEWAY_CONCURRENCY, NODE_LINK_NORMAL_QUEUED_BYTES } =
    await import('./node-link.js');
  const { withCleanupSignal } = await import('../core/cleanup-scope.js');
  let releaseHolders!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHolders = resolve;
  });
  let heldCount = 0;
  let allHeld!: () => void;
  const allHeldPromise = new Promise<void>((resolve) => {
    allHeld = resolve;
  });
  const origHandle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    const cmd =
      value && typeof value === 'object' && 'command' in value
        ? (value as { command: unknown }).command
        : value;
    if (
      method === 'node.link.command' &&
      cmd &&
      typeof cmd === 'object' &&
      'input' in cmd &&
      typeof (cmd.input as { relPath?: unknown })?.relPath === 'string' &&
      (cmd.input as { relPath: string }).relPath.startsWith('hold-')
    ) {
      heldCount += 1;
      if (heldCount === NODE_LINK_GATEWAY_CONCURRENCY + 8) allHeld();
      await holdPromise;
    }
    return origHandle(method, value);
  });

  // Saturate all 32 permits (24 normal + 8 control) so both normal and control callers must queue.
  const queueController = new AbortController();
  t.after(() => {
    queueController.abort();
    releaseHolders();
  });
  const holders = [
    ...Array.from({ length: NODE_LINK_GATEWAY_CONCURRENCY }, (_, i) =>
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: `hold-${i}.txt`, content: 'h', expectedHash: null },
        },
        {
          commandId: createNodeLinkCommandId(10_000),
          target: { nodeId: machine, resourceId: `slot-${i}` },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: `hold-grant-${i}`,
            approvalId: `hold-approval-${i}`,
            approval: 'framework',
          },
          root,
          assertCurrent: () => undefined,
        },
      ),
    ),
    ...Array.from({ length: 8 }, (_, i) =>
      withCleanupSignal(new AbortController().signal, () =>
        invokeNodeLink(
          {
            operation: 'file.write',
            input: { root, relPath: `hold-ctrl-${i}.txt`, content: 'h', expectedHash: null },
          },
          {
            commandId: createNodeLinkCommandId(10_000),
            target: { nodeId: machine, resourceId: `ctrl-slot-${i}` },
            authority: {
              requester: { principalId: 'operator', generation: 1 },
              executor: principal,
              grantId: `hold-ctrl-grant-${i}`,
              approvalId: `hold-ctrl-approval-${i}`,
              approval: 'framework',
            },
            root,
            assertCurrent: () => undefined,
          },
        ),
      ),
    ),
  ];
  await allHeldPromise;

  // Fill normal queue bytes to NODE_LINK_NORMAL_QUEUED_BYTES with valid 60 KiB file.write requests.
  const chunk = 'a'.repeat(60 * 1024);
  const sampleBytes = Buffer.byteLength(
    JSON.stringify({
      operation: 'file.write',
      input: { root, relPath: 'q-999.txt', content: chunk, expectedHash: null },
    }),
  );
  const fillCount = Math.floor(NODE_LINK_NORMAL_QUEUED_BYTES / sampleBytes);
  const queuedNormal: Array<Promise<unknown>> = [];
  for (let i = 0; i < fillCount; i++) {
    queuedNormal.push(
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: `q-${i}.txt`, content: chunk, expectedHash: null },
        },
        {
          commandId: createNodeLinkCommandId(10_000),
          target: { nodeId: machine, resourceId: `q-${i}` },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: `q-grant-${i}`,
            approvalId: `q-approval-${i}`,
            approval: 'framework',
          },
          root,
          signal: queueController.signal,
          assertCurrent: () => undefined,
        },
      ),
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 20));

  // One more normal write must reject with CAPACITY before consuming reserved control queue bytes.
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'q-overflow.txt', content: chunk, expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(10_000),
        target: { nodeId: machine, resourceId: 'q-overflow' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'q-overflow-grant',
          approvalId: 'q-overflow-approval',
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
    { code: 'CAPACITY' },
  );

  // A queued cleanup control write still fits in the reserved control queue bytes and completes once released.
  const cleanupPromise = withCleanupSignal(new AbortController().signal, () =>
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'cleanup-queued.txt', content: chunk, expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(10_000),
        target: { nodeId: machine, resourceId: 'cleanup-queued' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'cleanup-queued-grant',
          approvalId: 'cleanup-queued-approval',
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  queueController.abort();
  await Promise.allSettled(queuedNormal);
  releaseHolders();
  const cleanupReceipt = await cleanupPromise;
  assert.equal(cleanupReceipt.state, 'completed');
  await Promise.all(holders);
});

test('reconcileNodeLinkIntent preserves OUTCOME_UNKNOWN and retries pending release on next call', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-reconcile-unknown-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-reconcile-unknown';
  const { principal, agent } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createHash } = await import('node:crypto');
  const { createNodeLinkCommandId, reconcileNodeLinkIntent } = await import('./node-link.js');
  const commandId = createNodeLinkCommandId(10_000);
  const expiresAt = nodeLinkCommandDeadline(commandId)!;
  const authority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: principal,
    grantId: 'reconcile-grant',
    approvalId: 'reconcile-approval',
    approval: 'framework' as const,
  };
  const target = { nodeId: machine, resourceId: 'reconcile-slot' };
  const command = {
    commandId,
    operation: 'file.write' as const,
    input: { root, relPath: 'unknown.txt', content: 'x', expectedHash: null },
    target,
    authority,
    expiresAt,
  };
  const intentDir = path.join(root, 'node-link-intents', encodeURIComponent(machine));
  await mkdir(intentDir, { recursive: true });
  const intentPath = path.join(
    intentDir,
    `${createHash('sha256').update(commandId).digest('hex')}.json`,
  );
  await writeFile(
    intentPath,
    JSON.stringify({
      command,
      grant: { target, authority, expiresAt: command.expiresAt, operations: ['file.write'], root },
      sent: true,
    }),
  );

  let releaseCalls = 0;
  const origHandle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    if (method === 'node.link.receipt') {
      return {
        commandId,
        digest: 'a'.repeat(64),
        operation: 'file.write',
        target,
        authority,
        expiresAt: command.expiresAt,
        admittedAt: Date.now(),
        state: 'failed',
        closeoutConfirmed: false,
        error: { code: 'OUTCOME_UNKNOWN', message: 'Interrupted before receipt confirmation.' },
      };
    }
    if (method === 'node.link.release') {
      releaseCalls += 1;
      if (releaseCalls === 1) {
        throw new NodeLinkFailure('STALE_AUTHORITY', 'Authority rotated during release');
      }
      return { released: true };
    }
    return origHandle(method, value);
  });

  // First reconcile must still report OUTCOME_UNKNOWN (not STALE_AUTHORITY) and mark release pending.
  await assert.rejects(reconcileNodeLinkIntent(machine, commandId), { code: 'OUTCOME_UNKNOWN' });
  const persistedAfterFirst = JSON.parse(await readFile(intentPath, 'utf8')) as {
    observationReleasePending?: boolean;
  };
  assert.equal(persistedAfterFirst.observationReleasePending, true);
  assert.equal(releaseCalls, 1);

  // Second reconcile retries the pending release, clears the flag, and still throws OUTCOME_UNKNOWN.
  await assert.rejects(reconcileNodeLinkIntent(machine, commandId), { code: 'OUTCOME_UNKNOWN' });
  const persistedAfterSecond = JSON.parse(await readFile(intentPath, 'utf8')) as {
    observationReleasePending?: boolean;
  };
  assert.equal(persistedAfterSecond.observationReleasePending, false);
  assert.equal(releaseCalls, 2);
});

test('active control permits do not starve normal invocations while total node grants remain below inFlight', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-control-separate-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-control-separate';
  const { principal } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createNodeLinkCommandId, NODE_LINK_GATEWAY_CONCURRENCY } = await import('./node-link.js');
  const { withCleanupSignal } = await import('../core/cleanup-scope.js');
  let releaseHolders!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHolders = resolve;
  });
  t.after(() => releaseHolders());
  let heldCount = 0;
  let allHeld!: () => void;
  const allHeldPromise = new Promise<void>((resolve) => {
    allHeld = resolve;
  });
  const origExecute = NodeLinkCommands.prototype.execute;
  t.mock.method(
    NodeLinkCommands.prototype,
    'execute',
    async function (this: NodeLinkCommands, command: NodeLinkCommand) {
      const relPath =
        command.input && typeof command.input === 'object' && 'relPath' in command.input
          ? (command.input as { relPath?: unknown }).relPath
          : undefined;
      if (typeof relPath === 'string' && relPath.startsWith('ctrl-hold-')) {
        heldCount += 1;
        if (heldCount === NODE_LINK_GATEWAY_CONCURRENCY) allHeld();
        await holdPromise;
      }
      return origExecute.call(this, command);
    },
  );

  // Occupy 24 control-lane permits (simulating 24 long-lived terminal attachments).
  const controlHolders = Array.from({ length: NODE_LINK_GATEWAY_CONCURRENCY }, (_, i) =>
    withCleanupSignal(new AbortController().signal, () =>
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: `ctrl-hold-${i}.txt`, content: 'c', expectedHash: null },
        },
        {
          commandId: createNodeLinkCommandId(10_000),
          target: { nodeId: machine, resourceId: `ctrl-slot-${i}` },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: `ctrl-grant-${i}`,
            approvalId: `ctrl-approval-${i}`,
            approval: 'framework',
          },
          root,
          assertCurrent: () => undefined,
        },
      ),
    ),
  );
  await allHeldPromise;

  // Normal work must still execute immediately in the remaining 8 grants.
  const normalReceipt = await invokeNodeLink(
    {
      operation: 'file.write',
      input: { root, relPath: 'normal-alongside-control.txt', content: 'ok', expectedHash: null },
    },
    {
      commandId: createNodeLinkCommandId(5_000),
      target: { nodeId: machine, resourceId: 'normal-slot' },
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: principal,
        grantId: 'normal-grant',
        approvalId: 'normal-approval',
        approval: 'framework',
      },
      root,
      assertCurrent: () => undefined,
    },
  );
  assert.equal(normalReceipt.state, 'completed');
  assert.equal(await readFile(path.join(root, 'normal-alongside-control.txt'), 'utf8'), 'ok');

  releaseHolders();
  await Promise.all(controlHolders);
});

test('receipt lookup for an already-sent normal command bypasses a saturated admission queue without re-authorizing', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-receipt-bypass-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-receipt-bypass';
  const { principal, agent } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createNodeLinkCommandId, NODE_LINK_GATEWAY_CONCURRENCY } = await import('./node-link.js');
  const priorId = createNodeLinkCommandId(10_000);
  const priorReq = {
    operation: 'file.write' as const,
    input: { root, relPath: 'prior-settled.txt', content: 'settled', expectedHash: null },
  };
  const priorInv = {
    commandId: priorId,
    target: { nodeId: machine, resourceId: 'prior-slot' },
    authority: {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: 'prior-grant',
      approvalId: 'prior-approval',
      approval: 'framework' as const,
    },
    root,
    assertCurrent: () => undefined,
  };
  // First execution settles the command on node and persists its intent on disk.
  const first = await invokeNodeLink(priorReq, priorInv);
  assert.equal(first.state, 'completed');

  // Remove the local receipt field while keeping sent=true to simulate a lost-reply retry
  // that must query node.link.receipt on the node.
  const { createHash } = await import('node:crypto');
  const intentPath = path.join(
    root,
    'node-link-intents',
    encodeURIComponent(machine),
    `${createHash('sha256').update(priorId).digest('hex')}.json`,
  );
  const storedIntent = JSON.parse(await readFile(intentPath, 'utf8')) as Record<string, unknown>;
  delete storedIntent.receipt;
  await writeFile(intentPath, JSON.stringify(storedIntent));

  let releaseHolders!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHolders = resolve;
  });
  t.after(() => releaseHolders());
  let heldCount = 0;
  let allHeld!: () => void;
  const allHeldPromise = new Promise<void>((resolve) => {
    allHeld = resolve;
  });
  const origExecute = NodeLinkCommands.prototype.execute;
  t.mock.method(
    NodeLinkCommands.prototype,
    'execute',
    async function (this: NodeLinkCommands, command: NodeLinkCommand) {
      const relPath =
        command.input && typeof command.input === 'object' && 'relPath' in command.input
          ? (command.input as { relPath?: unknown }).relPath
          : undefined;
      if (typeof relPath === 'string' && relPath.startsWith('sat-')) {
        heldCount += 1;
        if (heldCount === NODE_LINK_GATEWAY_CONCURRENCY) allHeld();
        await holdPromise;
      }
      return origExecute.call(this, command);
    },
  );

  // Saturate all 24 normal permits.
  const holders = Array.from({ length: NODE_LINK_GATEWAY_CONCURRENCY }, (_, i) =>
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: `sat-${i}.txt`, content: 's', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(10_000),
        target: { nodeId: machine, resourceId: `sat-slot-${i}` },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: `sat-grant-${i}`,
          approvalId: `sat-approval-${i}`,
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
  );
  await allHeldPromise;

  let retryAuthorizeCalls = 0;
  const origHandle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    if (
      method === 'node.link.authorize' &&
      value &&
      typeof value === 'object' &&
      'authority' in value &&
      (value.authority as { grantId?: string })?.grantId === 'prior-grant'
    ) {
      retryAuthorizeCalls += 1;
    }
    return origHandle(method, value);
  });

  // Retrying the already-sent command must complete immediately via node.link.receipt
  // without waiting for saturated normal permits or re-authorizing a grant.
  const retried = await invokeNodeLink(priorReq, priorInv);
  assert.equal(retried.state, 'completed');
  assert.equal(retried.closeoutConfirmed, true);
  assert.equal(retryAuthorizeCalls, 0);

  // An unsent retained intent must still enforce its stored expiresAt while queued.
  const unsentId = createNodeLinkCommandId(40);
  const unsentExpiresAt = nodeLinkCommandDeadline(unsentId)!;
  const unsentAuthority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: principal,
    grantId: 'unsent-grant',
    approvalId: 'unsent-approval',
    approval: 'framework' as const,
  };
  const unsentTarget = { nodeId: machine, resourceId: 'unsent-slot' };
  const unsentInput = { root, relPath: 'unsent-expired.txt', content: 'x', expectedHash: null };
  const unsentPath = path.join(
    root,
    'node-link-intents',
    encodeURIComponent(machine),
    `${createHash('sha256').update(unsentId).digest('hex')}.json`,
  );
  await writeFile(
    unsentPath,
    JSON.stringify({
      command: {
        commandId: unsentId,
        operation: 'file.write',
        input: unsentInput,
        target: unsentTarget,
        authority: unsentAuthority,
        expiresAt: unsentExpiresAt,
      },
      grant: {
        target: unsentTarget,
        authority: unsentAuthority,
        expiresAt: unsentExpiresAt,
        operations: ['file.write'],
        root,
      },
      sent: false,
    }),
  );
  await assert.rejects(
    invokeNodeLink(
      { operation: 'file.write', input: unsentInput },
      {
        commandId: unsentId,
        target: unsentTarget,
        authority: unsentAuthority,
        root,
        assertCurrent: () => undefined,
      },
    ),
    { code: 'COMMAND_EXPIRED' },
  );

  // Verify cleanup-scoped commands do not persist scheduling priority inside durable intent.command,
  // and that aborting an inherited cleanup scope cancels a queued waiter immediately.
  const { withCleanupSignal } = await import('../core/cleanup-scope.js');
  const cleanupCtrlId = createNodeLinkCommandId(5_000);
  const cleanupReceipt = await withCleanupSignal(new AbortController().signal, () =>
    invokeNodeLink(
      {
        operation: 'file.write',
        input: {
          root,
          relPath: 'cleanup-no-durable-priority.txt',
          content: 'ok',
          expectedHash: null,
        },
      },
      {
        commandId: cleanupCtrlId,
        target: { nodeId: machine, resourceId: 'cleanup-durable-slot' },
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'cleanup-durable-grant',
          approvalId: 'cleanup-durable-approval',
          approval: 'framework',
        },
        root,
        assertCurrent: () => undefined,
      },
    ),
  );
  assert.equal(cleanupReceipt.state, 'completed');
  const persistedCleanup = JSON.parse(
    await readFile(
      path.join(
        root,
        'node-link-intents',
        encodeURIComponent(machine),
        `${createHash('sha256').update(cleanupCtrlId).digest('hex')}.json`,
      ),
      'utf8',
    ),
  ) as { command: Record<string, unknown> };
  assert.equal('priority' in persistedCleanup.command, false);

  const abortedScope = new AbortController();
  abortedScope.abort(new Error('teardown aborted'));
  await assert.rejects(
    withCleanupSignal(abortedScope.signal, () =>
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: 'cleanup-aborted-scope.txt', content: 'no', expectedHash: null },
        },
        {
          commandId: createNodeLinkCommandId(5_000),
          target: { nodeId: machine, resourceId: 'cleanup-aborted-slot' },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: 'cleanup-aborted-grant',
            approvalId: 'cleanup-aborted-approval',
            approval: 'framework',
          },
          root,
          assertCurrent: () => undefined,
        },
      ),
    ),
    /teardown aborted/,
  );

  releaseHolders();
  await Promise.all(holders);
});

test('node-link RPC normalizes wire refusals into NodeLinkFailure and distinguishes offline nodes from unsupported operations', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-wire-refusal-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-wire-refusal';
  const { principal, agent } = await linkedNode(t, root, machine);
  dropInlineGrant(machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { NodeTransportUnavailableError } = await import('./node-rpc.js');
  const { isRecoverableReviewInfrastructureError } = await import('../review/terminal-result.js');
  const { isRetryableSnapshotExecError } = await import('../review/snapshots.js');
  const { createNodeLinkCommandId } = await import('./node-link.js');

  // 1. Remote node.link.authorize refusal with CAPACITY over the real RPC boundary
  // must arrive as NodeLinkFailure('CAPACITY') so retry/hold classifiers recognize it.
  const originalHandle = agent.handle.bind(agent);
  t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    if (method === 'node.link.authorize') {
      throw new NodeLinkFailure('CAPACITY', 'Node grant table is full.');
    }
    return originalHandle(method, value);
  });
  let wireCapacityError: unknown;
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'wire-capacity.txt', content: 'no', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target: { nodeId: machine, resourceId: 'workspace' },
        root,
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'wire-capacity',
          approvalId: 'wire-capacity',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    ),
    (err: unknown) => {
      wireCapacityError = err;
      return (
        err instanceof NodeLinkFailure && err.code === 'CAPACITY' && err.details?.admitted === false
      );
    },
  );
  assert.equal(isRetryableSnapshotExecError(wireCapacityError), true);
  assert.equal(isRecoverableReviewInfrastructureError(wireCapacityError), true);

  // 2. Offline pilot node throws NodeTransportUnavailableError (not UNSUPPORTED_OPERATION).
  const offlineMachine = 'node-link-offline-machine';
  await writeFile(
    path.join(suiteRoot, 'pool', `${offlineMachine}.json`),
    JSON.stringify({ machine: offlineMachine, env: { FARMSLOT_NODE_LINK_ENABLED: '1' } }),
  );
  let offlineError: unknown;
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'offline.txt', content: 'no', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target: { nodeId: offlineMachine, resourceId: 'workspace' },
        root,
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'offline-grant',
          approvalId: 'offline-approval',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    ),
    (err: unknown) => {
      offlineError = err;
      return (
        err instanceof NodeTransportUnavailableError &&
        err.reason === 'not-connected' &&
        err.admitted === false
      );
    },
  );
  assert.equal(isRecoverableReviewInfrastructureError(offlineError), true);

  // 3. execThroughNodeLink (used by execOnSlot) also reports an offline node as
  // NodeTransportUnavailableError before checking execution identity.
  const { execThroughNodeLink } = await import('./node-link-process.js');
  const { makeVars } = await import('../runners/test-fixtures.js');
  let processOfflineError: unknown;
  await assert.rejects(
    execThroughNodeLink(
      makeVars({ slotId: 'offline-slot', machine: offlineMachine, host: 'offline.invalid' }),
      ['git', 'rev-parse', 'HEAD'],
      { timeout: 5000 },
      'service',
    ),
    (err: unknown) => {
      processOfflineError = err;
      return (
        err instanceof NodeTransportUnavailableError &&
        err.reason === 'not-connected' &&
        err.admitted === false
      );
    },
  );
  assert.equal(isRecoverableReviewInfrastructureError(processOfflineError), true);

  // 4. Pre-dispatch node.link.status refusal stamps details.admitted = false when the
  // intent was never sent, whereas an already-sent intent polling status does not.
  // The answer is kept per connection, so this needs one that has not registered yet.
  const freshMachine = 'node-link-unregistered-machine';
  const freshRoot = path.join(root, 'fresh');
  await mkdir(freshRoot);
  const fresh = await linkedNode(t, freshRoot, freshMachine);
  const freshHandle = fresh.agent.handle.bind(fresh.agent);
  t.mock.method(fresh.agent, 'handle', async (method: string, value: unknown) => {
    if (method === 'node.link.status') {
      throw new NodeLinkFailure('CAPACITY', 'Node status overloaded.');
    }
    return freshHandle(method, value);
  });
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'status-refusal.txt', content: 'no', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target: { nodeId: freshMachine, resourceId: 'workspace' },
        root,
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: fresh.principal,
          grantId: 'status-refusal',
          approvalId: 'status-refusal',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    ),
    (err: unknown) =>
      err instanceof NodeLinkFailure && err.code === 'CAPACITY' && err.details?.admitted === false,
  );

  // An already-sent retained intent failing during node.link.status must NOT claim admitted: false.
  const { createHash } = await import('node:crypto');
  const sentExpiresAt = Date.now() + 60_000;
  const sentCommandId = `nl1:${sentExpiresAt}:already-sent`;
  const sentDir = path.join(root, 'node-link-intents', freshMachine);
  await mkdir(sentDir, { recursive: true });
  const sentAuthority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: fresh.principal,
    grantId: 'already-sent',
    approvalId: 'already-sent',
    approval: 'framework' as const,
  };
  const sentTarget = { nodeId: freshMachine, resourceId: 'workspace' };
  const sentInput = { root, relPath: 'already-sent.txt', content: 'yes', expectedHash: null };
  await writeFile(
    path.join(sentDir, `${createHash('sha256').update(sentCommandId).digest('hex')}.json`),
    JSON.stringify({
      command: {
        commandId: sentCommandId,
        operation: 'file.write',
        input: sentInput,
        target: sentTarget,
        authority: sentAuthority,
        expiresAt: sentExpiresAt,
      },
      grant: {
        target: sentTarget,
        authority: sentAuthority,
        expiresAt: sentExpiresAt,
        operations: ['file.write'],
        root,
      },
      sent: true,
    }),
  );
  await assert.rejects(
    invokeNodeLink(
      { operation: 'file.write', input: sentInput },
      {
        commandId: sentCommandId,
        target: sentTarget,
        root,
        authority: sentAuthority,
        assertCurrent: () => undefined,
      },
    ),
    (err: unknown) =>
      err instanceof NodeLinkFailure && err.code === 'CAPACITY' && err.details?.admitted !== false,
  );

  // 5. Gateway-side pre-dispatch expiration also marks admitted: false.
  const expiredCommandId = `nl1:${Date.now() - 10_000}:pre-expired`;
  await assert.rejects(
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'pre-expired.txt', content: 'no', expectedHash: null },
      },
      {
        commandId: expiredCommandId,
        target: { nodeId: machine, resourceId: 'workspace' },
        root,
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'pre-expired',
          approvalId: 'pre-expired',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    ),
    (err: unknown) =>
      err instanceof NodeLinkFailure &&
      err.code === 'COMMAND_EXPIRED' &&
      err.details?.admitted === false,
  );

  // 6. NODE_SHUTTING_DOWN on node.link.command (where handleNodeResponse sets admitted: false
  // directly on NodeRequestNotAcceptedError rather than details.admitted) must preserve
  // admitted: false and mark the intent unsent instead of turning into NodeExecUnconfirmedError.
  const shutdownCommandId = createNodeLinkCommandId();
  const shutdownMock = t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
    if (method === 'node.link.command') {
      const err = new Error('Node is shutting down') as NodeJS.ErrnoException;
      err.code = 'NODE_SHUTTING_DOWN';
      throw err;
    }
    return originalHandle(method, value);
  });
  try {
    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: 'shutdown-refusal.txt', content: 'no', expectedHash: null },
        },
        {
          commandId: shutdownCommandId,
          target: { nodeId: machine, resourceId: 'workspace' },
          root,
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: 'shutdown-refusal',
            approvalId: 'shutdown-refusal',
            approval: 'framework',
          },
          assertCurrent: () => undefined,
        },
      ),
      (err: unknown) =>
        err instanceof NodeTransportUnavailableError &&
        err.admitted === false &&
        err.name === 'NodeRequestNotAcceptedError',
    );
  } finally {
    shutdownMock.mock.restore();
  }
  const savedShutdownIntent = JSON.parse(
    await readFile(
      path.join(
        root,
        'node-link-intents',
        machine,
        `${createHash('sha256').update(shutdownCommandId).digest('hex')}.json`,
      ),
      'utf8',
    ),
  ) as { sent?: boolean };
  assert.equal(savedShutdownIntent.sent, false, 'NODE_SHUTTING_DOWN must reset intent.sent');

  // 7. NODE_SHUTTING_DOWN on status/receipt observation for an ALREADY-SENT intent must NOT
  // expose admitted: false; it must throw NodeExecUnconfirmedError preserving the commandId.
  const sentShutdownMachine = 'node-link-sent-shutdown';
  const sentShutdownNode = await linkedNode(t, root, sentShutdownMachine);
  const sentShutdownOrigin = sentShutdownNode.agent.handle.bind(sentShutdownNode.agent);
  const sentShutdownExpiresAt = Date.now() + 60_000;
  const sentShutdownId = `nl1:${sentShutdownExpiresAt}:already-sent-shutdown`;
  const sentShutdownDir = path.join(root, 'node-link-intents', sentShutdownMachine);
  await mkdir(sentShutdownDir, { recursive: true });
  const sentShutdownInput = {
    root,
    relPath: 'already-sent-shutdown.txt',
    content: 'yes',
    expectedHash: null,
  };
  const sentShutdownTarget = { nodeId: sentShutdownMachine, resourceId: 'workspace' };
  const sentShutdownAuthority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: sentShutdownNode.principal,
    grantId: 'already-sent-shutdown',
    approvalId: 'already-sent-shutdown',
    approval: 'framework' as const,
  };
  await writeFile(
    path.join(sentShutdownDir, `${createHash('sha256').update(sentShutdownId).digest('hex')}.json`),
    JSON.stringify({
      command: {
        commandId: sentShutdownId,
        operation: 'file.write',
        input: sentShutdownInput,
        target: sentShutdownTarget,
        authority: sentShutdownAuthority,
        expiresAt: sentShutdownExpiresAt,
      },
      grant: {
        target: sentShutdownTarget,
        authority: sentShutdownAuthority,
        expiresAt: sentShutdownExpiresAt,
        operations: ['file.write'],
        root,
      },
      sent: true,
    }),
  );
  const sentShutdownMock = t.mock.method(
    sentShutdownNode.agent,
    'handle',
    async (method: string, value: unknown) => {
      if (method === 'node.link.status' || method === 'node.link.receipt') {
        const err = new Error('Node is shutting down') as NodeJS.ErrnoException;
        err.code = 'NODE_SHUTTING_DOWN';
        throw err;
      }
      return sentShutdownOrigin(method, value);
    },
  );
  try {
    await assert.rejects(
      invokeNodeLink(
        { operation: 'file.write', input: sentShutdownInput },
        {
          commandId: sentShutdownId,
          target: sentShutdownTarget,
          root,
          authority: sentShutdownAuthority,
          assertCurrent: () => undefined,
        },
      ),
      (err: unknown) =>
        err instanceof NodeExecUnconfirmedError &&
        err.requestId === sentShutdownId &&
        err.admitted !== false,
    );
    const { reconcileNodeLinkIntent } = await import('./node-link.js');
    await assert.rejects(
      reconcileNodeLinkIntent(sentShutdownMachine, sentShutdownId),
      (err: unknown) =>
        err instanceof NodeExecUnconfirmedError &&
        err.requestId === sentShutdownId &&
        err.admitted !== false,
    );
  } finally {
    sentShutdownMock.mock.restore();
  }
});

test('stream node.link.ack NODE_SHUTTING_DOWN strips admitted: false from command delivery error', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-ack-shutdown-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const ackShutdownMachine = 'node-link-ack-shutdown';
  const ackShutdownNode = await linkedNode(t, root, ackShutdownMachine);
  const ackShutdownOrigin = ackShutdownNode.agent.handle.bind(ackShutdownNode.agent);
  const ackShutdownMock = t.mock.method(
    ackShutdownNode.agent,
    'handle',
    async (method: string, value: unknown) => {
      if (method === 'node.link.ack') {
        const err = new Error('Node is shutting down') as NodeJS.ErrnoException;
        err.code = 'NODE_SHUTTING_DOWN';
        throw err;
      }
      return ackShutdownOrigin(method, value);
    },
  );
  try {
    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'process.run',
          input: {
            argv: [process.execPath, '-e', 'process.stdout.write("admitted-output\\n")'],
            cwd: root,
            timeoutMs: 15_000,
            maxOutputBytes: 4096,
          },
        },
        {
          commandId: createNodeLinkCommandId(60_000),
          target: { nodeId: ackShutdownMachine, resourceId: 'workspace' },
          root,
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: ackShutdownNode.principal,
            grantId: 'ack-shutdown',
            approvalId: 'ack-shutdown',
            approval: 'framework',
          },
          assertCurrent: () => undefined,
        },
      ),
      (err: unknown) =>
        err instanceof NodeTransportUnavailableError &&
        err.admitted !== false &&
        err.name !== 'NodeRequestNotAcceptedError',
    );
    await ackShutdownNode.commandHandled;
  } finally {
    ackShutdownMock.mock.restore();
  }
});

test('pre-dispatch socket close after authorize preserves admitted: false and node-link snapshot write fence settles on receipt closeout', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-predispatch-fence-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createHash } = await import('node:crypto');
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const {
    recordSnapshotWriteFence,
    reconcileSlotSnapshotWriteFences,
    reconcileSnapshotWriteFence,
    snapshotWriteFenceKey,
  } = await import('../review/snapshot-write-fence.js');

  // 1. Socket closes right after node.link.authorize succeeds and BEFORE sendNodeRequest
  //    allocates a request ID (`!dispatched`). Intent must persist `sent: false` AND the
  //    rethrown transport error must preserve `admitted: false`.
  const preDispatchMachine = 'node-link-pre-dispatch-close';
  const preDispatchNode = await linkedNode(t, root, preDispatchMachine);
  dropInlineGrant(preDispatchMachine);
  const preDispatchOrigin = preDispatchNode.agent.handle.bind(preDispatchNode.agent);
  const preDispatchMock = t.mock.method(
    preDispatchNode.agent,
    'handle',
    async (method: string, value: unknown) => {
      const result = await preDispatchOrigin(method, value);
      if (method === 'node.link.authorize') {
        preDispatchNode.gatewaySocket.close();
      }
      return result;
    },
  );
  const preDispatchCmdId = createNodeLinkCommandId(60_000);
  try {
    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: 'never-sent.txt', content: Buffer.from('x').toString('base64') },
        },
        {
          commandId: preDispatchCmdId,
          target: { nodeId: preDispatchMachine, resourceId: 'workspace' },
          root,
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: preDispatchNode.principal,
            grantId: 'pre-dispatch-close',
            approvalId: 'pre-dispatch-close',
            approval: 'framework',
          },
          assertCurrent: () => undefined,
        },
      ),
      (err: unknown) =>
        err instanceof NodeTransportUnavailableError &&
        !(err instanceof NodeExecUnconfirmedError) &&
        err.admitted === false,
      'pre-dispatch close must preserve admitted: false once intent.sent = false is persisted',
    );
    const intentPath = path.join(
      root,
      'node-link-intents',
      encodeURIComponent(preDispatchMachine),
      `${createHash('sha256').update(preDispatchCmdId).digest('hex')}.json`,
    );
    const savedIntent = JSON.parse(await readFile(intentPath, 'utf8')) as { sent: boolean };
    assert.equal(savedIntent.sent, false);
  } finally {
    preDispatchMock.mock.restore();
  }

  // 2. Durable node-link snapshot write fence blocks artifact reuse & slot release while
  //    the write intent is unsettled, then clears automatically once receipt confirms closeout.
  const fenceMachine = 'node-link-snapshot-fence';
  const fenceNode = await linkedNode(t, root, fenceMachine);
  const fenceCmdId = createNodeLinkCommandId(60_000);
  const fenceExpiresAt = nodeLinkCommandDeadline(fenceCmdId);
  assert.ok(fenceExpiresAt);
  const fenceTarget = { nodeId: fenceMachine, resourceId: 'slot-fence' };
  const fenceAuthority = {
    requester: { principalId: 'operator', generation: 1 } as const,
    executor: fenceNode.principal,
    grantId: 'snapshot-fence-grant',
    approvalId: 'snapshot-fence-approval',
    approval: 'framework' as const,
  };
  const fenceInput = {
    argv: ['/bin/zsh', '-f', '-c', 'true'],
    cwd: root,
    timeoutMs: 15_000,
    maxOutputBytes: 4096,
    environment: 'login' as const,
  };
  const fenceIntentDir = path.join(root, 'node-link-intents', encodeURIComponent(fenceMachine));
  await mkdir(fenceIntentDir, { recursive: true });
  await writeFile(
    path.join(fenceIntentDir, `${createHash('sha256').update(fenceCmdId).digest('hex')}.json`),
    JSON.stringify({
      command: {
        commandId: fenceCmdId,
        operation: 'process.run',
        input: fenceInput,
        target: fenceTarget,
        authority: fenceAuthority,
        expiresAt: fenceExpiresAt,
      },
      grant: {
        target: fenceTarget,
        authority: fenceAuthority,
        expiresAt: fenceExpiresAt,
        operations: ['process.run'],
        root,
      },
      sent: true,
    }),
  );
  const fenceKey = snapshotWriteFenceKey(root, 'task', 'artifacts/pipeline-review-loop-1');
  await recordSnapshotWriteFence({
    slotId: 'slot-fence',
    machine: fenceMachine,
    artifactDir: 'artifacts/pipeline-review-loop-1',
    key: fenceKey,
    commandId: fenceCmdId,
    transport: 'node-link',
    createdAt: new Date().toISOString(),
    error: 'reply lost during review-diff-stat.json write',
  });
  let closeoutSettled = false;
  const fenceOrigin = fenceNode.agent.handle.bind(fenceNode.agent);
  const fenceMock = t.mock.method(
    fenceNode.agent,
    'handle',
    async (method: string, value: unknown) => {
      if (method === 'node.link.receipt') {
        return {
          commandId: fenceCmdId,
          digest: 'a'.repeat(64),
          operation: 'process.run',
          target: fenceTarget,
          authority: fenceAuthority,
          expiresAt: fenceExpiresAt,
          admittedAt: Date.now(),
          state: closeoutSettled ? 'completed' : 'running',
          closeoutConfirmed: closeoutSettled,
          ...(closeoutSettled
            ? {
                settledAt: Date.now(),
                result: { exitCode: 0, stdout: '', stderr: '' },
              }
            : {}),
        };
      }
      if (method === 'node.link.release') {
        return { released: true };
      }
      return fenceOrigin(method, value);
    },
  );
  try {
    await assert.rejects(
      reconcileSnapshotWriteFence('slot-fence', fenceKey),
      (err: unknown) => err instanceof NodeExecUnconfirmedError && err.requestId === fenceCmdId,
      'unsettled node-link snapshot write must block artifact path reuse',
    );
    await assert.rejects(
      reconcileSlotSnapshotWriteFences('slot-fence'),
      (err: unknown) => err instanceof NodeExecUnconfirmedError && err.requestId === fenceCmdId,
      'unsettled node-link snapshot write must block slot release',
    );
    closeoutSettled = true;
    await reconcileSnapshotWriteFence('slot-fence', fenceKey);
    // Fence file was cleared after confirmed closeout, so subsequent slot checks pass cleanly.
    await reconcileSlotSnapshotWriteFences('slot-fence');
  } finally {
    fenceMock.mock.restore();
  }
});

test('writeSnapshotFileThroughNodeLink persists durable node-link fences for small and chunked writes and marks partial chunk refusal writerStopped', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-snapshot-write-')));
  const previousHome = process.env.FARMSLOT_HOME;
  const previousRoot = process.env.FARMSLOT_ROOT;
  process.env.FARMSLOT_HOME = root;
  process.env.FARMSLOT_ROOT = root;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    if (previousRoot === undefined) delete process.env.FARMSLOT_ROOT;
    else process.env.FARMSLOT_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  const machine = 'node-link-snapshot-writer';
  const writerNode = await linkedNode(t, root, machine);
  const { writeSnapshotFileThroughNodeLink } = await import('./node-link-slot-write.js');
  const { clearSnapshotWriteFence, reconcileSlotSnapshotWriteFences, snapshotWriteFenceKey } =
    await import('../review/snapshot-write-fence.js');
  const { NODE_LINK_LIMITS } = await import('@farmslot/protocol');
  const { NodeTransportUnavailableError } = await import('./node-rpc.js');
  const { makeVars } = await import('../runners/test-fixtures.js');

  const vars = makeVars({
    slotId: 'slot-nl-snap',
    host: '127.0.0.1',
    machine,
    remoteRepo: root,
  });
  const fenceKey = snapshotWriteFenceKey(root, 'task', 'artifacts/pipeline-review-loop-1');
  const seenCommandIds: string[] = [];

  // 1. Small write uses file.write-files and pre-records a durable node-link commandId.
  await writeSnapshotFileThroughNodeLink(
    vars,
    'task/artifacts/pipeline-review-loop-1/review-diff-stat.json',
    '{"ok":true}\n',
    {
      slotId: 'slot-nl-snap',
      artifactDir: 'artifacts/pipeline-review-loop-1',
      key: fenceKey,
      onCommandId: (id) => seenCommandIds.push(id),
    },
  );
  assert.equal(seenCommandIds.length, 1);
  assert.equal(
    await readFile(
      path.join(root, 'task/artifacts/pipeline-review-loop-1/review-diff-stat.json'),
      'utf8',
    ),
    '{"ok":true}\n',
  );
  // Because the fence is a durable node-link commandId that already completed on the node,
  // reconciling recovers cleanly even if the gateway crashed right before clearSnapshotWriteFence.
  await reconcileSlotSnapshotWriteFences('slot-nl-snap');

  // 2. Large diff (> chunkBytes) uses file.mkdir + file.write-range chunks with durable fences.
  const largeDiff = 'x'.repeat(NODE_LINK_LIMITS.chunkBytes + 2048);
  const chunkCmdIds: string[] = [];
  await writeSnapshotFileThroughNodeLink(
    vars,
    'task/artifacts/pipeline-review-loop-1/review.diff',
    largeDiff,
    {
      slotId: 'slot-nl-snap',
      artifactDir: 'artifacts/pipeline-review-loop-1',
      key: fenceKey,
      onCommandId: (id) => chunkCmdIds.push(id),
    },
  );
  assert.ok(
    chunkCmdIds.length >= 3,
    'large diff should record durable commandIds for mkdir and chunks',
  );
  assert.equal(
    (await readFile(path.join(root, 'task/artifacts/pipeline-review-loop-1/review.diff'), 'utf8'))
      .length,
    largeDiff.length,
  );
  await clearSnapshotWriteFence('slot-nl-snap', fenceKey);

  // 3. Crash after persisting intent.sent = true and before transmitting node.link.command
  //    (node returns RECEIPT_UNKNOWN): reconcileSlotSnapshotWriteFences confirms absence
  //    via node.link.release (revoking any grant) and clears the fence cleanly.
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const { recordSnapshotWriteFence } = await import('../review/snapshot-write-fence.js');
  const { createHash } = await import('node:crypto');
  const unsentCmdId = createNodeLinkCommandId(60_000);
  const unsentExpiresAt = nodeLinkCommandDeadline(unsentCmdId);
  assert.ok(unsentExpiresAt);
  const unsentTarget = { nodeId: machine, resourceId: 'slot-nl-snap' };
  const unsentAuthority = {
    requester: { principalId: 'operator', generation: 1 } as const,
    executor: writerNode.principal,
    grantId: `snapshot-write:${unsentCmdId}`,
    approvalId: `framework:${unsentCmdId}`,
    approval: 'framework' as const,
  };
  const unsentIntentDir = path.join(root, 'node-link-intents', encodeURIComponent(machine));
  await mkdir(unsentIntentDir, { recursive: true });
  await writeFile(
    path.join(unsentIntentDir, `${createHash('sha256').update(unsentCmdId).digest('hex')}.json`),
    JSON.stringify({
      command: {
        commandId: unsentCmdId,
        operation: 'file.write-files',
        input: {
          root,
          relPath: '.',
          files: [{ path: 'never-sent.txt', content: Buffer.from('x').toString('base64') }],
        },
        target: unsentTarget,
        authority: unsentAuthority,
        expiresAt: unsentExpiresAt,
      },
      grant: {
        target: unsentTarget,
        authority: unsentAuthority,
        expiresAt: unsentExpiresAt,
        operations: ['file.write-files'],
        root,
      },
      sent: true,
    }),
  );
  await recordSnapshotWriteFence({
    slotId: 'slot-nl-snap',
    machine,
    artifactDir: 'artifacts/pipeline-review-loop-1',
    key: fenceKey,
    commandId: unsentCmdId,
    transport: 'node-link',
    createdAt: new Date().toISOString(),
    error: 'crashed after intent.sent = true before transmit',
  });
  await reconcileSlotSnapshotWriteFences('slot-nl-snap');
  // Second call passes cleanly with fence already cleared.
  await reconcileSlotSnapshotWriteFences('slot-nl-snap');

  // 3b. Interrupted node-link file.write-files (node restarted mid-write -> recoverInterrupted
  //     records failed/OUTCOME_UNKNOWN with closeoutConfirmed: false): once the restarted node
  //     accepts node.link.release (revoking the grant), snapshot fence reconciliation clears.
  const interruptedCmdId = createNodeLinkCommandId(60_000);
  const interruptedExpiresAt = nodeLinkCommandDeadline(interruptedCmdId);
  assert.ok(interruptedExpiresAt);
  const interruptedAuthority = {
    requester: { principalId: 'operator', generation: 1 } as const,
    executor: writerNode.principal,
    grantId: `snapshot-write:${interruptedCmdId}`,
    approvalId: `framework:${interruptedCmdId}`,
    approval: 'framework' as const,
  };
  await writeFile(
    path.join(
      unsentIntentDir,
      `${createHash('sha256').update(interruptedCmdId).digest('hex')}.json`,
    ),
    JSON.stringify({
      command: {
        commandId: interruptedCmdId,
        operation: 'file.write-files',
        input: {
          root,
          relPath: '.',
          files: [{ path: 'interrupted.diff', content: Buffer.from('x').toString('base64') }],
        },
        target: unsentTarget,
        authority: interruptedAuthority,
        expiresAt: interruptedExpiresAt,
      },
      grant: {
        target: unsentTarget,
        authority: interruptedAuthority,
        expiresAt: interruptedExpiresAt,
        operations: ['file.write-files'],
        root,
      },
      sent: true,
    }),
  );
  await recordSnapshotWriteFence({
    slotId: 'slot-nl-snap',
    machine,
    artifactDir: 'artifacts/pipeline-review-loop-1',
    key: fenceKey,
    commandId: interruptedCmdId,
    transport: 'node-link',
    createdAt: new Date().toISOString(),
    error: 'node restarted during file write',
  });
  let releaseAllowed = false;
  const interruptedOrigin = writerNode.agent.handle.bind(writerNode.agent);
  const interruptedMock = t.mock.method(
    writerNode.agent,
    'handle',
    async (method: string, value: unknown) => {
      if (method === 'node.link.receipt') {
        return {
          commandId: interruptedCmdId,
          digest: 'b'.repeat(64),
          operation: 'file.write-files',
          target: unsentTarget,
          authority: interruptedAuthority,
          expiresAt: interruptedExpiresAt,
          admittedAt: Date.now(),
          state: 'failed',
          closeoutConfirmed: false,
          error: {
            code: 'OUTCOME_UNKNOWN',
            message: 'Node restarted during file write.',
          },
        };
      }
      if (method === 'node.link.release') {
        if (!releaseAllowed) {
          throw new NodeLinkFailure('STALE_AUTHORITY', 'node busy');
        }
        return { released: true };
      }
      return interruptedOrigin(method, value);
    },
  );
  try {
    // While node.link.release cannot confirm on the restarted node, the fence stays enforced.
    await assert.rejects(reconcileSlotSnapshotWriteFences('slot-nl-snap'), {
      code: 'OUTCOME_UNKNOWN',
    });
    // Once node.link.release succeeds (revoking the grant on the restarted node), the fence clears.
    releaseAllowed = true;
    await reconcileSlotSnapshotWriteFences('slot-nl-snap');
  } finally {
    interruptedMock.mock.restore();
    await clearSnapshotWriteFence('slot-nl-snap', fenceKey);
  }

  // 4. If a second chunk fails pre-admission after an earlier chunk mutated, writerStopped is set
  //    and admitted:false is stripped.
  const writerOrigin = writerNode.agent.handle.bind(writerNode.agent);
  dropInlineGrant(machine);
  let rangeAuthorizeCalls = 0;
  const writerMock = t.mock.method(
    writerNode.agent,
    'handle',
    async (method: string, value: unknown) => {
      if (
        method === 'node.link.authorize' &&
        Array.isArray((value as { operations?: unknown[] })?.operations) &&
        (value as { operations?: string[] }).operations?.includes('file.write-range')
      ) {
        rangeAuthorizeCalls += 1;
        if (rangeAuthorizeCalls === 2) {
          const err = new Error('Node is shutting down') as NodeJS.ErrnoException;
          err.code = 'NODE_SHUTTING_DOWN';
          throw err;
        }
      }
      return writerOrigin(method, value);
    },
  );
  try {
    await assert.rejects(
      writeSnapshotFileThroughNodeLink(
        vars,
        'task/artifacts/pipeline-review-loop-1/partial.diff',
        largeDiff,
        {
          slotId: 'slot-nl-snap',
          artifactDir: 'artifacts/pipeline-review-loop-1',
          key: fenceKey,
        },
      ),
      (err: unknown) =>
        err instanceof NodeTransportUnavailableError &&
        err.admitted === undefined &&
        err.writerStopped === true,
      'later-chunk pre-dispatch refusal must set writerStopped:true and strip admitted:false',
    );
  } finally {
    writerMock.mock.restore();
    await clearSnapshotWriteFence('slot-nl-snap', fenceKey);
  }
});

test('in-memory intent index avoids per-command readdir and skips re-reading unexpired intents', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-intent-index-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-intent-index';
  const { principal } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { createHash } = await import('node:crypto');
  const { createNodeLinkCommandId, getNodeLinkIntentIndexStatsForTests } =
    await import('./node-link.js');
  const directory = path.join(root, 'node-link-intents', machine);
  await mkdir(directory, { recursive: true });
  const target = { nodeId: machine, resourceId: 'workspace' };
  const authority = {
    requester: { principalId: 'operator', generation: 1 },
    executor: principal,
    grantId: 'intent-index',
    approvalId: 'intent-index',
    approval: 'framework' as const,
  };
  // Seed one cold-start unexpired intent and one cold-start expired intent on disk before first command.
  const coldUnexpiredExpiresAt = Date.now() + 60_000;
  const coldUnexpiredId = `nl1:${coldUnexpiredExpiresAt}:cold-live`;
  const coldExpiredExpiresAt = Date.now() - 10 * 60_000;
  const coldExpiredId = `nl1:${coldExpiredExpiresAt}:cold-expired`;
  for (const [commandId, expiresAt] of [
    [coldUnexpiredId, coldUnexpiredExpiresAt],
    [coldExpiredId, coldExpiredExpiresAt],
  ] as const) {
    await writeFile(
      path.join(directory, `${createHash('sha256').update(commandId).digest('hex')}.json`),
      JSON.stringify({
        command: {
          commandId,
          operation: 'file.write',
          input: { root, relPath: 'cold.txt', content: 'cold' },
          target,
          authority,
          expiresAt,
        },
        grant: { target, authority, expiresAt, operations: ['file.write'], root },
        sent: false,
      }),
    );
  }

  const runWrite = (relPath: string, timeoutMs = 60_000) =>
    invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath, content: relPath, expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(timeoutMs),
        target,
        authority,
        root,
        assertCurrent: () => undefined,
      },
    );

  // Command 1 seeds index from disk (1 readdir), inspects the 2 cold-start files once, prunes the expired one.
  await runWrite('cmd-1.txt');
  const afterFirst = getNodeLinkIntentIndexStatsForTests(directory);
  assert.ok(afterFirst);
  assert.equal(afterFirst.readdirCount, 1, 'only cold-start initialization scans the directory');
  assert.equal(afterFirst.pruneReadCount, 2, 'each cold-start file is read once');
  assert.equal(afterFirst.indexedCount, 2, 'cold unexpired + cmd-1 remain indexed');
  await assert.rejects(
    readFile(
      path.join(directory, `${createHash('sha256').update(coldExpiredId).digest('hex')}.json`),
    ),
    { code: 'ENOENT' },
  );

  // Commands 2..6 + a 35s periodic prune sweep must perform zero extra readdirs and zero re-reads of unexpired files.
  for (let i = 2; i <= 5; i++) {
    await runWrite(`cmd-${i}.txt`);
  }
  t.mock.timers.tick(35_000);
  await runWrite('cmd-6.txt');
  const afterWarm = getNodeLinkIntentIndexStatsForTests(directory);
  assert.ok(afterWarm);
  assert.equal(afterWarm.readdirCount, 1, 'warm commands and 30s prune sweeps do not call readdir');
  assert.equal(
    afterWarm.pruneReadCount,
    2,
    '30s prune sweep does not re-read unexpired intent files',
  );
  assert.equal(afterWarm.indexedCount, 7, 'cold unexpired + 6 warm commands tracked');

  // Advancing past retention prunes all previously tracked expired intents cleanly.
  t.mock.timers.tick(10 * 60_000);
  await runWrite('cmd-7.txt');
  const afterExpire = getNodeLinkIntentIndexStatsForTests(directory);
  assert.ok(afterExpire);
  assert.equal(afterExpire.readdirCount, 1);
  assert.equal(afterExpire.indexedCount, 1, 'only cmd-7 remains after expired intents are pruned');
  await assert.rejects(
    readFile(
      path.join(directory, `${createHash('sha256').update(coldUnexpiredId).digest('hex')}.json`),
    ),
    { code: 'ENOENT' },
  );
});

test(
  'capacity pressure evicts oldest settled and released intents while retaining uncertain and pending-release intents',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-capacity-evict-')));
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-capacity-evict';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const { createHash } = await import('node:crypto');
    const { createNodeLinkCommandId, getNodeLinkIntentIndexStatsForTests } =
      await import('./node-link.js');
    const directory = path.join(root, 'node-link-intents', machine);
    await mkdir(directory, { recursive: true });
    const now = Date.now();
    const target = { nodeId: machine, resourceId: 'workspace' };
    const authority = {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: 'capacity-evict',
      approvalId: 'capacity-evict',
      approval: 'framework' as const,
    };
    const intentFileFor = (commandId: string) =>
      path.join(directory, `${createHash('sha256').update(commandId).digest('hex')}.json`);

    const makeIntent = (
      commandId: string,
      expiresAt: number,
      extra: {
        sent: boolean;
        receipt?: Record<string, unknown>;
        observationReleasePending?: boolean;
      },
    ) => ({
      command: {
        commandId,
        operation: 'file.write',
        input: { root, relPath: 'seeded.txt', content: 'x', expectedHash: null },
        target,
        authority,
        expiresAt,
      },
      grant: { target, authority, expiresAt, operations: ['file.write'], root },
      ...extra,
    });

    const records: Array<{ file: string; payload: Record<string, unknown> }> = [];
    const retainedIds: string[] = [];

    // 5 uncertain intents with no receipt (1 day old, expired) — must NEVER be evicted.
    const oldExpired = now - 24 * 60 * 60_000;
    for (let i = 0; i < 5; i++) {
      const commandId = `nl1:${oldExpired}:uncertain-no-receipt-${i}`;
      retainedIds.push(commandId);
      records.push({
        file: intentFileFor(commandId),
        payload: makeIntent(commandId, oldExpired, { sent: true }),
      });
    }
    // 5 uncertain intents with OUTCOME_UNKNOWN receipt (closeoutConfirmed: false) — must NEVER be evicted.
    for (let i = 0; i < 5; i++) {
      const commandId = `nl1:${oldExpired}:uncertain-unknown-${i}`;
      retainedIds.push(commandId);
      records.push({
        file: intentFileFor(commandId),
        payload: makeIntent(commandId, oldExpired, {
          sent: true,
          observationReleasePending: false,
          receipt: {
            commandId,
            digest: 'a'.repeat(64),
            operation: 'file.write',
            target,
            authority,
            expiresAt: oldExpired,
            admittedAt: oldExpired - 1000,
            settledAt: oldExpired - 500,
            state: 'failed',
            closeoutConfirmed: false,
            error: { code: 'OUTCOME_UNKNOWN', message: 'Interrupted before closeout.' },
          },
        }),
      });
    }
    // 10 settled intents with observationReleasePending: true — must NEVER be evicted.
    const futureExpiry = now + 60_000;
    for (let i = 0; i < 10; i++) {
      const commandId = `nl1:${futureExpiry}:pending-release-${i}`;
      retainedIds.push(commandId);
      records.push({
        file: intentFileFor(commandId),
        payload: makeIntent(commandId, futureExpiry, {
          sent: true,
          observationReleasePending: true,
          receipt: {
            commandId,
            digest: 'b'.repeat(64),
            operation: 'file.write',
            target,
            authority,
            expiresAt: futureExpiry,
            admittedAt: now - 120_000,
            settledAt: now - 120_000 + i,
            state: 'completed',
            closeoutConfirmed: true,
            result: { ok: true },
          },
        }),
      });
    }
    // 5 custom non-deadline settled intents — must NEVER be evicted.
    for (let i = 0; i < 5; i++) {
      const commandId = `custom-non-deadline-${i}`;
      retainedIds.push(commandId);
      records.push({
        file: intentFileFor(commandId),
        payload: makeIntent(commandId, futureExpiry, {
          sent: true,
          observationReleasePending: false,
          receipt: {
            commandId,
            digest: 'c'.repeat(64),
            operation: 'file.write',
            target,
            authority,
            expiresAt: futureExpiry,
            admittedAt: now - 120_000,
            settledAt: now - 120_000 + i,
            state: 'completed',
            closeoutConfirmed: true,
            result: { ok: true },
          },
        }),
      });
    }
    // 4,071 settled & released deadline-bearing intents still inside 5-min retention window:
    // - 0..199: admission deadline already passed 30s ago (Tier 0 — evicted first).
    // - 200..4070: admission deadline still in future (Tier 1 — oldest settledAt evicted first).
    const recentExpired = now - 30_000;
    const settledIds: string[] = [];
    for (let i = 0; i < 4071; i++) {
      const expiresAt = i < 200 ? recentExpired : futureExpiry;
      const settledAt = i < 200 ? now - 60_000 + i : now - 50_000 + i;
      const commandId = `nl1:${expiresAt}:settled-${i}`;
      settledIds.push(commandId);
      records.push({
        file: intentFileFor(commandId),
        payload: makeIntent(commandId, expiresAt, {
          sent: true,
          observationReleasePending: false,
          receipt: {
            commandId,
            digest: 'd'.repeat(64),
            operation: 'file.write',
            target,
            authority,
            expiresAt,
            admittedAt: settledAt - 10,
            settledAt,
            state: 'completed',
            closeoutConfirmed: true,
            result: { ok: true },
          },
        }),
      });
    }
    assert.equal(records.length, 4096);
    for (let start = 0; start < records.length; start += 64) {
      await Promise.all(
        records
          .slice(start, start + 64)
          .map((record) => writeFile(record.file, JSON.stringify(record.payload))),
      );
    }

    const receipt = await invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'after-eviction.txt', content: 'admitted', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target,
        authority,
        root,
        assertCurrent: () => undefined,
      },
    );
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.closeoutConfirmed, true);
    assert.equal(await readFile(path.join(root, 'after-eviction.txt'), 'utf8'), 'admitted');

    const stats = getNodeLinkIntentIndexStatsForTests(directory);
    assert.ok(stats);
    assert.equal(
      stats.evictedCount,
      1024,
      'should evict down to 75% headroom (3072) before admission',
    );
    assert.equal(stats.indexedCount, 3073, '3072 retained + 1 newly admitted command');

    // All uncertain, pending-release, and custom non-deadline intents must remain on disk.
    for (const commandId of retainedIds) {
      assert.ok(
        existsSync(intentFileFor(commandId)),
        `non-evictable intent ${commandId} must remain`,
      );
    }
    // All 200 expired-deadline settled intents + oldest 824 unexpired settled intents must be evicted.
    assert.equal(
      existsSync(intentFileFor(settledIds[0]!)),
      false,
      'oldest expired settled evicted',
    );
    assert.equal(existsSync(intentFileFor(settledIds[199]!)), false, 'all expired settled evicted');
    assert.equal(
      existsSync(intentFileFor(settledIds[200]!)),
      false,
      'oldest unexpired settled evicted',
    );
    assert.equal(
      existsSync(intentFileFor(settledIds[1023]!)),
      false,
      '1024th oldest settled evicted',
    );
    // Newer settled intents must still be retained for idempotent replay.
    assert.equal(
      existsSync(intentFileFor(settledIds[1024]!)),
      true,
      '1025th settled intent retained',
    );
    assert.equal(
      existsSync(intentFileFor(settledIds[4070]!)),
      true,
      'newest settled intent retained',
    );

    // Subsequent command uses the freed headroom without triggering another eviction or readdir.
    const secondReceipt = await invokeNodeLink(
      {
        operation: 'file.write',
        input: { root, relPath: 'headroom-write.txt', content: 'fast', expectedHash: null },
      },
      {
        commandId: createNodeLinkCommandId(),
        target,
        authority,
        root,
        assertCurrent: () => undefined,
      },
    );
    assert.equal(secondReceipt.state, 'completed');
    const statsAfterSecond = getNodeLinkIntentIndexStatsForTests(directory);
    assert.ok(statsAfterSecond);
    assert.equal(statsAfterSecond.evictedCount, 1024);
    assert.equal(statsAfterSecond.readdirCount, stats.readdirCount);
    assert.equal(statsAfterSecond.indexedCount, 3074);
  },
);

test(
  'directory full of uncertain and pending-release intents fails closed with CAPACITY without evicting them',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'node-link-capacity-uncertain-')),
    );
    const previousHome = process.env.FARMSLOT_HOME;
    process.env.FARMSLOT_HOME = root;
    const machine = 'node-link-capacity-uncertain';
    const { principal } = await linkedNode(t, root, machine);
    t.after(async () => {
      if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    const { createHash } = await import('node:crypto');
    const { createNodeLinkCommandId, getNodeLinkIntentIndexStatsForTests } =
      await import('./node-link.js');
    const directory = path.join(root, 'node-link-intents', machine);
    await mkdir(directory, { recursive: true });
    const now = Date.now();
    const oldExpired = now - 24 * 60 * 60_000;
    const futureExpiry = now + 60_000;
    const target = { nodeId: machine, resourceId: 'workspace' };
    const authority = {
      requester: { principalId: 'operator', generation: 1 },
      executor: principal,
      grantId: 'capacity-uncertain',
      approvalId: 'capacity-uncertain',
      approval: 'framework' as const,
    };

    for (let start = 0; start < 4096; start += 64) {
      await Promise.all(
        Array.from({ length: 64 }, (_, offset) => {
          const i = start + offset;
          const isPendingRelease = i >= 4000;
          const expiresAt = isPendingRelease ? futureExpiry : oldExpired;
          const commandId = `nl1:${expiresAt}:${isPendingRelease ? 'pending-release' : 'uncertain'}-${i}`;
          const payload = isPendingRelease
            ? {
                command: {
                  commandId,
                  operation: 'file.write',
                  input: { root, relPath: 'pending.txt', content: 'x', expectedHash: null },
                  target,
                  authority,
                  expiresAt,
                },
                grant: { target, authority, expiresAt, operations: ['file.write'], root },
                sent: true,
                observationReleasePending: true,
                receipt: {
                  commandId,
                  digest: 'e'.repeat(64),
                  operation: 'file.write',
                  target,
                  authority,
                  expiresAt,
                  admittedAt: now - 60_000,
                  settledAt: now - 60_000 + i,
                  state: 'completed',
                  closeoutConfirmed: true,
                  result: { ok: true },
                },
              }
            : {
                command: {
                  commandId,
                  operation: 'file.write',
                  input: { root, relPath: 'uncertain.txt', content: 'x', expectedHash: null },
                  target,
                  authority,
                  expiresAt,
                },
                grant: { target, authority, expiresAt, operations: ['file.write'], root },
                sent: true,
              };
          return writeFile(
            path.join(directory, `${createHash('sha256').update(commandId).digest('hex')}.json`),
            JSON.stringify(payload),
          );
        }),
      );
    }

    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root, relPath: 'must-not-write.txt', content: 'no', expectedHash: null },
        },
        {
          commandId: createNodeLinkCommandId(),
          target,
          authority,
          root,
          assertCurrent: () => undefined,
        },
      ),
      (error: unknown) =>
        error instanceof NodeLinkFailure &&
        error.code === 'CAPACITY' &&
        error.details?.admitted === false,
    );

    const stats = getNodeLinkIntentIndexStatsForTests(directory);
    assert.ok(stats);
    assert.equal(stats.evictedCount, 0, 'must never evict uncertain or pending-release intents');
    assert.equal(stats.indexedCount, 4096);
    assert.equal((await readdir(directory)).length, 4096);
    await assert.rejects(readFile(path.join(root, 'must-not-write.txt')), { code: 'ENOENT' });
  },
);

test('node-link process.run returns maxBuffer overflow cleanly and coalesces cumulative stream ACKs', async (t) => {
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-stream-cap-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-stream-cap-fixture';
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });

  const { principal, calls } = await linkedNode(t, root, machine);
  const target = { nodeId: machine, resourceId: 'slot-stream-cap' };
  const makeAuthority = (commandId: string) => ({
    requester: { kind: 'system' as const },
    executor: principal,
    grantId: `process:${commandId}`,
    approvalId: `framework:${commandId}`,
    approval: 'framework' as const,
  });

  // 1. Overflowing maxOutputBytes after > 200 KiB returns exitCode 1 + maxBuffer stderr
  //    instead of failing with RESULT_EXPIRED ('Output window is incomplete').
  const overflowId = createNodeLinkCommandId(30_000);
  const overflowReceipt = await invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv: [process.execPath, '-e', "process.stdout.write('Z'.repeat(400 * 1024));"],
        cwd: root,
        timeoutMs: 15_000,
        maxOutputBytes: 200 * 1024,
      },
    },
    {
      commandId: overflowId,
      target,
      authority: makeAuthority(overflowId),
      assertCurrent: () => undefined,
    },
  );
  assert.equal(overflowReceipt.state, 'completed');
  const overflowResult = overflowReceipt.result as {
    exitCode: number;
    stdout: string;
    stderr: string;
  };
  assert.equal(overflowResult.exitCode, 1);
  assert.match(overflowResult.stderr, /maxBuffer exceeded/);

  // 2. Large valid stream (> 350 KiB = > 44 frames) reassembles byte-for-byte with
  //    coalesced cumulative node.link.ack RPCs.
  calls.length = 0;
  const payload = Array.from(
    { length: 6000 },
    (_, i) => `line-${String(i).padStart(5, '0')}: ${'x'.repeat(56)}\n`,
  ).join('');
  assert.ok(Buffer.byteLength(payload) > 350 * 1024);
  const fixturePath = path.join(root, 'stream-payload.txt');
  await writeFile(fixturePath, payload, 'utf8');

  const streamId = createNodeLinkCommandId(30_000);
  const streamReceipt = await invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv: [
          process.execPath,
          '-e',
          `require('node:fs').createReadStream(${JSON.stringify(fixturePath)}).pipe(process.stdout);`,
        ],
        cwd: root,
        timeoutMs: 15_000,
        maxOutputBytes: 4 * 1024 * 1024,
      },
    },
    {
      commandId: streamId,
      target,
      authority: makeAuthority(streamId),
      assertCurrent: () => undefined,
    },
  );
  assert.equal(streamReceipt.state, 'completed');
  const streamResult = streamReceipt.result as {
    exitCode: number;
    stdout: string;
    stderr: string;
  };
  assert.equal(streamResult.exitCode, 0);
  assert.equal(streamResult.stdout, payload);
  const ackCount = calls.filter((call) => call.method === 'node.link.ack').length;
  const expectedMinFrames = Math.ceil(payload.length / 8000);
  assert.ok(ackCount >= 1, 'at least one cumulative ACK must be sent');
  assert.ok(
    ackCount < expectedMinFrames,
    `expected coalesced cumulative ACKs (${ackCount}) to be fewer than stream frames (${expectedMinFrames})`,
  );
});

test('an ephemeral probe is one request without durable state, and only for exact reads', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-ephemeral-')));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const machine = 'node-link-ephemeral';
  const { principal, calls } = await linkedNode(t, root, machine);
  t.after(async () => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  const { createNodeLinkCommandId, inspectNodeLinkPrograms } = await import('./node-link.js');
  const { getNode } = await import('./machine-registry.js');
  const tmux = path.join(root, 'bin', 'tmux');
  await mkdir(path.dirname(tmux));
  await writeFile(tmux, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  const run = (args: string[]) =>
    invokeNodeLink(
      {
        operation: 'process.run',
        input: { argv: [tmux, ...args], cwd: root, timeoutMs: 5000, maxOutputBytes: 1024 },
      },
      {
        commandId: createNodeLinkCommandId(),
        target: { nodeId: machine, resourceId: 'terminal' },
        mode: 'ephemeral',
        authority: {
          requester: { principalId: 'operator', generation: 1 },
          executor: principal,
          grantId: 'probe',
          approvalId: 'probe',
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    );
  const stored = async (directory: string) =>
    (await readdir(path.join(root, directory), { recursive: true }).catch(() => [])).filter(
      (entry) => /[a-f0-9]{64}\.json$/.test(entry),
    ).length;
  const methods = () => calls.splice(0).map(({ method }) => method);

  // Requests that start together on a new connection ask for its status once.
  await Promise.all([1, 2, 3].map(() => inspectNodeLinkPrograms(machine, ['node'])));
  assert.deepEqual(methods(), ['node.link.status', ...Array(3).fill('node.link.command')]);
  const probe = await run(['has-session', '-t', '=slot']);
  assert.deepEqual(probe.result, { exitCode: 0, stdout: 'has-session -t =slot\n', stderr: '' });
  assert.ok(!methods().some((method) => method.endsWith('.authorize')));
  assert.equal(await stored('node-link-intents'), 0);
  assert.equal(await stored('receipts'), 0);

  // The same option on a mutation changes nothing: both sides keep their durable record.
  await run(['kill-session', '-t', '=slot']);
  assert.ok(!methods().includes('node.link.authorize'), 'its grant travels with it');
  assert.equal(await stored('node-link-intents'), 1);
  assert.equal(await stored('receipts'), 1);

  // A node that does not advertise the capability keeps getting the requests it knows.
  const node = getNode(machine);
  assert(node?.nodeLink);
  delete node.nodeLink.ephemeral;
  delete node.nodeLink.streamWindow;
  delete node.nodeLink.inlineGrant;
  await run(['has-session', '-t', '=slot']);
  const command = calls.find(({ method }) => method === 'node.link.command')?.params;
  assert(command && typeof command === 'object' && 'commandId' in command, 'a bare command');
  assert.ok(methods().includes('node.link.authorize'));
  assert.equal(await stored('receipts'), 2);
});

test('an attachment whose cancellation fails leaves no request waiting', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-abandoned-')));
  const machine = 'node-link-abandoned';
  const { agent, principal, calls, commandHandled } = await linkedNode(t, root, machine, true);
  t.after(() => rm(root, { recursive: true, force: true }));
  const { createNodeLinkCommandId } = await import('./node-link.js');
  const tmux = path.join(root, 'bin', 'tmux');
  await mkdir(path.dirname(tmux));
  await writeFile(tmux, '#!/bin/sh\n', { mode: 0o755 });
  const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  const before = timers();
  const abort = new AbortController();
  const running = invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv: [tmux, 'has-session', '-t', '=slot'],
        cwd: root,
        timeoutMs: 5000,
        maxOutputBytes: 1024,
      },
    },
    {
      commandId: createNodeLinkCommandId(),
      target: { nodeId: machine, resourceId: 'terminal' },
      mode: 'ephemeral',
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: principal,
        grantId: 'probe',
        approvalId: 'probe',
        approval: 'framework',
      },
      assertCurrent: () => undefined,
      signal: abort.signal,
    },
  );
  await commandHandled; // Its reply is dropped.
  await agent.retire();
  abort.abort();
  await assert.rejects(running);
  assert.ok(calls.some(({ method }) => method === 'node.link.cancel'));
  assert.equal(timers(), before);
});
