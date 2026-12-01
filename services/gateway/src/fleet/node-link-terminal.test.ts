import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import {
  nodeLinkCapabilities,
  NodeLinkFailure,
  type NodeLinkGrant,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { NodeLinkAgent } from '../../../node/src/link/agent.js';

const suiteRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-terminal-suite-')));
const previousPool = process.env.FARMSLOT_POOL_DIR;
const previousHome = process.env.FARMSLOT_HOME;
const previousStatus = process.env.FARMSLOT_TEST_STATUS_FILE;
const previousRuns = process.env.FARMSLOT_RUNS_DIR;
const previousProjects = process.env.FARMSLOT_PROJECTS_DIR;
process.env.FARMSLOT_POOL_DIR = path.join(suiteRoot, 'pool');
process.env.FARMSLOT_HOME = path.join(suiteRoot, 'home');
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(suiteRoot, 'status.json');
process.env.FARMSLOT_RUNS_DIR = path.join(suiteRoot, 'runs');
process.env.FARMSLOT_PROJECTS_DIR = path.join(suiteRoot, 'projects');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });
await mkdir(process.env.FARMSLOT_HOME, { recursive: true });
await mkdir(process.env.FARMSLOT_RUNS_DIR, { recursive: true });
await mkdir(process.env.FARMSLOT_PROJECTS_DIR, { recursive: true });

// Minimal fake tmux binary that answers `has-session` and keeps `attach-session` open
// on a real node-pty until killed, so tests run deterministically without a tmux server.
const fakeTmuxPath = path.join(suiteRoot, 'fake-tmux');
await writeFile(
  fakeTmuxPath,
  `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('has-session')) process.exit(0);
if (args.includes('display-message')) {
  process.stdout.write('worker\\n');
  process.exit(0);
}
process.stdout.write('FAKE_TMUX_ATTACHED\\n');
process.on('SIGTERM', () => process.exit(0));
process.on('SIGHUP', () => process.exit(0));
setInterval(() => {}, 1000);
`,
  'utf8',
);
await chmod(fakeTmuxPath, 0o755);

after(async () => {
  if (previousPool === undefined) delete process.env.FARMSLOT_POOL_DIR;
  else process.env.FARMSLOT_POOL_DIR = previousPool;
  if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
  else process.env.FARMSLOT_HOME = previousHome;
  if (previousStatus === undefined) delete process.env.FARMSLOT_TEST_STATUS_FILE;
  else process.env.FARMSLOT_TEST_STATUS_FILE = previousStatus;
  if (previousRuns === undefined) delete process.env.FARMSLOT_RUNS_DIR;
  else process.env.FARMSLOT_RUNS_DIR = previousRuns;
  if (previousProjects === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
  else process.env.FARMSLOT_PROJECTS_DIR = previousProjects;
  await rm(suiteRoot, { recursive: true, force: true });
});

const { registerNode, unregisterByWs } = await import('./machine-registry.js');
const { acceptNodeLinkStream, createNodeLinkCommandId, invokeNodeLink } =
  await import('./node-link.js');
const { execThroughNodeLink } = await import('./node-link-process.js');
const { handleNodeResponse, NodeExecUnconfirmedError } = await import('./node-rpc.js');
const { terminalResize, terminalSubscribe, terminalUnsubscribe } =
  await import('../methods/terminal.js');
const { makeVars } = await import('../runners/test-fixtures.js');

async function linkedSlotNode(t: TestContext, root: string, machine: string, slotId: string) {
  const repoDir = path.join(root, slotId);
  await mkdir(repoDir, { recursive: true });
  let server: WebSocketServer | undefined;
  let nodeSocket: WebSocket | undefined;
  let gatewaySocket: WebSocket | undefined;
  let agent: NodeLinkAgent | undefined;
  t.after(async () => {
    try {
      await agent?.retire();
    } finally {
      if (gatewaySocket) unregisterByWs(gatewaySocket);
      nodeSocket?.terminate();
      gatewaySocket?.terminate();
      if (server) {
        const closing = server;
        await new Promise<void>((resolve) => closing.close(() => resolve()));
      }
    }
  });

  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server!.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const accepted = new Promise<WebSocket>((resolve) => server!.once('connection', resolve));
  nodeSocket = new WebSocket(`ws://127.0.0.1:${address.port}`);
  gatewaySocket = await accepted;
  await new Promise<void>((resolve) => nodeSocket!.once('open', resolve));

  await writeFile(
    path.join(suiteRoot, 'pool', `${machine}.json`),
    JSON.stringify({
      machine,
      project: 'fixture-project',
      platform: 'cli',
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      host: 'remote.invalid',
      ssh_user: 'fixture',
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
      slots: [{ id: slotId, repo: repoDir, session: slotId }],
    }),
  );

  const principal = { principalId: `node-${machine}`, generation: 0 };
  const connectedNodeSocket = nodeSocket;
  const connectedGatewaySocket = gatewaySocket;
  agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    machine,
    principal,
    () => connectedNodeSocket.readyState === WebSocket.OPEN,
    (frame) => {
      connectedNodeSocket.send(JSON.stringify(frame));
      return true;
    },
  );
  const activeAgent = agent;
  const grants: NodeLinkGrant[] = [];

  connectedNodeSocket.on('message', async (raw) => {
    const frame = JSON.parse(raw.toString()) as { id: string; method: string; params: unknown };
    if (frame.method === 'node.link.authorize') {
      grants.push(frame.params as NodeLinkGrant);
    }
    try {
      let payload = await activeAgent.handle(frame.method, frame.params);
      // Substitute the fake tmux binary for `system.which` so node-pty spawns our fixture.
      if (
        frame.method === 'node.link.command' &&
        payload &&
        typeof payload === 'object' &&
        'operation' in payload &&
        payload.operation === 'system.which' &&
        'result' in payload &&
        payload.result &&
        typeof payload.result === 'object' &&
        'paths' in payload.result
      ) {
        payload = {
          ...payload,
          result: {
            paths: { ...(payload.result.paths as Record<string, string>), tmux: fakeTmuxPath },
          },
        };
      }
      connectedNodeSocket.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload }));
    } catch (error) {
      connectedNodeSocket.send(
        JSON.stringify({
          type: 'res',
          id: frame.id,
          ok: false,
          error: {
            code: error instanceof NodeLinkFailure ? error.code : 'EXECUTION_FAILED',
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof NodeLinkFailure && error.details !== undefined
              ? { details: error.details }
              : {}),
          },
        }),
      );
    }
  });

  connectedGatewaySocket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === 'res') {
      handleNodeResponse(
        frame.id,
        frame.ok,
        frame.payload,
        frame.error?.message,
        frame.error?.code,
        connectedGatewaySocket,
        frame.error?.details,
      );
    } else if (frame.event === 'node.link.stream') {
      acceptNodeLinkStream(connectedGatewaySocket, frame.payload);
    }
  });

  registerNode(
    machine,
    process.pid,
    connectedGatewaySocket,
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
      nodeLink: nodeLinkCapabilities(activeAgent.capabilities),
      nodePrincipal: principal,
    },
  );

  const vars = makeVars({
    slotId,
    machine,
    host: 'remote.invalid',
    repo: repoDir,
    remoteRepo: repoDir,
  });

  return { agent: activeAgent, grants, principal, repoDir, vars };
}

test(
  'leased slot PTY and concurrent execThroughNodeLink on the same slot do not evict each other',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-leased-')));
    const machine = 'nl-term-leased-node';
    const slotId = 'nl-term-leased-slot-1';
    const { grants, vars } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE!,
      JSON.stringify({
        slots: [{ slot: slotId, slot_epoch: 3, current_run_id: 'run-active-leased' }],
      }),
    );

    const sub = await terminalSubscribe(
      { slotId, interactive: true, cols: 100, rows: 30 },
      () => undefined,
    );
    t.after(async () => {
      await terminalUnsubscribe({ slotId, interactive: true }, sub.handler, sub.ptyHandler);
    });

    const ptyGrant = grants.find(
      (g) => g.operations.includes('process.run') && g.process?.terminal !== undefined,
    );
    assert(ptyGrant, 'expected a linked PTY grant');
    assert.equal(ptyGrant.target.resourceId, `terminal:${slotId}`);
    assert.equal(ptyGrant.authority.lease?.runId, 'run-active-leased');

    // Concurrent slot command (execOnSlot) uses resourceId: slotId with contextId: 'workspace'.
    // It must succeed without RESOURCE_BUSY and without evicting the active PTY grant.
    const probe = await execThroughNodeLink(
      vars,
      [process.execPath, '-e', 'process.stdout.write("SLOT_PROBE_OK")'],
      { timeout: 5000 },
      'service',
    );
    assert.equal(probe.exitCode, 0);
    assert.equal(probe.stdout, 'SLOT_PROBE_OK');

    // PTY grant is still intact after concurrent slot probe — resize must succeed.
    const resizedKey = await terminalResize({ slotId, cols: 120, rows: 40 });
    assert.equal(resizedKey, slotId);
  },
);

test(
  'bare postmortem PTY drops run lease, coexists with slot probes, and survives run transition',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-bare-')));
    const machine = 'nl-term-bare-node';
    const slotId = 'nl-term-bare-slot-1';
    const { grants, vars } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE!,
      JSON.stringify({
        slots: [{ slot: slotId, slot_epoch: 5, current_run_id: 'run-cancelled-postmortem' }],
      }),
    );

    let sawOutput!: () => void;
    const outputReady = new Promise<void>((resolve) => {
      sawOutput = resolve;
    });
    const sub = await terminalSubscribe(
      { slotId, bareSession: true, interactive: true, cols: 90, rows: 28 },
      (event, payload) => {
        if (
          event === 'terminal.data' &&
          payload &&
          typeof payload === 'object' &&
          'json' in payload &&
          typeof payload.json === 'string' &&
          payload.json.includes('FAKE_TMUX_ATTACHED')
        ) {
          sawOutput();
        }
      },
    );
    t.after(async () => {
      await terminalUnsubscribe(
        { slotId, bareSession: true, interactive: true },
        sub.handler,
        sub.ptyHandler,
      );
    });
    await outputReady;

    const ptyGrant = grants.find(
      (g) => g.operations.includes('process.run') && g.process?.terminal !== undefined,
    );
    assert(ptyGrant, 'expected a linked PTY grant');
    assert.equal(ptyGrant.target.resourceId, `terminal:${slotId}:bare`);
    assert.equal(
      ptyGrant.authority.lease,
      undefined,
      'bare postmortem terminal must not attach a stale run lease',
    );

    // Concurrent slot command with the active run lease must not collide with the bare PTY.
    const probe = await execThroughNodeLink(
      vars,
      [process.execPath, '-e', 'process.stdout.write("BARE_PROBE_OK")'],
      { timeout: 5000 },
      'service',
    );
    assert.equal(probe.exitCode, 0);
    assert.equal(probe.stdout, 'BARE_PROBE_OK');

    // Run transitions off the slot (epoch bump + cleared current_run_id): bare postmortem PTY stays alive.
    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE!,
      JSON.stringify({
        slots: [{ slot: slotId, slot_epoch: 6, current_run_id: null }],
      }),
    );

    const resizedKey = await terminalResize({
      slotId,
      bareSession: true,
      cols: 110,
      rows: 34,
    });
    assert.equal(resizedKey, `${slotId}:bare`);
  },
);

test(
  'switching from leased primary to bareSession within linger opens a separate unfenced bare PTY',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-switch-')));
    const machine = 'nl-term-switch-node';
    const slotId = 'nl-term-switch-slot-1';
    const { grants } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE!,
      JSON.stringify({
        slots: [{ slot: slotId, slot_epoch: 10, current_run_id: 'run-before-postmortem' }],
      }),
    );

    // 1. Attach run-bound primary PTY and unsubscribe (enters the 8s linger window).
    const primarySub = await terminalSubscribe(
      { slotId, interactive: true, cols: 100, rows: 30 },
      () => undefined,
    );
    assert.equal(primarySub.key, slotId);
    await terminalUnsubscribe(
      { slotId, interactive: true },
      primarySub.handler,
      primarySub.ptyHandler,
    );

    // 2. Immediately switch to bareSession: true within the linger window.
    let sawBareOutput!: () => void;
    const bareOutputReady = new Promise<void>((resolve) => {
      sawBareOutput = resolve;
    });
    const bareSub = await terminalSubscribe(
      { slotId, bareSession: true, interactive: true, cols: 90, rows: 28 },
      (event, payload) => {
        if (
          event === 'terminal.data' &&
          payload &&
          typeof payload === 'object' &&
          'json' in payload &&
          typeof payload.json === 'string' &&
          payload.json.includes('FAKE_TMUX_ATTACHED')
        ) {
          sawBareOutput();
        }
      },
    );
    t.after(async () => {
      await terminalUnsubscribe(
        { slotId, bareSession: true, interactive: true },
        bareSub.handler,
        bareSub.ptyHandler,
      );
    });
    await bareOutputReady;

    assert.equal(bareSub.key, `${slotId}:bare`);
    assert.equal(
      bareSub.joined,
      false,
      'bare postmortem attach must not reuse the lingering leased primary PTY',
    );
    const ptyGrants = grants.filter(
      (g) => g.operations.includes('process.run') && g.process?.terminal !== undefined,
    );
    assert.equal(ptyGrants.length, 2);
    assert.equal(ptyGrants[0]!.target.resourceId, `terminal:${slotId}`);
    assert.equal(ptyGrants[0]!.authority.lease?.runId, 'run-before-postmortem');
    assert.equal(ptyGrants[1]!.target.resourceId, `terminal:${slotId}:bare`);
    assert.equal(ptyGrants[1]!.authority.lease, undefined);

    // 3. Slot epoch / current_run_id changes: the separate bare PTY survives and resizes cleanly.
    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE!,
      JSON.stringify({
        slots: [{ slot: slotId, slot_epoch: 11, current_run_id: null }],
      }),
    );
    const resizedKey = await terminalResize({
      slotId,
      bareSession: true,
      cols: 115,
      rows: 35,
    });
    assert.equal(resizedKey, `${slotId}:bare`);
  },
);

test(
  'pre-admission STALE_AUTHORITY surfaces NodeLinkFailure(admitted:false) instead of unconfirmed closeout',
  { timeout: 10_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-preadmit-')));
    const machine = 'nl-term-preadmit-node';
    const slotId = 'nl-term-preadmit-slot-1';
    const { agent, principal, repoDir } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    // Bind a competing lease on the same resource right after the first grant is authorized,
    // simulating a pre-admission grant eviction before `node.link.command` reaches the node.
    const originalHandle = agent.handle.bind(agent);
    let evicted = false;
    t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
      const result = await originalHandle(method, value);
      if (method === 'node.link.authorize' && !evicted) {
        evicted = true;
        await originalHandle('node.link.authorize', {
          target: { nodeId: machine, resourceId: 'evict-target' },
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: 'successor-grant',
            approvalId: 'successor-approval',
            approval: 'framework',
            lease: {
              runId: 'run-2',
              contextId: 'workspace',
              leaseId: 'workspace:evict-target:2',
              generation: '2',
            },
          },
          expiresAt: Date.now() + 60_000,
          operations: ['file.write'],
          root: repoDir,
        });
      }
      return result;
    });

    const commandId = createNodeLinkCommandId();
    await assert.rejects(
      invokeNodeLink(
        {
          operation: 'file.write',
          input: { root: repoDir, relPath: 'never.txt', content: 'no', expectedHash: null },
        },
        {
          commandId,
          target: { nodeId: machine, resourceId: 'evict-target' },
          root: repoDir,
          authority: {
            requester: { principalId: 'operator', generation: 1 },
            executor: principal,
            grantId: 'evicted-grant',
            approvalId: 'evicted-approval',
            approval: 'framework',
          },
          assertCurrent: () => undefined,
        },
      ),
      (error: unknown) => {
        assert(
          !(error instanceof NodeExecUnconfirmedError),
          `unexpected unconfirmed error: ${String(error)}`,
        );
        assert(error instanceof NodeLinkFailure, `expected NodeLinkFailure, got ${String(error)}`);
        assert.equal(error.code, 'STALE_AUTHORITY');
        assert.equal(error.details?.admitted, false);
        return true;
      },
    );

    const intentFile = path.join(
      process.env.FARMSLOT_HOME!,
      'node-link-intents',
      machine,
      `${createHash('sha256').update(commandId).digest('hex')}.json`,
    );
    const saved = JSON.parse(await readFile(intentFile, 'utf8')) as { sent: boolean };
    assert.equal(saved.sent, false, 'definitive pre-admission refusal must mark intent unsent');
  },
);
