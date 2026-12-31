import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { mock } from 'node:test';

import type { WebSocketServer } from 'ws';

import { NodeLinkFailure, type PoolConfig, type TerminalInputParams } from '@farmslot/protocol';

import type { GatewayConnection } from '../../../../packages/cli/src/gateway-client.js';

let workspaceBeforeResolve = async (_runId: string) => {};
const sent: string[] = [];
const admitInput = mock.fn(async () => {});
const unexpectedPty = () => {
  throw new Error('Unexpected PTY operation in remote input test');
};
mock.module('../runtime/pty-stream.js', {
  namedExports: {
    onPtyExit: () => {},
    ptyExitHandlerCountForTests: unexpectedPty,
    subscribePty: unexpectedPty,
    unsubscribePty: unexpectedPty,
    unsubscribeAllPty: unexpectedPty,
    writePty: (_key: string, data: string) => {
      sent.push(data);
    },
    writeLinkedPty: async () => false,
    resizePty: unexpectedPty,
    redrawPty: unexpectedPty,
    reinitTmuxSession: unexpectedPty,
    hasPty: (key: string) => key.startsWith('workspace:'),
    getLinkedPtyTarget: () => undefined,
  },
});
const contexts = await import('../agents/contexts.js');
let beforeResolve = async (_slotId: string) => {};
let pilotInput = false;
let retiredRole = false;
let pilotWrites = 0;
const pilotSent: string[] = [];
const policy = await import('../fleet/node-link-policy.js');
mock.module('../fleet/node-link-policy.js', {
  namedExports: { ...policy, usesNodeLink: () => pilotInput },
});
const workerWriter = await import('../runtime/worker-terminal-stream.js');
mock.module('../runtime/worker-terminal-stream.js', {
  namedExports: {
    ...workerWriter,
    workerNodeTypesInputOnce: () => true,
    sendWorkerTerminalInput: async (_worker: unknown, data: string) => {
      pilotWrites++;
      pilotSent.push(data);
    },
  },
});
mock.module('../agents/contexts.js', {
  namedExports: {
    ...contexts,
    resolveAgentTarget: async (slotId: string) => {
      await beforeResolve(slotId);
      return { target: retiredRole ? `${slotId}:retired-review` : slotId, session: slotId };
    },
  },
});

const pool: PoolConfig = {
  machine: 'remote-input-fixture',
  host: 'fixture.invalid',
  sshUser: 'fixture',
  project: 'fixture',
  platform: 'cli',
  os: 'linux',
  slots: ['ordered', 'other', 'failure', 'alias', 'routing'].map((id) => ({
    id,
    enabled: true,
    mode: 'dispatch',
    project: 'fixture',
    repo: '/fixture',
    session: id,
  })),
};
const fleet = await import('../fleet/state.js');
mock.module('../fleet/state.js', {
  namedExports: { ...fleet, loadPoolConfigs: async () => [pool] },
});
const registry = await import('../fleet/machine-registry.js');
// Opaque mock identity, never presented as a real ConnectedNode or WebSocket.
const node = Symbol('connected remote input fixture');
mock.module('../fleet/machine-registry.js', { namedExports: { ...registry, getNode: () => node } });
const stream = await import('../runtime/tmux-stream.js');
let beforeSend = async (_text: string) => {};
mock.module('../runtime/tmux-stream.js', {
  namedExports: {
    ...stream,
    sendKeys: async (
      _slotId: string,
      _session: string,
      text: string,
      enter: boolean,
      _runner: string | undefined,
      options: { noRetry?: boolean } | undefined,
    ) => {
      assert.equal(enter, false, 'Raw input must not append an Enter key');
      assert.deepEqual(
        options,
        { noRetry: true },
        'Raw input must never replay after a lost reply',
      );
      await beforeSend(text);
      sent.push(text);
    },
  },
});
// The slot host for sequenced remote input: one tmux pane per target, with its user options.
const slotHost = {
  options: new Map<string, string>(),
  /** Runs the command, then loses its reply. */
  loseNextReply: false,
};
const unquote = (quoted: string) => quoted.slice(1, -1).replaceAll(`'\\''`, `'`);
const quoted = `'(?:[^']|'\\\\'')*'`;
mock.module('../core/config.js', {
  namedExports: {
    ...(await import('../core/config.js')),
    loadSlotVars: async (slotId: string) => ({ slotId, machine: pool.machine, host: pool.host }),
  },
});
mock.module('../core/exec.js', {
  namedExports: {
    ...(await import('../core/exec.js')),
    execOnSlot: async (_vars: unknown, command: string) => {
      if (command.includes('#{window_name}'))
        return { exitCode: 0, stdout: 'worker\n', stderr: '' };
      const read = new RegExp(`show-options -pqv -t ${quoted} (${quoted})`).exec(command);
      if (read)
        return { exitCode: 0, stdout: slotHost.options.get(unquote(read[1]!)) ?? '', stderr: '' };
      const typed = new RegExp(`send-keys -t ${quoted} -l (${quoted})`).exec(command);
      assert(typed, `unexpected slot command: ${command}`);
      await beforeSend(unquote(typed[1]!));
      sent.push(unquote(typed[1]!));
      const record = new RegExp(`set-option -p -t ${quoted} (${quoted}) (${quoted})`).exec(command);
      if (record) slotHost.options.set(unquote(record[1]!), unquote(record[2]!));
      if (slotHost.loseNextReply) {
        slotHost.loseNextReply = false;
        throw new Error('Request exec timed out');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  },
});
const workspace = await import('../runtime/workspace-terminal.js');
mock.module('../runtime/workspace-terminal.js', {
  namedExports: {
    ...workspace,
    writeWorkspaceTerminalInput: async (
      _run: unknown,
      _data: string,
      write: () => Promise<void> | void,
    ) => {
      await admitInput();
      await write();
    },
    resolveWorkspaceTerminal: async (params: TerminalInputParams) => {
      assert(params.runId);
      await workspaceBeforeResolve(params.runId);
      return {
        key: workspace.workspaceTerminalKey(params.runId),
        run: { id: params.runId, reviewWorkspace: { machine: 'workspace-input-fixture' } },
        session: `review-shell-${params.runId}`,
      };
    },
    // The review shell's pane record, as the owner's node keeps it.
    workspacePaneInputRecord: (_run: unknown, session: string) => ({
      read: async (stream: string) => {
        const value = slotHost.options.get(`${session} ${stream}`);
        return value === undefined ? null : Number(value);
      },
      write: async ({ stream, n }: { stream: string; n: number }) => {
        slotHost.options.set(`${session} ${stream}`, String(n));
      },
    }),
  },
});
const { terminalInput } = await import('./terminal.js');
const { inputRecordsSettledForTests, resetInputSequencesForTests } =
  await import('../runtime/terminal-input-sequence.js');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

test('slow target resolution cannot let a later key or Enter overtake the first request', async () => {
  sent.length = 0;
  const first = deferred();
  const entered = deferred();
  let calls = 0;
  beforeResolve = async () => {
    if (++calls === 1) {
      entered.resolve();
      await first.promise;
    }
  };
  const a = terminalInput({ slotId: 'ordered', data: 'a' });
  await entered.promise;
  const b = terminalInput({ slotId: 'ordered', data: 'b' });
  const enter = terminalInput({ slotId: 'ordered', data: '\r' });
  // A different terminal remains usable while this terminal is resolving.
  await terminalInput({ slotId: 'other', data: 'unrelated' });
  assert.deepEqual(sent, ['unrelated']);
  first.resolve();
  await Promise.all([a, b, enter]);
  assert.deepEqual(sent, ['unrelated', 'a', 'b', '\r']);
});

test('slow remote acknowledgement keeps all clients and selector aliases in arrival order', async () => {
  sent.length = 0;
  beforeResolve = async () => {};
  const first = deferred();
  const entered = deferred();
  beforeSend = async (text) => {
    if (text === 'a') {
      entered.resolve();
      await first.promise;
    }
  };
  const a = terminalInput({ slotId: 'alias', data: 'a' });
  await entered.promise;
  const b = terminalInput({ slotId: 'alias', role: 'dev', contextId: 'dev', data: 'b' });
  const c = terminalInput({ slotId: 'alias', target: 'alias', data: 'c' });
  await terminalInput({ slotId: 'other', data: 'unrelated' });
  assert.deepEqual(sent, ['unrelated']);
  first.resolve();
  await Promise.all([a, b, c]);
  assert.deepEqual(sent, ['unrelated', 'a', 'b', 'c']);
  beforeSend = async () => {};
});

test('a refused input rejects its caller without poisoning the next input', async () => {
  sent.length = 0;
  let calls = 0;
  beforeResolve = async () => {
    if (++calls === 1) throw new Error('target unavailable');
  };
  const bad = terminalInput({ slotId: 'failure', data: 'bad' });
  const good = terminalInput({ slotId: 'failure', data: 'good' });
  await assert.rejects(bad, /target unavailable/);
  await good;
  await terminalInput({ slotId: 'failure', data: 'later' });
  assert.deepEqual(sent, ['good', 'later']);
});

// A batch the phone resends after a lost reply must not be typed into the slot pane twice.
test('slot input writes each sequenced batch once and still writes unsequenced input', async () => {
  sent.length = 0;
  await terminalInput({ slotId: 'routing', data: 'make deploy\r', seq: { stream: 's1', n: 1 } });
  await terminalInput({ slotId: 'routing', data: 'make deploy\r', seq: { stream: 's1', n: 1 } });
  await terminalInput({ slotId: 'routing', data: 'ls\r', seq: { stream: 's1', n: 2 } });
  await terminalInput({ slotId: 'routing', data: 'x' });
  await terminalInput({ slotId: 'routing', data: 'x' });
  assert.deepEqual(sent, ['make deploy\r', 'ls\r', 'x', 'x']);
});

// The slot host records the batch in the command that types it, so the resend finds it there.
test('slot input whose reply was lost after typing is not typed again by its resend', async () => {
  sent.length = 0;
  slotHost.loseNextReply = true;
  const batch = { slotId: 'failure', data: 'make deploy\r', seq: { stream: 's2', n: 1 } };
  await assert.rejects(terminalInput(batch), /timed out/);
  await terminalInput(batch);
  await terminalInput({ ...batch, data: 'ls\r', seq: { stream: 's2', n: 2 } });
  assert.deepEqual(sent, ['make deploy\r', 'ls\r']);
  assert.match(slotHost.options.get('@farmslot-input-s2') ?? '', /^2:\d+$/);
});

// A gateway restart forgets what it typed; the review shell's pane still knows.
test('worktree input recorded on its pane is not typed again after a restart', async () => {
  sent.length = 0;
  const batch = {
    slotId: '',
    runId: 'recorded-workspace',
    data: 'make\r',
    seq: { stream: 'w1', n: 1 },
  };
  await terminalInput(batch);
  await inputRecordsSettledForTests();
  resetInputSequencesForTests();
  await terminalInput(batch);
  assert.deepEqual(sent, ['make\r']);
  assert.equal(slotHost.options.get('review-shell-recorded-workspace w1'), '1');
});

test('workspace input reserves each run before delayed resolution and leaves other runs independent', async () => {
  sent.length = 0;
  const first = deferred();
  const entered = deferred();
  let calls = 0;
  workspaceBeforeResolve = async (runId) => {
    if (runId === 'ordered-workspace' && ++calls === 1) {
      entered.resolve();
      await first.promise;
    }
  };
  const a = terminalInput({ slotId: '', runId: 'ordered-workspace', data: 'a' });
  await entered.promise;
  const b = terminalInput({ slotId: '', runId: 'ordered-workspace', data: 'b' });
  try {
    await terminalInput({ slotId: '', runId: 'other-workspace', data: 'unrelated' });
    assert.deepEqual(sent, ['unrelated']);
  } finally {
    first.resolve();
  }
  await Promise.all([a, b]);
  assert.deepEqual(sent, ['unrelated', 'a', 'b']);
});

test('authenticated RPC arrival order is reserved before a delayed native access check', async (t) => {
  const { createServer } = await import('node:http');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const access = await import('../security/native-worker-access.js');
  const first = deferred();
  const entered = deferred();
  let calls = 0;
  mock.module('../security/native-worker-access.js', {
    namedExports: {
      ...access,
      assertNativeWorkerRpcAccess: async (method: string) => {
        if (method === 'terminal.input' && ++calls === 1) {
          entered.resolve();
          await first.promise;
        }
      },
    },
  });
  beforeResolve = async () => {};
  beforeSend = async () => {};
  sent.length = 0;
  const { createGatewayAuthRuntime } = await import('../security/auth.js');
  const { createWebSocketServer } = await import('../server.js');
  const { GatewayClient } = await import('../../../../packages/cli/src/gateway-client.js');
  const home = await mkdtemp(path.join(tmpdir(), 'terminal-route-auth-'));
  const server = createServer();
  let wss: WebSocketServer | undefined;
  let connection: GatewayConnection | undefined;
  t.after(async () => {
    first.resolve();
    connection?.close();
    if (wss) {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve, reject) =>
        wss!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    await rm(home, { recursive: true, force: true });
  });
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
  const owner = auth.writer.createPrincipal(
    { type: 'service', displayName: 'Input routing test' },
    [{ role: 'admin', scope: { kind: 'global' } }],
  );
  const credential = auth.writer.issueCredential(owner.id, 'Input routing test');
  wss = createWebSocketServer(server, auth);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert(address && typeof address !== 'string');
  connection = await new GatewayClient({
    url: `ws://127.0.0.1:${address.port}/ws`,
    timeout: 5000,
    credential: { token: credential.secret },
  }).connect();
  try {
    const a = connection.call('terminal.input', { slotId: 'routing', data: 'a' });
    await entered.promise;
    const b = connection.call('terminal.input', { slotId: 'routing', data: 'b' });
    try {
      await connection.call('terminal.input', { slotId: 'other', data: 'unrelated' });
      assert.deepEqual(sent, ['unrelated']);
    } finally {
      first.resolve();
      await Promise.all([a, b]);
    }
    assert.deepEqual(sent, ['unrelated', 'a', 'b']);
    // A link turned off mid-request is refused by the node link itself, not by a terminal check.
    beforeResolve = async () => {
      throw new NodeLinkFailure('NODE_LINK_DISABLED', 'node-link is off');
    };
    await assert.rejects(connection.call('terminal.input', { slotId: 'routing', data: 'c' }), {
      code: 'NODE_LINK_DISABLED',
    });
  } finally {
    first.resolve();
    beforeResolve = async () => {};
  }
});

test('pilot numbered input refuses a retired role instead of typing into the current worker window', async () => {
  pilotInput = true;
  retiredRole = true;
  pilotWrites = 0;
  try {
    await assert.rejects(
      terminalInput({
        slotId: 'routing',
        data: 'dangerous keys',
        seq: { stream: 'retired-role-pilot', n: 1 },
      }),
      /no longer|unavailable|retired|not running|no live|not available/i,
    );
    assert.equal(pilotWrites, 0);
  } finally {
    pilotInput = false;
    retiredRole = false;
  }
});

test('raw worktree input enters shared admission before either PTY or node write', async () => {
  for (const linked of [false, true]) {
    pilotInput = linked;
    sent.length = 0;
    pilotWrites = 0;
    admitInput.mock.resetCalls();
    admitInput.mock.mockImplementationOnce(async () => {
      throw new Error('Review capacity is full');
    });
    try {
      await assert.rejects(
        terminalInput({ slotId: '', runId: 'raw-review', data: '\r' }),
        /capacity is full/,
      );
      assert.equal(sent.length + pilotWrites, 0);
      await terminalInput({ slotId: '', runId: 'raw-review', data: '\r' });
      assert.equal(sent.length + pilotWrites, 1);
      assert.equal(admitInput.mock.callCount(), 2);
    } finally {
      pilotInput = false;
    }
  }
});

test('pane-directed slot and worktree inputs strip terminal-client reports and skip empty writes', async () => {
  beforeResolve = async () => {};
  beforeSend = async () => {};
  sent.length = 0;
  pilotSent.length = 0;
  pilotWrites = 0;

  // Non-PTY poll slot path strips client reports and drops pure mouse/focus/DA noise.
  await terminalInput({
    slotId: 'routing',
    data: '\x1b[?1;2c\x1b[>0;276;0c\x1b]10;rgb:e0e0/e0e0/e8e8\x1b\\\x1b[<35;95;14M\x1b[I\x1b[O',
  });
  await terminalInput({
    slotId: 'routing',
    data: '\x1b[I\x15\x7f\x1b[Aok\r\x1b[<0;10;5m',
  });
  assert.deepEqual(sent, ['\x15\x7f\x1b[Aok\r']);

  // Node-link slot and worktree paths also strip client reports and skip empty writes.
  pilotInput = true;
  try {
    await terminalInput({
      slotId: 'routing',
      data: '\x1b[?1;2c\x1b[<35;95;14M\x1b[I',
      seq: { stream: 'strip-slot', n: 1 },
    });
    await terminalInput({
      slotId: 'routing',
      data: '\x1b[O\x1b[Z\x7f\x1b[<0;1;1M',
      seq: { stream: 'strip-slot', n: 2 },
    });
    await terminalInput({
      slotId: '',
      runId: 'strip-workspace',
      data: '\x1b]11;rgb:1212/1212/1a1a\x1b\\\x1b[<35;10;2M',
    });
    await terminalInput({
      slotId: '',
      runId: 'strip-workspace',
      data: '\x1b[Ihi\r',
    });
    assert.deepEqual(pilotSent, ['\x1b[Z\x7f', 'hi\r']);
    assert.equal(pilotWrites, 2);
  } finally {
    pilotInput = false;
  }
});
