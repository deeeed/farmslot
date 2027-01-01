import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  isNodeLinkReceipt,
  NODE_LINK_LIMITS,
  type NodeLinkCommand,
  type NodeLinkGrant,
  type NodeLinkProcessInput,
} from '@farmslot/protocol';

import { NodeLinkAgent } from './agent.js';

const principal = { principalId: 'node-fixture', generation: 0 };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-ephemeral-')));
  const receipts = path.join(root, 'receipts');
  const agent = new NodeLinkAgent(
    receipts,
    'fixture',
    principal,
    () => true,
    () => true,
  );
  t.after(async () => {
    await agent.retire();
    await rm(root, { recursive: true, force: true });
  });
  const tmux = path.join(root, 'bin', 'tmux');
  await mkdir(path.dirname(tmux));
  // Appends to `ran`, so a refused command shows as a missing line.
  await writeFile(
    tmux,
    `#!/bin/sh\necho "$@" >> '${root}/ran'\necho "$@"\n[ "$3" != slow ] || sleep 30\n`,
  );
  await chmod(tmux, 0o755);
  let sequence = 0;
  const envelope = (args: string[], granted: Partial<NodeLinkGrant> = {}) => {
    const input: NodeLinkProcessInput = {
      argv: [tmux, ...args],
      cwd: root,
      timeoutMs: 5000,
      maxOutputBytes: 1024,
    };
    const shared = {
      target: { nodeId: 'fixture', resourceId: 'terminal' },
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: principal,
        grantId: 'probe',
        approvalId: 'probe',
        approval: 'framework' as const,
      },
      expiresAt: Date.now() + 60_000,
    };
    const command: NodeLinkCommand = {
      ...{ commandId: `probe-${++sequence}`, operation: 'process.run', input },
      ...shared,
    };
    const grant = { ...shared, operations: ['process.run'], process: input, ...granted };
    return { command, grant };
  };
  const run = async (value: { command: NodeLinkCommand; grant: unknown }) => {
    const receipt = await agent.handle('node.link.command', value);
    assert(isNodeLinkReceipt(receipt));
    return receipt;
  };
  return { root, receipts, agent, envelope, run };
}

const storedReceipts = async (directory: string) =>
  (await readdir(directory).catch(() => [])).filter((entry) => /^[a-f0-9]{64}\.json$/.test(entry));

test('a probe with an inline grant runs once and leaves nothing on disk', async (t) => {
  const { receipts, agent, envelope, run } = await fixture(t);
  const probe = envelope(['has-session', '-t', '=slot']);
  const first = run(probe);
  const again = run(probe);
  const receipt = await first;
  assert.equal(receipt.state, 'completed');
  assert.deepEqual(await again, receipt);
  assert.deepEqual(await storedReceipts(receipts), []);
  assert.deepEqual(await agent.handle('node.link.receipt', probe.command), receipt);
});

test('an inline grant authorizes only its own argv, principal and generation', async (t) => {
  const { root, envelope, run } = await fixture(t);
  const probe = envelope(['has-session', '-t', '=slot']);
  const other = envelope(['has-session', '-t', '=other']);
  await assert.rejects(run({ command: probe.command, grant: other.grant }));
  for (const executor of [
    { ...principal, generation: 1 },
    { ...principal, principalId: 'someone-else' },
  ])
    await assert.rejects(
      run({
        command: probe.command,
        grant: { ...probe.grant, authority: { ...probe.grant.authority, executor } },
      }),
    );
  await assert.rejects(access(path.join(root, 'ran')), { code: 'ENOENT' });
});

test('a mutating command is refused the memory-only path', async (t) => {
  const { root, envelope, run } = await fixture(t);
  for (const args of [
    ['kill-session'],
    ['new-session', '-d', '-s', 'slot'],
    ['has-session', '-t', '=slot', ';', 'kill-session'],
    ['display-message', '-p', '-t', '=slot', '#(touch /tmp/owned)'],
    ['capture-pane', '-t', '=slot:'],
    ['capture-pane', '-t', '=slot:', '-p', '-b', 'buf'],
    ['capture-pane', '-t', '-bad', '-p'],
    ['capture-pane', '-t', '=slot:', '-p', '-S', '+10'],
    ['capture-pane', '-t', '=slot:', '-p', '-S', '-50', ';', 'kill-session'],
  ])
    await assert.rejects(run(envelope(args)), Error, args.join(' '));
  await assert.rejects(access(path.join(root, 'ran')), { code: 'ENOENT' });
});

test('read-only capture-pane -p probes run ephemerally without durable receipts', async (t) => {
  const { receipts, envelope, run } = await fixture(t);
  for (const args of [
    ['capture-pane', '-t', '=slot:', '-p'],
    ['capture-pane', '-t', '=slot:', '-p', '-S', '-200'],
  ]) {
    const receipt = await run(envelope(args));
    assert.equal(receipt.state, 'completed');
  }
  assert.deepEqual(await storedReceipts(receipts), []);
});

test('cancelling a probe ends its process and reports it cancelled', async (t) => {
  const { root, agent, envelope, run } = await fixture(t);
  const probe = envelope(['has-session', '-t', 'slow']);
  const running = run(probe);
  while (
    !(await access(path.join(root, 'ran')).then(
      () => true,
      () => false,
    ))
  )
    await new Promise((resolve) => setTimeout(resolve, 5));
  await agent.handle('node.link.cancel', probe.command);
  assert.equal((await running).state, 'cancelled');
});

test('refused inline commands leave no grant behind', async (t) => {
  const { envelope, run } = await fixture(t);
  for (let n = 0; n < NODE_LINK_LIMITS.inFlight + 8; n++) {
    const { command, grant } = envelope(['has-session', '-t', '=slot']);
    const authority = { ...command.authority, grantId: `grant-${n}` };
    // Its own grant, but for less time than the command asks for.
    const later = { ...command, authority, expiresAt: command.expiresAt + 60_000 };
    await assert.rejects(run({ command: later, grant: { ...grant, authority } }), {
      code: 'STALE_AUTHORITY',
    });
    // A grant for another command.
    const foreign = { ...grant, authority: { ...authority, grantId: `foreign-${n}` } };
    await assert.rejects(run({ command, grant: foreign }), { code: 'POLICY_REFUSED' });
  }
  assert.equal((await run(envelope(['has-session', '-t', '=slot']))).state, 'completed');
});

test('late acknowledgments do not open streams again', async (t) => {
  const { agent, envelope, run } = await fixture(t);
  const settled = [];
  for (let n = 0; n < 2 * NODE_LINK_LIMITS.inFlight; n++) {
    const probe = envelope(['has-session', '-t', '=slot']);
    await run(probe);
    settled.push(probe.command);
  }
  const cursor = { streamId: 'dropped', incarnation: 'dropped', offset: 1 };
  // Streams of the first half were dropped to make room for the second half.
  for (const command of settled.slice(0, NODE_LINK_LIMITS.inFlight))
    assert.deepEqual(await agent.handle('node.link.ack', { command, cursor }), { acknowledged: 1 });
  assert.equal((await run(envelope(['has-session', '-t', '=slot']))).state, 'completed');
});
