import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';

import {
  NODE_LINK_LIMITS,
  type NodeLinkCapabilities,
  type NodeLinkCommandEnvelope,
  NodeLinkFailure,
  type NodeLinkOperationRequest,
} from '@farmslot/protocol';

const suite = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-inline-')));
const poolDir = path.join(suite, 'pool');
await mkdir(poolDir);
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_POOL_DIR = poolDir;
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(suite, 'status.json');
process.env.FARMSLOT_RUNS_DIR = path.join(suite, 'runs');
process.env.FARMSLOT_PROJECTS_DIR = path.join(suite, 'projects');
after(() => rm(suite, { recursive: true, force: true }));

const { createNodeLinkCommandId, invokeNodeLink } = await import('./node-link.js');
const { inlineGrantFits, nodeLinkCommandParams } = await import('./node-link-connection.js');
const { getNode } = await import('./machine-registry.js');
const { connectNodeAgent } = await import('./settling-node.test-support.js');
const { nodeLinkTmuxBinary } = await import('./node-link-tmux.js');
const { loadSlotVars } = await import('../core/config.js');
const { execOnSlot } = await import('../core/exec.js');
const { tmuxSessionProbeTarget, tmuxShellSnippet } = await import('../core/tmux-snippet.js');

let sequence = 0;

async function linked(t: TestContext, withhold: (keyof NodeLinkCapabilities)[] = []) {
  const machine = `inline-${++sequence}`;
  const root = path.join(suite, machine);
  await mkdir(root);
  const slotId = `${machine}-slot`;
  await writeFile(
    path.join(poolDir, `${machine}.json`),
    JSON.stringify({
      machine,
      project: 'fixture',
      platform: 'cli',
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
      slots: [{ id: slotId, repo: root, session: slotId }],
    }),
  );
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = root;
  const node = await connectNodeAgent(machine, root, withhold);
  t.after(async () => {
    await node.disconnect();
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
  });
  const shared = (id: string) => ({
    target: { nodeId: machine, resourceId: slotId },
    authority: {
      requester: { kind: 'system' as const },
      executor: node.principal,
      grantId: id,
      approvalId: id,
      approval: 'framework' as const,
    },
  });
  const invoke = (
    request: NodeLinkOperationRequest,
    commandId = createNodeLinkCommandId(),
    mode: 'durable' | 'ephemeral' = 'durable',
    executor = node.principal,
  ) => {
    const { target, authority } = shared(commandId);
    return invokeNodeLink(request, {
      ...{ commandId, target, root, mode },
      authority: { ...authority, executor },
      assertCurrent: () => undefined,
    });
  };
  const intents = async () => {
    const directory = path.join(root, 'node-link-intents', machine);
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return Promise.all(
      names.map(async (name) => JSON.parse(await readFile(path.join(directory, name), 'utf8'))),
    );
  };
  return { machine, root, slotId, node, shared, invoke, intents };
}

const write = (root: string, relPath = 'made.txt'): NodeLinkOperationRequest => ({
  operation: 'file.write',
  input: { root, relPath, content: 'made', expectedHash: null },
});

test('a mutation sends its grant with the command and still keeps both durable records', async (t) => {
  const { root, node, invoke, intents } = await linked(t);
  const commandId = createNodeLinkCommandId();
  const receipt = await invoke(write(root), commandId);
  assert.equal(receipt.state, 'completed');
  assert.equal(await readFile(path.join(root, 'made.txt'), 'utf8'), 'made');
  assert.deepEqual(node.methods.splice(0), [
    'node.link.status',
    'node.link.command',
    'node.link.release',
  ]);
  const [intent, ...others] = await intents();
  assert.equal(others.length, 0);
  assert.equal(intent.sent, true);
  assert.equal(intent.receipt.closeoutConfirmed, true);
  assert.equal(
    (await readdir(path.join(root, 'receipts'), { recursive: true })).filter((name) =>
      /[a-f0-9]{64}\.json$/u.test(name),
    ).length,
    1,
  );

  // The same key answers from the receipt. It never runs the command again.
  await rm(path.join(root, 'made.txt'));
  assert.deepEqual(await invoke(write(root), commandId), receipt);
  assert.ok(!node.methods.includes('node.link.command'));
  await assert.rejects(readFile(path.join(root, 'made.txt')), { code: 'ENOENT' });
});

test('a command too large to carry its input twice is authorized on its own', async (t) => {
  const { node, invoke } = await linked(t);
  // Several arguments: Linux limits the size of one.
  const run = (kib: number): NodeLinkOperationRequest => ({
    operation: 'process.run',
    input: {
      argv: ['/usr/bin/true', ...Array.from({ length: kib / 60 }, () => 'x'.repeat(60 * 1024))],
      ...{ cwd: '/', timeoutMs: 30_000, maxOutputBytes: 1024, environment: 'service' },
    },
  });
  for (const [kib, separate] of [
    [420, false],
    [600, true],
  ] as const) {
    node.frames.length = 0;
    assert.equal((await invoke(run(kib))).state, 'completed');
    const methods = node.frames.map(({ method }) => method);
    assert.equal(methods.includes('node.link.authorize'), separate, `${kib} KiB`);
    for (const { params } of node.frames)
      assert.ok(JSON.stringify(params).length < NODE_LINK_LIMITS.frameBytes, `${kib} KiB`);
  }
});

test('no envelope that is judged to fit leaves its frame, however long its identity', async (t) => {
  const { shared } = await linked(t);
  const long = '\u20ac'.repeat(512);
  const base = shared('sized');
  const authority = { ...base.authority, grantId: long, approvalId: long };
  const invocation = {
    commandId: createNodeLinkCommandId(60_000),
    target: { ...base.target, resourceId: long },
    authority: {
      ...authority,
      lease: { runId: long, contextId: long, leaseId: long, generation: long },
    },
  };
  const connected = getNode(base.target.nodeId)!;
  let largest = 0;
  // Bisects to the largest input that still travels with its grant.
  for (let step = 256 * 1024; step >= 1; step = Math.floor(step / 2)) {
    const bytes = largest + step;
    const request = {
      operation: 'process.run' as const,
      input: {
        argv: ['/usr/bin/true', 'x'.repeat(bytes)],
        ...{ cwd: '/', timeoutMs: 1000, maxOutputBytes: 1, environment: 'service' as const },
      },
    };
    if (!inlineGrantFits(request, { ...invocation, assertCurrent: async () => {} })) continue;
    largest = bytes;
    const { target } = invocation;
    const expiresAt = Date.now();
    const grant = { authority: invocation.authority, target, expiresAt, process: request.input };
    const params = nodeLinkCommandParams(
      connected,
      { ...request, ...invocation, expiresAt },
      'control',
      { grant: { ...grant, operations: ['process.run'] }, durable: true },
    );
    const frame = { type: 'request', id: randomUUID(), method: 'node.link.command', params };
    const size = Buffer.byteLength(JSON.stringify(frame));
    assert.ok(size <= NODE_LINK_LIMITS.frameBytes, `${bytes} makes ${size}`);
  }
  assert.ok(largest > 450 * 1024, `${largest}`);
});

test('a node without room for the grant is asked again with a separate authorize', async (t) => {
  const { root, node, shared, invoke } = await linked(t);
  const expiresAt = Date.now() + 60_000;
  const fillers = Array.from({ length: NODE_LINK_LIMITS.inFlight }, (_, n) => ({
    ...shared(`filler-${n}`),
    expiresAt,
  }));
  for (const filler of fillers)
    await node.agent.handle('node.link.authorize', {
      ...filler,
      operations: ['file.write'],
      root,
    });
  const handle = node.agent.handle.bind(node.agent);
  t.mock.method(node.agent, 'handle', async (method: string, value: unknown) => {
    try {
      return await handle(method, value);
    } finally {
      // Room appears only after the inline attempt was refused.
      if (method === 'node.link.command' && fillers.length) {
        const { target, authority } = fillers.pop()!;
        const input = write(root).input;
        await handle('node.link.release', {
          ...{ commandId: 'filler', operation: 'file.write', input, target, authority, expiresAt },
        });
        fillers.length = 0;
      }
    }
  });
  const receipt = await invoke(write(root));
  assert.equal(receipt.state, 'completed');
  assert.deepEqual(node.methods, [
    'node.link.status',
    'node.link.command',
    'node.link.authorize',
    'node.link.command',
    'node.link.release',
  ]);
});

test('a grant the node refuses runs nothing and leaves the same key free to retry', async (t) => {
  const { root, node, invoke, intents } = await linked(t);
  const handle = node.agent.handle.bind(node.agent);
  const refusing = t.mock.method(node.agent, 'handle', (method: string, value: unknown) => {
    if (method !== 'node.link.command') return handle(method, value);
    const envelope = structuredClone(value) as NodeLinkCommandEnvelope;
    envelope.grant!.authority.executor.generation += 1;
    envelope.command.authority.executor.generation += 1;
    return handle(method, envelope);
  });
  const commandId = createNodeLinkCommandId();
  await assert.rejects(
    invoke(write(root), commandId),
    (error) =>
      error instanceof NodeLinkFailure &&
      error.code === 'STALE_AUTHORITY' &&
      error.details?.admitted === false,
  );
  assert.equal((await intents())[0].sent, false);
  await assert.rejects(readFile(path.join(root, 'made.txt')), { code: 'ENOENT' });
  refusing.mock.restore();
  assert.equal((await invoke(write(root), commandId)).state, 'completed');
});

test('the node refuses an inline grant that is for another command or asks for no receipt', async (t) => {
  const { root, node, shared } = await linked(t);
  const expiresAt = Date.now() + 60_000;
  const bound = shared('direct');
  const command = { ...bound, commandId: 'direct', ...write(root), expiresAt };
  const grant = { ...bound, expiresAt, operations: ['file.write'], root };
  const send = (value: unknown) => node.agent.handle('node.link.command', value);
  await assert.rejects(send({ command, grant }), { code: 'POLICY_REFUSED' });
  await assert.rejects(send({ command, durable: true }), { code: 'INVALID_PARAMS' });
  await assert.rejects(
    send({ command, durable: true, grant: { ...grant, root: path.join(root, 'elsewhere') } }),
    { code: 'POLICY_REFUSED' },
  );
  const process = { argv: ['true'], cwd: root, timeoutMs: 1000, maxOutputBytes: 1024 };
  await assert.rejects(
    send({
      command: {
        ...{ ...bound, commandId: 'argv', operation: 'process.run', expiresAt },
        input: { ...process, argv: ['false'] },
      },
      durable: true,
      grant: { ...bound, expiresAt, operations: ['process.run'], process },
    }),
    { code: 'POLICY_REFUSED' },
  );
  await assert.rejects(readFile(path.join(root, 'made.txt')), { code: 'ENOENT' });
  assert.equal(
    ((await send({ command, durable: true, grant })) as { state: string }).state,
    'completed',
  );
});

test('file.inspect is one request without durable state, inside its root only', async (t) => {
  const { root, node, invoke, intents } = await linked(t);
  await writeFile(path.join(root, 'here.txt'), 'four');
  await symlink(suite, path.join(root, 'outside'));
  const inspect = (relPath: string) =>
    invoke({ operation: 'file.inspect', input: { root, relPath } }, undefined, 'ephemeral');
  const found = await inspect('here.txt');
  assert.equal(found.state, 'completed');
  assert.match(JSON.stringify(found.result), /"size":4/u);
  assert.equal((await inspect('outside/pool')).state, 'failed');
  assert.deepEqual(node.methods, ['node.link.status', 'node.link.command', 'node.link.command']);
  assert.deepEqual(await intents(), []);

  // An older node runs it only as a durable command.
  const older = await linked(t, ['inlineGrant']);
  await writeFile(path.join(older.root, 'here.txt'), 'four');
  const input = { root: older.root, relPath: 'here.txt' };
  const kept = await older.invoke({ operation: 'file.inspect', input }, undefined, 'ephemeral');
  assert.equal(kept.state, 'completed');
  assert.ok(older.node.methods.includes('node.link.authorize'));
});

test('slot code that asks tmux for a session sends exact argv without durable state', async (t) => {
  const { machine, root, slotId, node, intents } = await linked(t);
  const vars = await loadSlotVars(slotId);
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const tmux = path.join(bin, 'tmux');
  await writeFile(tmux, '#!/bin/sh\necho "asked $*"\n[ "$3" = "=live" ]\n', { mode: 0o755 });
  const handle = node.agent.handle.bind(node.agent);
  t.mock.method(node.agent, 'handle', async (method: string, value: unknown) => {
    const receipt = await handle(method, value);
    const { command } = (value ?? {}) as Partial<NodeLinkCommandEnvelope>;
    if (command?.operation !== 'system.which') return receipt;
    return { ...(receipt as object), result: { paths: { tmux } } };
  });
  await nodeLinkTmuxBinary(machine);
  node.frames.length = 0;
  node.methods.length = 0;
  const ask = (target: string) =>
    execOnSlot(vars, tmuxShellSnippet(`has-session -t '${target}' 2>/dev/null`));
  assert.deepEqual(await ask('=live'), {
    exitCode: 0,
    stdout: 'asked has-session -t =live\n',
    stderr: '',
  });
  assert.equal((await ask('=gone')).exitCode, 1);
  assert.deepEqual(
    // Acknowledging the output is not waited for.
    node.methods.filter((method) => !/\.(?:ack|release)$/u.test(method)),
    ['node.link.command', 'node.link.command'],
  );
  const { command } = node.frames[0].params as NodeLinkCommandEnvelope;
  assert.deepEqual((command.input as { argv: string[] }).argv, [
    tmux,
    'has-session',
    '-t',
    '=live',
  ]);
  assert.deepEqual(await intents(), []);

  // The binary moved: the shell text looks tmux up again and answers.
  await rm(tmux);
  await ask('=live');
  assert.equal((await intents()).length, 1);
});

test('only a script that does nothing but probe one session is a session probe', () => {
  for (const target of ['=slot', 'slot-1', '=a b;c'])
    for (const tail of ['', ' 2>/dev/null'])
      assert.equal(
        tmuxSessionProbeTarget(tmuxShellSnippet(`has-session -t '${target}'${tail}`)),
        target,
      );
  for (const script of [
    "has-session -t 'slot'",
    tmuxShellSnippet("has-session -t 'slot' || rm -rf x"),
    tmuxShellSnippet("has-session -t 'slot' 2>/dev/null; kill-session -t 'slot'"),
    tmuxShellSnippet("has-session -t 'it'\\''s'"),
    tmuxShellSnippet('has-session -t slot'),
    `export A=1; ${tmuxShellSnippet("has-session -t 'slot'")}`,
    `${tmuxShellSnippet("kill-session -t 'x'")}\n${tmuxShellSnippet("has-session -t 'slot'")}`,
  ])
    assert.equal(tmuxSessionProbeTarget(script), undefined, script);
});
