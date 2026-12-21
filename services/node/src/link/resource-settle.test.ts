import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  type NodeLinkCommand,
  NodeLinkFailure,
  type NodeLinkGrant,
  type NodeLinkReceipt,
  type NodeLinkSettleParams,
  type NodeLinkSettleResult,
} from '@farmslot/protocol';

import { NodeLinkAgent } from './agent.js';
import { NodeLinkCommands } from './commands.js';
import { parseNodeLinkSettle, settleNodeLinkResource } from './resource-settle.js';

const principal = { principalId: 'node-fixture', generation: 0 };
const SLOT = 'fixture-slot';

/** One node connection whose commands are real processes, admitted as the gateway admits them. */
async function linkFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-settle-')));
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
  let sequence = 0;
  const run = async (script: string, runId?: string) => {
    const id = `command-${++sequence}`;
    const input = {
      argv: [process.execPath, '-e', script],
      cwd: root,
      timeoutMs: 20_000,
      maxOutputBytes: 1024,
    };
    const grant: NodeLinkGrant = {
      target: { nodeId: 'fixture', resourceId: SLOT },
      root,
      authority: {
        requester: { kind: 'system' },
        executor: principal,
        grantId: id,
        approvalId: id,
        approval: 'framework',
        ...(runId
          ? {
              lease: {
                runId,
                contextId: 'workspace',
                leaseId: `workspace:${SLOT}:${runId}`,
                generation: '1',
              },
            }
          : {}),
      },
      expiresAt: Date.now() + 60_000,
      operations: ['process.run'],
      process: input,
    };
    await agent.handle('node.link.authorize', grant);
    const command: NodeLinkCommand = {
      commandId: id,
      operation: 'process.run',
      target: grant.target,
      authority: grant.authority,
      expiresAt: grant.expiresAt,
      input,
    };
    return agent.handle('node.link.command', command) as Promise<NodeLinkReceipt>;
  };
  const settle = (params: Partial<NodeLinkSettleParams> = {}) =>
    agent.handle('node.link.resource.settle', {
      resourceId: SLOT,
      waitMs: 0,
      ...params,
    }) as Promise<NodeLinkSettleResult>;
  /** A process that runs until it is cancelled, once it has started. */
  const hang = async (runId?: string) => {
    const marker = path.join(root, 'started');
    const result = run(
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''); setInterval(() => {}, 1000)`,
      runId,
    );
    const deadline = Date.now() + 3000;
    while (!existsSync(marker)) {
      assert.ok(Date.now() < deadline, 'the command starts');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { result };
  };
  const pendingIndex = async (): Promise<unknown> =>
    JSON.parse(await readFile(path.join(receipts, 'pending.json'), 'utf8'));
  return { run, hang, settle, pendingIndex };
}

test('a finished run’s leftover command is cancelled, its receipt closed, and a successor admitted', async (t) => {
  const link = await linkFixture(t);
  const leftover = await link.hang('finished-run');
  await assert.rejects(link.run('0', 'next-run'), { code: 'RESOURCE_BUSY' });

  const result = await link.settle({ runId: 'finished-run', waitMs: 10_000, cancelAfterMs: 20 });

  assert.deepEqual(result, { unsettled: [] });
  assert.equal((await leftover.result).state, 'cancelled');
  assert.equal((await leftover.result).closeoutConfirmed, true);
  assert.deepEqual(await link.pendingIndex(), []);
  assert.equal((await link.run('0', 'next-run')).state, 'completed');
});

test('a wait ends as soon as the last command does, without cancelling it', async (t) => {
  const link = await linkFixture(t);
  const brief = link.run('setTimeout(() => process.stdout.write("done"), 150)');
  const started = Date.now();
  assert.deepEqual(await link.settle({ waitMs: 20_000 }), { unsettled: [] });
  assert.ok(Date.now() - started < 10_000);
  assert.equal((await brief).state, 'completed');
});

test('a run’s closeout neither waits for nor cancels a command of another owner', async (t) => {
  const link = await linkFixture(t);
  await link.hang();

  const closeout = await link.settle({ runId: 'finished-run', waitMs: 5_000, cancelAfterMs: 0 });
  assert.deepEqual(closeout, { unsettled: [] });

  const [listed, ...rest] = (await link.settle({ waitMs: 50 })).unsettled;
  assert.deepEqual(rest, []);
  assert.equal(listed?.operation, 'process.run');
  assert.equal(listed?.state, 'running');
  assert.equal(listed?.runId, undefined);
});

test('a command nothing will finish is reported at once, and a closed one is not', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-settle-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commands = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async ({ commandId }) => {
      if (commandId === 'lost')
        throw new NodeLinkFailure('OUTCOME_UNKNOWN', 'Process stop was not confirmed.');
    },
  });
  const command = (commandId: string): NodeLinkCommand => ({
    commandId,
    operation: 'fixture.write',
    target: { nodeId: 'fixture', resourceId: SLOT },
    authority: {
      requester: { kind: 'system' },
      executor: principal,
      grantId: 'grant',
      approvalId: 'approval',
      approval: 'framework',
    },
    expiresAt: Date.now() + 60_000,
    input: {},
  });
  await commands.execute(command('closed'));
  await commands.execute(command('lost'));
  const started = Date.now();
  const { unsettled } = await settleNodeLinkResource(
    { resourceId: SLOT, waitMs: 20_000 },
    {
      pending: new Map(),
      unsettled: (resourceId) => commands.unsettled({ nodeId: 'fixture', resourceId }),
      cancel: async () => assert.fail('nothing runs'),
    },
  );
  assert.ok(Date.now() - started < 5_000, 'waiting cannot settle it');
  assert.deepEqual(unsettled, [
    { commandId: 'lost', operation: 'fixture.write', state: 'unknown' },
  ]);
});

test('settle refuses an unbounded wait and a cancel that names no run', () => {
  for (const params of [
    undefined,
    { waitMs: 1 },
    { resourceId: SLOT, waitMs: 60_001 },
    { resourceId: SLOT, waitMs: Number.NaN },
    { resourceId: SLOT, waitMs: 1, cancelAfterMs: 1 },
  ])
    assert.throws(() => parseNodeLinkSettle(params), { code: 'INVALID_PARAMS' });
});
