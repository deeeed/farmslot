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

// Minimal fake tmux binary that answers session probes and keeps `attach-session` open
// on a real node-pty until killed, so tests run deterministically without a tmux server.
const fakeTmuxPath = path.join(suiteRoot, 'bin', 'tmux');
await mkdir(path.dirname(fakeTmuxPath));
await writeFile(
  fakeTmuxPath,
  `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('has-session')) process.exit(0);
if (args.includes('list-sessions')) {
  const pool = ${JSON.stringify(path.join(suiteRoot, 'pool'))};
  for (const file of fs.readdirSync(pool))
    for (const slot of JSON.parse(fs.readFileSync(pool + '/' + file, 'utf8')).slots ?? [])
      process.stdout.write(slot.session + '\\n');
  process.exit(0);
}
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
const {
  acceptNodeLinkStream,
  createNodeLinkCommandId,
  invokeNodeLink,
  NODE_LINK_GATEWAY_CONCURRENCY,
} = await import('./node-link.js');
const { forgetNodeLinkTmux, nodeLinkTmuxBinary } = await import('./node-link-tmux.js');
const { ensureLinkedTmuxSession } = await import('../methods/terminal-linked.js');
const { execThroughNodeLink } = await import('./node-link-process.js');
const { handleNodeResponse, NodeExecUnconfirmedError } = await import('./node-rpc.js');
const { resolveTerminalKey, terminalResize, terminalSubscribe, terminalUnsubscribe } =
  await import('../methods/terminal.js');
const { usesNodeLink } = await import('./node-link-policy.js');
const { slotTerminalLocality } = await import('./terminal-transport.js');
const { makeVars } = await import('../runners/test-fixtures.js');

const LINKED_POOL = {
  host: 'remote.invalid',
  ssh_user: 'fixture',
  env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
};

async function linkedSlotNode(
  t: TestContext,
  root: string,
  machine: string,
  slotId: string,
  transport: object = LINKED_POOL,
) {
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
      ...transport,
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
  const commands: Array<{
    operation: string;
    priority?: string;
    argv?: string[];
    environment?: string;
    terminal?: unknown;
  }> = [];

  connectedNodeSocket.on('message', async (raw) => {
    const frame = JSON.parse(raw.toString()) as { id: string; method: string; params: unknown };
    if (frame.method === 'node.link.authorize') {
      grants.push(frame.params as NodeLinkGrant);
    }
    if (frame.method === 'node.link.command' && frame.params && typeof frame.params === 'object') {
      const params = frame.params as Record<string, unknown>;
      if (params.grant) grants.push(params.grant as NodeLinkGrant);
      const envelopeCommand =
        'command' in params && params.command && typeof params.command === 'object'
          ? (params.command as Record<string, unknown>)
          : params;
      const input =
        envelopeCommand.input && typeof envelopeCommand.input === 'object'
          ? (envelopeCommand.input as Record<string, unknown>)
          : undefined;
      commands.push({
        operation: String(envelopeCommand.operation ?? ''),
        priority: typeof params.priority === 'string' ? params.priority : undefined,
        argv: Array.isArray(input?.argv) ? input.argv.map(String) : undefined,
        environment: typeof input?.environment === 'string' ? input.environment : undefined,
        terminal: input?.terminal,
      });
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

  return { agent: activeAgent, commands, grants, principal, repoDir, vars };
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

test(
  'bare remote terminal.subscribe uses minimal control-lane commands and zero probes on stream/resize/unsubscribe',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-budget-')));
    const machine = 'nl-term-budget-node';
    const slotId = 'nl-term-budget-slot-1';
    const { commands } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    // Resolving a bare terminal key must not invoke any remote command.
    const bareKey = await resolveTerminalKey({ slotId, bareSession: true });
    assert.equal(bareKey, `${slotId}:bare`);
    assert.equal(commands.length, 0);

    let sawOutput!: () => void;
    const outputReady = new Promise<void>((resolve) => {
      sawOutput = resolve;
    });
    const sub = await terminalSubscribe(
      { slotId, bareSession: true, interactive: true, cols: 100, rows: 30 },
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
    await outputReady;

    const whichCommands = commands.filter((c) => c.operation === 'system.which');
    const probes = commands.filter(
      (c) => c.operation === 'process.run' && c.argv?.includes('list-sessions'),
    );
    const ptyCommands = commands.filter(
      (c) => c.operation === 'process.run' && c.terminal !== undefined,
    );
    assert.equal(whichCommands.length, 1, 'expected a single system.which lookup for tmux');
    assert.equal(probes.length, 1, 'expected a single tmux session probe');
    assert.equal(
      probes[0]?.environment,
      'login',
      'session probe must run in the same login environment as PTY attach',
    );
    assert.equal(ptyCommands.length, 1, 'expected a single linked PTY attachment');
    assert.equal(
      commands.length,
      3,
      `unexpected extra remote commands: ${JSON.stringify(commands)}`,
    );
    for (const cmd of commands) {
      assert.equal(
        cmd.priority,
        'control',
        `expected interactive subscribe command ${cmd.operation} to use control priority`,
      );
    }

    // Resize and bare unsubscribe must not issue additional tmux discovery commands.
    const countAfterAttach = commands.length;
    const resizedKey = await terminalResize({ slotId, bareSession: true, cols: 120, rows: 40 });
    assert.equal(resizedKey, `${slotId}:bare`);
    await terminalUnsubscribe(
      { slotId, bareSession: true, interactive: true },
      sub.handler,
      sub.ptyHandler,
    );
    assert.equal(
      commands.length,
      countAfterAttach,
      'stream delivery, resize, and bare unsubscribe must not run remote tmux discovery',
    );

    // Terminals that open together share one lookup, and a failed creation starts a new one.
    const lookups = () => commands.filter((c) => c.operation === 'system.which').length;
    forgetNodeLinkTmux(machine);
    await Promise.all([1, 2, 3].map(() => nodeLinkTmuxBinary(machine)));
    assert.equal(lookups(), 2);
    await assert.rejects(
      ensureLinkedTmuxSession(slotId, 'moved', async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'tmux: not found',
      })),
      /creation failed/,
    );
    await nodeLinkTmuxBinary(machine);
    assert.equal(lookups(), 3);
  },
);

test(
  'bare remote terminal.subscribe completes promptly while normal node-link concurrency is saturated',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-saturated-')));
    const machine = 'nl-term-saturated-node';
    const slotId = 'nl-term-saturated-slot-1';
    const { agent, principal, repoDir } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    // Hold every normal-lane permit in flight on the node so normal-lane requests queue.
    const originalHandle = agent.handle.bind(agent);
    const releaseHolders: Array<() => void> = [];
    let heldCount = 0;
    let allNormalHeld!: () => void;
    const normalSaturated = new Promise<void>((resolve) => {
      allNormalHeld = resolve;
    });
    t.mock.method(agent, 'handle', async (method: string, value: unknown) => {
      if (
        method === 'node.link.command' &&
        value &&
        typeof value === 'object' &&
        !('priority' in value)
      ) {
        const cmd = value as { operation?: string };
        if (cmd.operation === 'file.read') {
          heldCount += 1;
          if (heldCount === NODE_LINK_GATEWAY_CONCURRENCY) allNormalHeld();
          await new Promise<void>((resolve) => {
            releaseHolders.push(resolve);
          });
        }
      }
      return originalHandle(method, value);
    });

    const fixtureFile = path.join(repoDir, 'probe.txt');
    await writeFile(fixtureFile, 'ok', 'utf8');
    const normalHolders = Array.from({ length: NODE_LINK_GATEWAY_CONCURRENCY }, (_, index) =>
      invokeNodeLink(
        {
          operation: 'file.read',
          input: { root: repoDir, relPath: 'probe.txt' },
        },
        {
          commandId: createNodeLinkCommandId(30_000),
          target: { nodeId: machine, resourceId: `holder-${index}` },
          root: repoDir,
          authority: {
            requester: { kind: 'system' },
            executor: principal,
            grantId: `holder-grant-${index}`,
            approvalId: `holder-approval-${index}`,
            approval: 'framework',
          },
          assertCurrent: () => undefined,
        },
      ),
    );
    try {
      await normalSaturated;

      const sub = await terminalSubscribe(
        { slotId, bareSession: true, interactive: true, cols: 90, rows: 28 },
        () => undefined,
      );
      try {
        assert.equal(sub.key, `${slotId}:bare`);
      } finally {
        await terminalUnsubscribe(
          { slotId, bareSession: true, interactive: true },
          sub.handler,
          sub.ptyHandler,
        );
      }
    } finally {
      for (const release of releaseHolders.splice(0)) release();
      await Promise.allSettled(normalHolders);
    }
  },
);

test(
  'local authority fence rejects linked bare terminal resize after pool session reconfiguration',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-fence-')));
    const machine = 'nl-term-fence-node';
    const slotId = 'nl-term-fence-slot-1';
    const { repoDir } = await linkedSlotNode(t, root, machine, slotId);
    t.after(() => rm(root, { recursive: true, force: true }));

    const sub = await terminalSubscribe(
      { slotId, bareSession: true, interactive: true, cols: 90, rows: 28 },
      () => undefined,
    );
    t.after(async () => {
      await terminalUnsubscribe(
        { slotId, bareSession: true, interactive: true },
        sub.handler,
        sub.ptyHandler,
      );
    });

    // Reconfigure the slot's canonical tmux session in the pool file.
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
        slots: [{ id: slotId, repo: repoDir, session: `${slotId}-renamed` }],
      }),
    );

    await assert.rejects(
      terminalResize({ slotId, bareSession: true, cols: 110, rows: 34 }),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'STALE_AUTHORITY',
    );
  },
);

test(
  'retired run target fails with TERMINAL_TARGET_RETIRED before contacting an offline linked node',
  { timeout: 15_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-retired-')));
    const machine = 'nl-term-offline-node';
    const slotId = 'nl-term-offline-slot-1';
    const repoDir = path.join(root, slotId);
    await mkdir(repoDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // Pool exists with node-link enabled, but NO node is connected for this machine.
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

    await assert.rejects(
      terminalSubscribe(
        { slotId, runId: 'run-missing-retired', interactive: true, cols: 100, rows: 30 },
        () => undefined,
      ),
      (error: unknown) =>
        error instanceof Error && 'code' in error && error.code === 'TERMINAL_TARGET_RETIRED',
    );
  },
);

// No pool here sets FARMSLOT_NODE_LINK_ENABLED. `.invalid` never resolves, so the real ssh client
// fails to reach it as it would fail to reach a machine behind NAT.
for (const [name, transport] of [
  ['names no SSH host', {}],
  ['names an SSH host the gateway cannot reach', { host: 'remote.invalid', ssh_user: 'fixture' }],
] as const)
  test(
    `a slot terminal uses the node link when its pool ${name}`,
    { timeout: 30_000 },
    async (t) => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-default-')));
      const machine = `nl-term-default-${Object.keys(transport).length}`;
      const slotId = `${machine}-slot-1`;
      const { grants } = await linkedSlotNode(t, root, machine, slotId, transport);
      t.after(() => rm(root, { recursive: true, force: true }));

      const target = { slotId, bareSession: true, interactive: true } as const;
      const sub = await terminalSubscribe({ ...target, cols: 100, rows: 30 }, () => undefined);
      t.after(() => terminalUnsubscribe(target, sub.handler, sub.ptyHandler));

      assert.equal(usesNodeLink(machine), true);
      assert(
        grants.some((grant) => grant.process?.terminal !== undefined),
        'the node owns the terminal',
      );
    },
  );

test(
  'a pool that turns the link off keeps SSH, reachable or not',
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'nl-term-off-')));
    const machine = 'nl-term-off';
    const slotId = `${machine}-slot-1`;
    await linkedSlotNode(t, root, machine, slotId, {
      ...LINKED_POOL,
      env: { FARMSLOT_NODE_LINK_ENABLED: '0' },
    });
    t.after(() => rm(root, { recursive: true, force: true }));
    assert.equal((await slotTerminalLocality(slotId)).sshTarget, 'fixture@remote.invalid');
    assert.equal(usesNodeLink(machine), false);
  },
);
