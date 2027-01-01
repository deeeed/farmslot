import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, test, type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import {
  type NodeLinkCapabilities,
  nodeLinkCapabilities,
  type NodeLinkCommandEnvelope,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

const suite = await realpath(await mkdtemp(path.join(tmpdir(), 'remote-latency-reg-')));
const poolDir = path.join(suite, 'pool');
const projectsDir = path.join(suite, 'projects');
const repoDir = path.join(suite, 'repo');
await mkdir(poolDir, { recursive: true });
await mkdir(projectsDir, { recursive: true });
await mkdir(repoDir, { recursive: true });
await mkdir(path.join(suite, 'scripts'), { recursive: true });
await mkdir(path.join(suite, 'services', 'gateway'), { recursive: true });
await writeFile(path.join(suite, 'CLAUDE.md'), '');
await writeFile(path.join(suite, 'scripts', 'dev.sh'), '');
await writeFile(path.join(suite, 'services', 'gateway', 'package.json'), '{}');

execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir });
await writeFile(path.join(repoDir, 'README.md'), 'latency regression fixture\n');
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
execFileSync('git', ['remote', 'add', 'origin', repoDir], { cwd: repoDir });
execFileSync('git', ['fetch', 'origin'], { cwd: repoDir });

process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_ROOT = suite;
process.env.FARMSLOT_POOL_DIR = poolDir;
process.env.FARMSLOT_PROJECTS_DIR = projectsDir;
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(suite, 'status.json');
process.env.FARMSLOT_RUNS_DIR = path.join(suite, 'runs');
after(() => rm(suite, { recursive: true, force: true }));

const tmuxSandbox = process.env.FARMSLOT_TMUX_SANDBOX;
const skipTmux = !tmuxSandbox && 'needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)';

function runTmux(...args: string[]): string {
  return execFileSync('tmux', ['-S', tmuxSandbox!, ...args], { encoding: 'utf8' });
}

const { NodeLinkAgent } = await import('../../../node/src/link/agent.js');
const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
const { withSlotCommandExecutor } = await import('../core/exec-scope.js');
const { acceptNodeLinkStream, createNodeLinkCommandId, invokeNodeLink } =
  await import('../fleet/node-link.js');
const { handleNodeResponse } = await import('../fleet/node-rpc.js');
const { terminalSnapshot } = await import('./terminal.js');
const { runTerminalSnapshot } = await import('./terminal-snapshot.js');
const { slotCheck } = await import('./slot/check.js');

function openSocket(): WebSocket {
  const socket: WebSocket = Reflect.construct(WebSocket, [null, undefined, { autoPong: true }]);
  Object.defineProperty(socket, 'readyState', { value: WebSocket.OPEN });
  return socket;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface RecordedFrame {
  method: string;
  params: unknown;
  sentAt: number;
  doneAt: number;
}

let seq = 0;

async function connectInstrumentedNode(
  t: TestContext,
  options: {
    sessionName: string;
    configuredSession?: string;
    rttMs?: number;
    withhold?: (keyof NodeLinkCapabilities)[];
    tmuxCaptureLines?: string[];
    onTmuxCapture?: () => Promise<void> | void;
    onRequest?: (method: string) => Promise<void> | void;
  },
) {
  const machine = `remote-lat-${++seq}`;
  const slotId = `${machine}-slot`;
  const root = path.join(suite, machine);
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(poolDir, `${machine}.json`),
    JSON.stringify({
      machine,
      host: '198.51.100.1',
      project: 'demo',
      platform: 'cli',
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      claude_path: '/usr/bin/true',
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
      slots: [
        { id: slotId, repo: repoDir, session: options.configuredSession ?? options.sessionName },
      ],
    }),
  );
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;

  const principal = { principalId: `${machine}-principal`, generation: 0 };
  const socket = openSocket();
  const halfRtt = (options.rttMs ?? 0) / 2;
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    machine,
    principal,
    () => true,
    (frame) => {
      if (halfRtt > 0) void delay(halfRtt).then(() => acceptNodeLinkStream(socket, frame.payload));
      else void acceptNodeLinkStream(socket, frame.payload);
      return true;
    },
  );

  const frames: RecordedFrame[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  socket.send = (raw: unknown) => {
    const sentAt = performance.now();
    const frame = JSON.parse(String(raw)) as { id: string; method: string; params: unknown };
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    void (async () => {
      if (halfRtt > 0) await delay(halfRtt);
      try {
        await options.onRequest?.(frame.method);
        let payload: unknown;
        if (frame.method === 'tmux.capture' && options.tmuxCaptureLines !== undefined) {
          await options.onTmuxCapture?.();
          payload = { lines: options.tmuxCaptureLines };
        } else {
          payload = await agent.handle(frame.method, frame.params);
        }
        if (halfRtt > 0) await delay(halfRtt);
        inFlight -= 1;
        frames.push({
          method: frame.method,
          params: frame.params,
          sentAt,
          doneAt: performance.now(),
        });
        handleNodeResponse(frame.id, true, payload, undefined, undefined, socket);
      } catch (error) {
        if (halfRtt > 0) await delay(halfRtt);
        inFlight -= 1;
        const err = error as Error & { code?: string; details?: unknown };
        frames.push({
          method: frame.method,
          params: frame.params,
          sentAt,
          doneAt: performance.now(),
        });
        handleNodeResponse(frame.id, false, undefined, err.message, err.code, socket, err.details);
      }
    })();
  };

  const nodeLink = nodeLinkCapabilities(agent.capabilities);
  for (const cap of options.withhold ?? []) delete nodeLink?.[cap];
  registerNode(
    machine,
    process.pid,
    socket,
    PROTOCOL_VERSION,
    PROTOCOL_VERSION,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => true,
    undefined,
    undefined,
    { node: { protocolVersion: PROTOCOL_VERSION }, nodeLink, nodePrincipal: principal },
  );

  t.after(async () => {
    unregisterByWs(socket);
    await agent.retire();
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
  });

  const intents = async () => {
    const dir = path.join(root, 'node-link-intents', machine);
    return (await readdir(dir).catch(() => [])).filter((name) =>
      /^[a-f0-9]{64}\.json$/u.test(name),
    );
  };

  return {
    machine,
    slotId,
    root,
    principal,
    agent,
    frames,
    intents,
    get maxInFlight() {
      return maxInFlight;
    },
    resetStats() {
      frames.length = 0;
      maxInFlight = 0;
    },
  };
}

function createTempTmuxSession(t: TestContext, suffix: string, marker?: string): string {
  const session = `fs-lat-${process.pid}-${suffix}`;
  const command = marker ? `printf '${marker}\\n'; sleep 60` : undefined;
  runTmux(
    ...(command
      ? ['new-session', '-d', '-s', session, '-c', repoDir, 'sh', '-c', command]
      : ['new-session', '-d', '-s', session, '-c', repoDir]),
  );
  t.after(() => {
    try {
      runTmux('kill-session', '-t', session);
    } catch {
      // Session may already have exited.
    }
  });
  return session;
}

async function waitForPaneMarker(session: string, marker: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const out = runTmux('capture-pane', '-t', `=${session}:`, '-p');
    if (out.includes(marker)) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for marker ${marker} in tmux session ${session}`);
}

test(
  'terminal.snapshot completes in 1 ephemeral node-link RPC with zero durable intents',
  { skip: skipTmux },
  async (t) => {
    const marker = `EPHEM_MARKER_${process.pid}`;
    const session = createTempTmuxSession(t, 'ephem', marker);
    await waitForPaneMarker(session, marker);
    const node = await connectInstrumentedNode(t, { sessionName: session, rttMs: 20 });

    // Warm one-time connection readiness and tmux binary discovery.
    await terminalSnapshot({ slotId: node.slotId, lines: 50 });
    await delay(30);
    node.resetStats();

    const snap = await terminalSnapshot({ slotId: node.slotId, lines: 50 });
    assert.ok(
      snap.lines.some((line) => line.includes(marker)),
      `expected captured pane to contain ${marker}, got ${JSON.stringify(snap.lines)}`,
    );
    const commands = node.frames.filter((f) => f.method === 'node.link.command');
    assert.equal(
      commands.length,
      1,
      'steady-state terminal.snapshot must take exactly 1 command RPC',
    );
    assert.equal(
      node.frames.filter((f) => f.method === 'node.link.authorize').length,
      0,
      'ephemeral capture-pane must not send node.link.authorize',
    );
    const env = commands[0]!.params as NodeLinkCommandEnvelope;
    assert.equal(env.durable, undefined, 'capture-pane must use ephemeral mode');
    const argv = (env.command.input as { argv: string[] }).argv;
    assert.equal(argv[1], 'capture-pane');
    assert.equal(argv[3], `=${session}:`);
    assert.deepEqual(
      await node.intents(),
      [],
      'ephemeral snapshot must write zero durable intents',
    );
  },
);

test(
  'terminal.snapshot uses 1 tmux.capture RPC on older nodes without ephemeralCapture',
  { skip: skipTmux },
  async (t) => {
    const session = createTempTmuxSession(t, 'legacy099');
    const node = await connectInstrumentedNode(t, {
      sessionName: session,
      withhold: ['inlineGrant', 'ephemeralCapture'],
      tmuxCaptureLines: ['prompt$ ready', ''],
    });

    const snap = await terminalSnapshot({ slotId: node.slotId, lines: 50 });
    assert.deepEqual(snap.lines, ['prompt$ ready', '']);
    assert.deepEqual(
      node.frames.map((f) => f.method),
      ['tmux.capture'],
      'older node without ephemeralCapture must complete terminal.snapshot in 1 tmux.capture RPC',
    );
    assert.deepEqual(await node.intents(), []);
  },
);

test(
  'terminal.snapshot falls back to alias session resolution when configured session is absent',
  { skip: skipTmux },
  async (t) => {
    const actualSession = createTempTmuxSession(t, 'alias');
    const node = await connectInstrumentedNode(t, {
      sessionName: actualSession,
      configuredSession: `${actualSession}-missing`,
    });

    // Alias candidate list includes slotId; create a session matching slotId to exercise fallback.
    const aliasSession = node.slotId;
    const aliasMarker = `ALIAS_MARKER_${process.pid}`;
    runTmux(
      'new-session',
      '-d',
      '-s',
      aliasSession,
      '-c',
      repoDir,
      'sh',
      '-c',
      `printf '${aliasMarker}\\n'; sleep 60`,
    );
    t.after(() => {
      try {
        runTmux('kill-session', '-t', aliasSession);
      } catch {
        // Session may already have exited.
      }
    });
    await waitForPaneMarker(aliasSession, aliasMarker);

    const snap = await terminalSnapshot({ slotId: node.slotId, lines: 20 });
    assert.ok(
      snap.lines.some((line) => line.includes(aliasMarker)),
      `expected alias pane marker ${aliasMarker}, got ${JSON.stringify(snap.lines)}`,
    );
    assert.deepEqual(await node.intents(), [], 'alias fallback must remain completely ephemeral');
  },
);

test(
  'terminal.snapshot does not fall back to an alias when a pinned run context session is absent',
  { skip: skipTmux },
  async (t) => {
    const aliasSession = createTempTmuxSession(t, 'pinned-alias');
    const node = await connectInstrumentedNode(t, {
      sessionName: aliasSession,
      configuredSession: aliasSession,
    });

    const pinnedMarker = `UNRELATED_ALIAS_${process.pid}`;
    runTmux('send-keys', '-t', `=${aliasSession}:`, `echo ${pinnedMarker}`, 'Enter');
    await waitForPaneMarker(aliasSession, pinnedMarker);

    const snap = await runTerminalSnapshot(
      { slotId: node.slotId, lines: 20 },
      {
        execArgv: async () => {
          throw new Error('should not be called');
        },
        // Return a pinned session without invoking options.resolveSession.
        resolveTarget: async () => ({
          target: `${aliasSession}-gone`,
          session: `${aliasSession}-gone`,
          role: 'dev',
          contextId: 'dev',
        }),
        isTargetReady: async () => true,
      },
    );
    assert.deepEqual(snap.lines, ['']);
  },
);

test(
  'terminal.snapshot honors scoped slot command executor on explicit targets',
  { skip: skipTmux },
  async (t) => {
    const session = createTempTmuxSession(t, 'scoped');
    const node = await connectInstrumentedNode(t, { sessionName: session });
    const scopedCommands: string[] = [];

    const snap = await withSlotCommandExecutor(
      async (_vars, cmd) => {
        scopedCommands.push(cmd);
        return { exitCode: 0, stdout: 'SCOPED_OUTPUT\n', stderr: '' };
      },
      () => terminalSnapshot({ slotId: node.slotId, target: `${session}:0`, lines: 10 }),
    );
    assert.equal(node.frames.length, 0, 'scoped executor must prevent direct node-link RPC bypass');
    assert.ok(scopedCommands.length >= 1);
    assert.ok(snap.lines.some((line) => line.includes('SCOPED_OUTPUT')));
  },
);

test(
  'legacy tmux.capture rejects responses on fence change and does not fall back to alias',
  { skip: skipTmux },
  async (t) => {
    const configuredMissing = `fs-lat-${process.pid}-stale-missing`;
    let slotIdRef = '';
    const node = await connectInstrumentedNode(t, {
      sessionName: configuredMissing,
      configuredSession: configuredMissing,
      withhold: ['inlineGrant', 'ephemeralCapture'],
      tmuxCaptureLines: ['STALE_PANE_CONTENT'],
      onTmuxCapture: async () => {
        // Deterministically rotate slot ownership while the capture RPC is in flight.
        await writeFile(
          process.env.FARMSLOT_TEST_STATUS_FILE!,
          JSON.stringify({ slots: [{ slot: slotIdRef, slot_epoch: 2, current_run_id: 'run-2' }] }),
        );
      },
    });
    slotIdRef = node.slotId;

    // Create a live alias session under slotId so any alias fallback would return its pane.
    const aliasMarker = `SUCCESSOR_ALIAS_${process.pid}`;
    runTmux(
      'new-session',
      '-d',
      '-s',
      node.slotId,
      '-c',
      repoDir,
      'sh',
      '-c',
      `printf '${aliasMarker}\\n'; sleep 60`,
    );
    t.after(() => {
      try {
        runTmux('kill-session', '-t', node.slotId);
      } catch {
        // Session may already have exited.
      }
    });
    await waitForPaneMarker(node.slotId, aliasMarker);

    await writeFile(
      process.env.FARMSLOT_TEST_STATUS_FILE!,
      JSON.stringify({ slots: [{ slot: node.slotId, slot_epoch: 1, current_run_id: 'run-1' }] }),
    );
    const snap = await terminalSnapshot({ slotId: node.slotId, lines: 20 });
    assert.deepEqual(snap.lines, ['']);
    assert.equal(
      node.frames.filter((f) => f.method === 'tmux.capture').length,
      1,
      'STALE_AUTHORITY must stop fallback after the single capture RPC',
    );
    assert.equal(
      node.frames.filter((f) => f.method === 'node.link.command').length,
      0,
      'STALE_AUTHORITY must not invoke alias resolution',
    );
  },
);

test(
  'slot.check reports invalid git-identity.json as a failed git.signing check without aborting',
  { skip: skipTmux },
  async (t) => {
    const session = createTempTmuxSession(t, 'bad-git-id');
    const node = await connectInstrumentedNode(t, { sessionName: session });
    await writeFile(path.join(node.root, 'git-identity.json'), '{invalid json');

    const res = await slotCheck({ slotId: node.slotId, force: true }, () => {});
    const signing = res.checks.find((c) => c.name === 'git.signing');
    assert.ok(signing, 'git.signing step must be present');
    assert.equal(signing.status, 'fail');
    assert.match(signing.detail, /Invalid .*git-identity\.json/);
    assert.ok(
      res.checks.some((c) => c.name === 'tmux'),
      'sibling checks must still complete',
    );
  },
);

test(
  'OUTCOME_UNKNOWN persists observationReleasePending=true before release confirms',
  { skip: skipTmux },
  async (t) => {
    const session = createTempTmuxSession(t, 'outcome-unknown');
    const node = await connectInstrumentedNode(t, { sessionName: session });
    const commandId = createNodeLinkCommandId(30_000);
    const intentPath = path.join(
      node.root,
      'node-link-intents',
      node.machine,
      `${createHash('sha256').update(commandId).digest('hex')}.json`,
    );
    let releasePendingDuringRelease: boolean | undefined;
    const origHandle = node.agent.handle.bind(node.agent);
    t.mock.method(node.agent, 'handle', async (method: string, value: unknown) => {
      if (method === 'node.link.command') {
        const env = value as NodeLinkCommandEnvelope;
        return {
          commandId,
          digest: 'a'.repeat(64),
          operation: env.command.operation,
          target: env.command.target,
          authority: env.command.authority,
          expiresAt: env.command.expiresAt,
          admittedAt: Date.now(),
          state: 'failed',
          closeoutConfirmed: false,
          error: { code: 'OUTCOME_UNKNOWN', message: 'Interrupted before closeout.' },
        };
      }
      if (method === 'node.link.release') {
        const persisted = JSON.parse(await readFile(intentPath, 'utf8')) as {
          observationReleasePending?: boolean;
        };
        releasePendingDuringRelease = persisted.observationReleasePending;
        return { released: true };
      }
      return origHandle(method, value);
    });

    const receipt = await invokeNodeLink(
      {
        operation: 'file.write',
        input: { root: repoDir, relPath: 'noop.txt', content: 'x', expectedHash: null },
      },
      {
        commandId,
        target: { nodeId: node.machine, resourceId: node.slotId },
        root: repoDir,
        authority: {
          requester: { kind: 'system' },
          executor: node.principal,
          grantId: commandId,
          approvalId: commandId,
          approval: 'framework',
        },
        assertCurrent: () => undefined,
      },
    );
    assert.equal(receipt.error?.code, 'OUTCOME_UNKNOWN');
    assert.equal(
      releasePendingDuringRelease,
      true,
      'observationReleasePending must be persisted as true before node.link.release confirms',
    );
    const finalIntent = JSON.parse(await readFile(intentPath, 'utf8')) as {
      observationReleasePending?: boolean;
    };
    assert.equal(finalIntent.observationReleasePending, false);
  },
);

test(
  'slot.check uses ephemeral probes, avoids duplicate has-session, and overlaps independent checks',
  { skip: skipTmux },
  async (t) => {
    const session = createTempTmuxSession(t, 'slotcheck');
    const node = await connectInstrumentedNode(t, { sessionName: session, rttMs: 24 });

    // Warm connection readiness + tmux binary lookup so counts reflect steady-state slot.check.
    await terminalSnapshot({ slotId: node.slotId, lines: 20 });
    await delay(40);
    node.resetStats();

    const started = performance.now();
    const res = await slotCheck({ slotId: node.slotId, force: true }, () => {});
    const elapsed = performance.now() - started;

    const checkNames = res.checks.map((c) => c.name);
    assert.deepEqual(checkNames, [
      'node-link',
      'repo',
      'repo.default-branch',
      'git.signing',
      'runner.node',
      'runner.claude',
      'fixtures',
      'device',
      'devserver',
      'cleanup',
      'tmux',
    ]);
    for (const check of res.checks) {
      assert.equal(check.status, 'pass', `${check.name}: ${check.detail}`);
    }

    const commandFrames = node.frames.filter((f) => f.method === 'node.link.command');
    const operations = commandFrames.map(
      (f) => (f.params as NodeLinkCommandEnvelope).command.operation,
    );
    assert.ok(operations.includes('system.which'), 'checkNodeLink must use ephemeral system.which');
    assert.ok(operations.includes('file.inspect'), 'checkCleanup must use ephemeral file.inspect');

    const hasSessionCalls = commandFrames.filter((f) => {
      const cmd = (f.params as NodeLinkCommandEnvelope).command;
      if (cmd.operation !== 'process.run') return false;
      const argv = (cmd.input as { argv: string[] }).argv;
      return argv.includes('has-session');
    });
    assert.equal(hasSessionCalls.length, 1, 'checkTmux must not duplicate has-session');

    assert.ok(
      node.maxInFlight >= 3,
      `expected independent slot.check probes to overlap concurrently (maxInFlight=${node.maxInFlight})`,
    );
    // Sum of individual RPC durations must significantly exceed wall-clock elapsed time due to overlap.
    const sumRpcMs = node.frames.reduce((sum, f) => sum + (f.doneAt - f.sentAt), 0);
    assert.ok(
      sumRpcMs > elapsed * 1.4,
      `expected parallel overlap (sumRpcMs=${Math.round(sumRpcMs)}ms vs elapsed=${Math.round(elapsed)}ms)`,
    );
  },
);

test('durable command overlaps node.link.release with in-flight stream node.link.ack', async (t) => {
  let ackInFlight = false;
  let releaseSawInFlightAck = false;
  let releaseAckGate: (() => void) | undefined;
  const ackGate = new Promise<void>((resolve) => {
    releaseAckGate = resolve;
  });
  const node = await connectInstrumentedNode(t, {
    sessionName: 'overlap-unused',
    onRequest: async (method) => {
      if (method === 'node.link.ack') {
        ackInFlight = true;
        // Release automatically after 2s so a serialization regression fails instead of hanging.
        const failsafe = setTimeout(() => releaseAckGate?.(), 2000);
        try {
          await ackGate;
        } finally {
          clearTimeout(failsafe);
          ackInFlight = false;
        }
      } else if (method === 'node.link.release') {
        releaseSawInFlightAck = ackInFlight;
        releaseAckGate?.();
      }
    },
  });
  const commandId = createNodeLinkCommandId(30_000);
  const receipt = await invokeNodeLink(
    {
      operation: 'process.run',
      input: {
        argv: [process.execPath, '-e', 'process.stdout.write("hello-overlap\\n")'],
        cwd: repoDir,
        timeoutMs: 10_000,
        maxOutputBytes: 4096,
      },
    },
    {
      commandId,
      target: { nodeId: node.machine, resourceId: node.slotId },
      authority: {
        requester: { kind: 'system' },
        executor: node.principal,
        grantId: commandId,
        approvalId: commandId,
        approval: 'framework',
      },
      assertCurrent: () => undefined,
    },
  );
  assert.equal(receipt.state, 'completed');
  const ack = node.frames.find((f) => f.method === 'node.link.ack');
  const release = node.frames.find((f) => f.method === 'node.link.release');
  assert.ok(ack, 'expected a stream node.link.ack frame');
  assert.ok(release, 'expected a node.link.release frame');
  assert.equal(
    releaseSawInFlightAck,
    true,
    'expected node.link.release to dispatch while stream node.link.ack was still in flight',
  );
});
