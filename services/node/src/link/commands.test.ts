import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { type NodeLinkCommand, NodeLinkFailure, type NodeLinkReceipt } from '@farmslot/protocol';

import { NodeLinkCommands } from './commands.js';

const receiptFile = (root: string, commandId: string): string =>
  path.join(root, `${createHash('sha256').update(commandId).digest('hex')}.json`);

const receiptFileCount = async (root: string): Promise<number> =>
  (await readdir(root)).filter((entry) => /^[a-f0-9]{64}\.json$/.test(entry)).length;

const makeStoredReceipt = (
  overrides: Partial<NodeLinkReceipt> & { commandId: string; expiresAt: number },
): NodeLinkReceipt => ({
  digest: 'a'.repeat(64),
  operation: 'fixture.write',
  target: { nodeId: 'fixture', resourceId: 'workspace' },
  authority: {
    requester: { principalId: 'operator', generation: 1 },
    executor: { principalId: 'node-fixture', generation: 0 },
    grantId: 'grant',
    approvalId: 'approval',
    approval: 'framework',
  },
  admittedAt: overrides.expiresAt - 60_000,
  state: 'completed',
  closeoutConfirmed: true,
  settledAt: overrides.expiresAt - 59_000,
  result: { ok: true },
  ...overrides,
});

const command = (expiresAt = Date.now() + 60_000): NodeLinkCommand => ({
  commandId: 'test-command',
  operation: 'fixture.write',
  target: { nodeId: 'fixture', resourceId: 'workspace' },
  authority: {
    requester: { principalId: 'operator', generation: 1 },
    executor: { principalId: 'node-fixture', generation: 0 },
    grantId: 'grant',
    approvalId: 'approval',
    approval: 'framework',
  },
  expiresAt,
  input: { value: 'one' },
});

test('durable admission deduplicates concurrent delivery and refuses changed arguments', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const broker = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () => {
      calls++;
      await blocked;
      return { written: true };
    },
  });
  const input = command();
  const first = broker.execute(input);
  const second = broker.execute(input);
  await assert.rejects(broker.execute({ ...input, input: { value: 'two' } }), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
  release();
  assert.equal((await first).state, 'completed');
  assert.deepEqual(await second, await first);
  assert.equal(calls, 1);
  const reopened = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () => assert.fail('A settled receipt must not execute again'),
  });
  assert.deepEqual(await reopened.execute(input), await first);
});

test('restart of admitted work is unknown and never replayed', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const broker = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () => blocked,
  });
  const input = command();
  const execution = broker.execute(input);
  await broker.admitted(input);
  const restarted = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () => assert.fail('Unfinished admission must not replay'),
  });
  assert.equal((await restarted.execute(input)).state, 'unknown');
  release();
  await execution;
});

test('cancellation remains pending until the original executor confirms closeout', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let close!: () => void;
  const stopped = new Promise<void>((resolve) => (close = resolve));
  const broker = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async (_command, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      await stopped;
      signal.throwIfAborted();
    },
  });
  const input = command();
  const execution = broker.execute(input);
  await broker.admitted(input);
  const cancellation = await broker.cancel(input);
  assert.equal(cancellation.state, 'cancel-requested');
  assert.equal(cancellation.closeoutConfirmed, false);
  close();
  const terminal = await execution;
  assert.equal(terminal.state, 'cancelled');
  assert.equal(terminal.closeoutConfirmed, true);
});

test('expired admissions and current authority failures never reach an executor', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const broker = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () => assert.fail('Expired work must not execute'),
  });
  await assert.rejects(broker.execute(command(Date.now() - 1)), { code: 'COMMAND_EXPIRED' });
  const revoked = new NodeLinkCommands(root, {
    authorize: () => {
      throw new Error('revoked');
    },
    execute: async () => assert.fail('Revoked work must not execute'),
  });
  await assert.rejects(revoked.execute(command()), /revoked/);
});

test('admitted arguments cannot change through a caller-owned object', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let authorize!: () => void;
  const authorized = new Promise<void>((resolve) => (authorize = resolve));
  let actual: unknown;
  const broker = new NodeLinkCommands(root, {
    authorize: async () => authorized,
    execute: async (input) => {
      actual = input.input;
      return null;
    },
  });
  const input = command();
  const execution = broker.execute(input);
  input.input = { value: 'changed after submission' };
  authorize();
  await execution;
  assert.deepEqual(actual, { value: 'one' });
});

test('an unfinished durable outcome blocks a successor mutation key on the same resource', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const original = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () => blocked,
  });
  const input = command();
  const executing = original.execute(input);
  await original.admitted(input);
  const restarted = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async () =>
      assert.fail('A successor must not act while the original outcome is unknown'),
  });
  try {
    await assert.rejects(restarted.execute({ ...input, commandId: 'successor-key' }), {
      code: 'RESOURCE_OUTCOME_UNKNOWN',
    });
  } finally {
    release();
    await executing;
  }
});

test('cancellation intent cannot admit a successor until confirmed closeout', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-command-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let close!: () => void;
  const stopped = new Promise<void>((resolve) => (close = resolve));
  const broker = new NodeLinkCommands(root, {
    authorize: () => undefined,
    execute: async (input, signal) => {
      if (input.commandId !== 'test-command') return null;
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      await stopped;
      signal.throwIfAborted();
    },
  });
  const input = command();
  const execution = broker.execute(input);
  await broker.admitted(input);
  await broker.cancel(input);
  try {
    await assert.rejects(broker.execute({ ...input, commandId: 'successor' }), {
      code: 'RESOURCE_BUSY',
    });
  } finally {
    close();
    await execution;
  }
  assert.equal(
    (await broker.execute({ ...input, commandId: 'successor' })).closeoutConfirmed,
    true,
  );
});

test('expired settled receipts reclaim capacity but their keys cannot acquire a new deadline', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let effects = 0;
  const owner = {
    authorize: () => undefined,
    execute: async () => {
      effects++;
      return null;
    },
  };
  const broker = new NodeLinkCommands(root, owner, 6);
  const expiry = Date.now() + 60_000;
  const first = { ...command(), commandId: `nl1:${expiry}:original`, expiresAt: expiry };
  await broker.execute(first);
  t.mock.timers.tick(10 * 60_000);
  for (const id of ['second', 'third', 'fourth', 'fifth'])
    await broker.execute({ ...command(), commandId: id });
  assert.equal(effects, 5);
  const restarted = new NodeLinkCommands(root, owner, 6);
  await assert.rejects(restarted.execute(first), { code: 'COMMAND_EXPIRED' });
  await assert.rejects(restarted.execute({ ...first, expiresAt: Date.now() + 60_000 }), {
    code: 'INVALID_PARAMS',
  });
  assert.equal(effects, 5);
});

test('post-admission refusal settles as failed without leaving an unknown resource', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-admission-refusal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let admissionChecks = 0;
  let effects = 0;
  const broker = new NodeLinkCommands(root, {
    authorize: () => {
      if (++admissionChecks === 2)
        throw new NodeLinkFailure('STALE_AUTHORITY', 'Lease changed during admission');
    },
    execute: async () => {
      effects++;
      return null;
    },
  });
  const first = command();
  const receipt = await broker.execute(first);
  assert.equal(receipt.state, 'failed');
  assert.equal(receipt.closeoutConfirmed, true);
  assert.equal(effects, 0);
  assert.equal((await broker.execute({ ...first, commandId: 'successor' })).state, 'completed');
  assert.equal(effects, 1);
});

test('boot recovery journals interrupted admission as failed unknown and releases only its fence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-boot-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let effects = 0;
  const executor = {
    authorize: () => undefined,
    execute: async () => {
      effects++;
      return null;
    },
  };
  const broker = new NodeLinkCommands(root, executor);
  const original = command();
  await broker.execute(original);
  const { createHash } = await import('node:crypto');
  const { readFile, writeFile } = await import('node:fs/promises');
  const file = path.join(
    root,
    createHash('sha256').update(original.commandId).digest('hex') + '.json',
  );
  const interrupted = {
    ...JSON.parse(await readFile(file, 'utf8')),
    state: 'running',
    closeoutConfirmed: false,
  };
  delete interrupted.result;
  delete interrupted.settledAt;
  await writeFile(file, JSON.stringify(interrupted));
  await writeFile(
    path.join(root, 'pending.json'),
    JSON.stringify([
      [original.commandId, JSON.stringify([original.target.nodeId, original.target.resourceId])],
    ]),
  );
  const restarted = new NodeLinkCommands(root, executor);
  await restarted.recoverInterrupted();
  const failed = await restarted.receipt(original);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error?.code, 'OUTCOME_UNKNOWN');
  assert.equal(failed.closeoutConfirmed, false);
  assert.equal((await restarted.execute(original)).error?.code, 'OUTCOME_UNKNOWN');
  assert.equal(effects, 1, 'Reading the original effect never retries it');
  assert.equal(
    (await restarted.execute({ ...original, commandId: 'domain-replay' })).state,
    'completed',
  );
  assert.equal(effects, 2);
});

test('restart between admission publication and index publication still fails unknown and releases the fence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-index-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executor = { authorize: () => undefined, execute: async () => null };
  const first = new NodeLinkCommands(root, executor);
  const input = command();
  await first.execute(input);
  const { createHash } = await import('node:crypto');
  const { readFile, writeFile, unlink } = await import('node:fs/promises');
  const file = path.join(
    root,
    createHash('sha256').update(input.commandId).digest('hex') + '.json',
  );
  const value = {
    ...JSON.parse(await readFile(file, 'utf8')),
    state: 'admitted',
    closeoutConfirmed: false,
  };
  await writeFile(file, JSON.stringify(value));
  await unlink(path.join(root, 'pending.json'));
  const restarted = new NodeLinkCommands(root, executor);
  await restarted.recoverInterrupted();
  assert.equal((await restarted.receipt(input)).error?.code, 'OUTCOME_UNKNOWN');
  assert.equal(
    (await restarted.execute({ ...input, commandId: 'explicit-replay' })).state,
    'completed',
  );
});

for (const indexedOther of [false, true]) {
  test(`boot recovery finds an admitted orphan beside an existing valid ${indexedOther ? 'nonempty' : 'empty'} index`, async (t) => {
    const { createHash } = await import('node:crypto');
    const { readFile, writeFile } = await import('node:fs/promises');
    const root = await mkdtemp(path.join(tmpdir(), 'node-link-stale-valid-index-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const input: NodeLinkCommand = {
      commandId: 'orphan',
      operation: 'fixture.write',
      target: { nodeId: 'fixture', resourceId: 'workspace' },
      expiresAt: Date.now() + 60_000,
      input: {},
      authority: {
        requester: { principalId: 'operator', generation: 1 },
        executor: { principalId: 'node', generation: 0 },
        grantId: 'grant',
        approvalId: 'approval',
        approval: 'framework',
      },
    };
    const executor = { authorize: () => undefined, execute: async () => null };
    const original = new NodeLinkCommands(root, executor);
    await original.execute(input);
    const file = path.join(
      root,
      createHash('sha256').update(input.commandId).digest('hex') + '.json',
    );
    const admitted = {
      ...JSON.parse(await readFile(file, 'utf8')),
      state: 'admitted',
      closeoutConfirmed: false,
    };
    delete admitted.result;
    delete admitted.settledAt;
    await writeFile(file, JSON.stringify(admitted));
    if (indexedOther) {
      await original.execute({ ...input, commandId: 'indexed-other' });
      await writeFile(
        path.join(root, 'pending.json'),
        JSON.stringify([
          ['indexed-other', JSON.stringify([input.target.nodeId, input.target.resourceId])],
        ]),
      );
    }
    assert.equal(
      JSON.parse(await readFile(path.join(root, 'pending.json'), 'utf8')).length,
      indexedOther ? 1 : 0,
    );
    const restarted = new NodeLinkCommands(root, executor);
    await restarted.recoverInterrupted();
    const outcome = await restarted.receipt(input);
    assert.equal(outcome.state, 'failed');
    assert.equal(outcome.error?.code, 'OUTCOME_UNKNOWN');
    assert.equal(outcome.closeoutConfirmed, false);
  });
}

test('at capacity filled with settled confirmed receipts within retention window, evicts oldest down to headroom and admits new command', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-capacity-evict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  let effects = 0;
  const capacity = 8;
  const broker = new NodeLinkCommands(
    root,
    {
      authorize: () => undefined,
      execute: async () => {
        effects += 1;
        return { effect: effects };
      },
    },
    capacity,
  );

  // Execute 8 deadline-bearing commands within retention window; oldest settled first.
  const commands: NodeLinkCommand[] = [];
  for (let i = 0; i < capacity; i += 1) {
    const expiresAt = Date.now() + 10 * 60_000;
    const cmd: NodeLinkCommand = {
      ...command(expiresAt),
      commandId: `nl1:${expiresAt}:settled-${i}`,
    };
    commands.push(cmd);
    const receipt = await broker.execute(cmd);
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.closeoutConfirmed, true);
    t.mock.timers.tick(1_000);
  }
  assert.equal(await receiptFileCount(root), capacity);

  // 9th command hits capacity: evicts oldest 2 settled receipts (down to 75% = 6), then admits -> 7 files.
  const nextExpiry = Date.now() + 10 * 60_000;
  const ninth: NodeLinkCommand = {
    ...command(nextExpiry),
    commandId: `nl1:${nextExpiry}:ninth`,
  };
  const ninthReceipt = await broker.execute(ninth);
  assert.equal(ninthReceipt.state, 'completed');
  assert.equal(ninthReceipt.closeoutConfirmed, true);
  assert.equal(effects, 9);
  assert.equal(await receiptFileCount(root), 7);

  // Oldest 2 were evicted; newest 6 + 9th are preserved.
  await assert.rejects(broker.receipt(commands[0]!), { code: 'RECEIPT_UNKNOWN' });
  await assert.rejects(broker.receipt(commands[1]!), { code: 'RECEIPT_UNKNOWN' });
  for (let i = 2; i < capacity; i += 1) {
    assert.equal((await broker.receipt(commands[i]!)).state, 'completed');
  }
  assert.equal((await broker.receipt(ninth)).state, 'completed');

  // 10th command admits cleanly within restored headroom without further eviction (7 -> 8).
  const tenthExpiry = Date.now() + 10 * 60_000;
  const tenth: NodeLinkCommand = {
    ...command(tenthExpiry),
    commandId: `nl1:${tenthExpiry}:tenth`,
  };
  assert.equal((await broker.execute(tenth)).state, 'completed');
  assert.equal(await receiptFileCount(root), 8);
  assert.equal((await broker.receipt(commands[2]!)).state, 'completed');
});

test('capacity eviction prioritizes expired-deadline settled receipts before unexpired ones and cleans stale pending index entries', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-capacity-expired-first-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const now = Date.now();
  const expiredDeadline = now - 30_000; // expired, but still inside 5m retention window
  const futureDeadline = now + 10 * 60_000;

  const expiredId = `nl1:${expiredDeadline}:expired-but-recent`;
  const oldestUnexpiredId = `nl1:${futureDeadline}:unexpired-oldest`;
  const newerUnexpiredId = `nl1:${futureDeadline}:unexpired-newer`;

  await writeFile(
    receiptFile(root, expiredId),
    JSON.stringify(
      makeStoredReceipt({
        commandId: expiredId,
        expiresAt: expiredDeadline,
        settledAt: now - 1_000, // newer settledAt than unexpired-oldest, yet expired!
      }),
    ),
  );
  await writeFile(
    receiptFile(root, oldestUnexpiredId),
    JSON.stringify(
      makeStoredReceipt({
        commandId: oldestUnexpiredId,
        expiresAt: futureDeadline,
        settledAt: now - 50_000,
      }),
    ),
  );
  await writeFile(
    receiptFile(root, newerUnexpiredId),
    JSON.stringify(
      makeStoredReceipt({
        commandId: newerUnexpiredId,
        expiresAt: futureDeadline,
        settledAt: now - 20_000,
      }),
    ),
  );
  // Simulate a stale pending.json entry for the already-settled expired receipt.
  await writeFile(
    path.join(root, 'pending.json'),
    JSON.stringify([[expiredId, JSON.stringify(['fixture', 'other-resource'])]]),
  );

  // capacity = 3 -> target = min(floor(2.25), 2) = 2 -> evicts exactly 1 receipt (the expired one first).
  const broker = new NodeLinkCommands(
    root,
    { authorize: () => undefined, execute: async () => ({ ok: true }) },
    3,
  );
  const incomingExpiry = now + 10 * 60_000;
  const incoming: NodeLinkCommand = {
    ...command(incomingExpiry),
    commandId: `nl1:${incomingExpiry}:incoming`,
    target: { nodeId: 'fixture', resourceId: 'fresh-resource' },
  };
  assert.equal((await broker.execute(incoming)).state, 'completed');

  await assert.rejects(readFile(receiptFile(root, expiredId)), { code: 'ENOENT' });
  await readFile(receiptFile(root, oldestUnexpiredId));
  await readFile(receiptFile(root, newerUnexpiredId));
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'pending.json'), 'utf8')), []);
});

test('at capacity filled with uncertain, unconfirmed, active, or custom-deadline receipts never evicts and throws CAPACITY', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-capacity-fail-closed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.now();
  const futureExpiry = now + 10 * 60_000;
  const pastExpiry = now - 24 * 60 * 60_000;

  let releaseActive!: () => void;
  const activeBlocked = new Promise<void>((resolve) => (releaseActive = resolve));
  let rejectedCalls = 0;
  const broker = new NodeLinkCommands(
    root,
    {
      authorize: () => undefined,
      execute: async (cmd) => {
        if (cmd.commandId.includes(':active-in-flight')) {
          await activeBlocked;
          return { active: true };
        }
        rejectedCalls += 1;
        return { shouldNotRun: true };
      },
    },
    6,
  );

  // 1) Active in-flight deadline-bearing command on its own resource.
  const activeCmd: NodeLinkCommand = {
    ...command(futureExpiry),
    commandId: `nl1:${futureExpiry}:active-in-flight`,
    target: { nodeId: 'fixture', resourceId: 'active-res' },
  };
  const activeExecution = broker.execute(activeCmd);
  await broker.admitted(activeCmd);

  // 2..6) Five non-evictable receipts on disk:
  //   - state: 'unknown', closeoutConfirmed: false
  //   - state: 'failed' (OUTCOME_UNKNOWN), closeoutConfirmed: false
  //   - state: 'running', closeoutConfirmed: false (non-terminal)
  //   - custom non-deadline settled key
  //   - deadline-mismatched settled key
  const nonEvictable: NodeLinkReceipt[] = [
    makeStoredReceipt({
      commandId: `nl1:${pastExpiry}:uncertain-unknown`,
      expiresAt: pastExpiry,
      state: 'unknown',
      closeoutConfirmed: false,
      settledAt: pastExpiry,
      target: { nodeId: 'fixture', resourceId: 'res-1' },
    }),
    makeStoredReceipt({
      commandId: `nl1:${pastExpiry}:uncertain-failed`,
      expiresAt: pastExpiry,
      state: 'failed',
      closeoutConfirmed: false,
      settledAt: pastExpiry,
      error: { code: 'OUTCOME_UNKNOWN', message: 'unconfirmed' },
      target: { nodeId: 'fixture', resourceId: 'res-2' },
    }),
    makeStoredReceipt({
      commandId: `nl1:${pastExpiry}:non-terminal-running`,
      expiresAt: pastExpiry,
      state: 'running',
      closeoutConfirmed: false,
      settledAt: undefined,
      target: { nodeId: 'fixture', resourceId: 'res-3' },
    }),
    makeStoredReceipt({
      commandId: 'custom-non-deadline-key',
      expiresAt: pastExpiry,
      state: 'completed',
      closeoutConfirmed: true,
      settledAt: pastExpiry,
      target: { nodeId: 'fixture', resourceId: 'res-4' },
    }),
    makeStoredReceipt({
      commandId: `nl1:${pastExpiry}:deadline-mismatch`,
      expiresAt: futureExpiry,
      state: 'completed',
      closeoutConfirmed: true,
      settledAt: pastExpiry,
      target: { nodeId: 'fixture', resourceId: 'res-5' },
    }),
  ];
  for (const rec of nonEvictable) {
    await writeFile(receiptFile(root, rec.commandId), JSON.stringify(rec));
  }
  assert.equal(await receiptFileCount(root), 6);

  try {
    const blockedCmd: NodeLinkCommand = {
      ...command(futureExpiry),
      commandId: `nl1:${futureExpiry}:must-reject`,
      target: { nodeId: 'fixture', resourceId: 'fresh-res' },
    };
    await assert.rejects(
      broker.execute(blockedCmd),
      (error: unknown) =>
        error instanceof NodeLinkFailure &&
        error.code === 'CAPACITY' &&
        error.message === 'Receipt capacity reached; uncertain keys are never evicted.' &&
        error.details?.admitted === false,
    );
    assert.equal(rejectedCalls, 0);
    assert.equal(await receiptFileCount(root), 6);
    for (const rec of nonEvictable) {
      await readFile(receiptFile(root, rec.commandId));
    }
  } finally {
    releaseActive();
    await activeExecution;
  }
});

test('mixed capacity evicts only oldest settled confirmed receipts and preserves every unconfirmed, active, and custom receipt', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-capacity-mixed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const now = Date.now();
  const futureExpiry = now + 10 * 60_000;
  const pastExpiry = now - 60 * 60_000;

  let releaseActive!: () => void;
  const activeBlocked = new Promise<void>((resolve) => (releaseActive = resolve));
  const broker = new NodeLinkCommands(
    root,
    {
      authorize: () => undefined,
      execute: async (cmd) => {
        if (cmd.commandId.includes(':active-mixed')) {
          await activeBlocked;
          return { active: true };
        }
        return { ok: true };
      },
    },
    8,
  );

  // 1 active command on its own resource.
  const activeCmd: NodeLinkCommand = {
    ...command(futureExpiry),
    commandId: `nl1:${futureExpiry}:active-mixed`,
    target: { nodeId: 'fixture', resourceId: 'active-res' },
  };
  const activeExecution = broker.execute(activeCmd);
  await broker.admitted(activeCmd);

  // 4 protected receipts (3 unconfirmed/uncertain + 1 custom key).
  const preservedIds = [
    `nl1:${pastExpiry}:unconfirmed-failed`,
    `nl1:${pastExpiry}:unconfirmed-unknown`,
    `nl1:${pastExpiry}:non-terminal-admitted`,
    'custom-pinned-settled',
  ];
  const protectedReceipts: NodeLinkReceipt[] = [
    makeStoredReceipt({
      commandId: preservedIds[0]!,
      expiresAt: pastExpiry,
      state: 'failed',
      closeoutConfirmed: false,
      settledAt: pastExpiry,
      error: { code: 'OUTCOME_UNKNOWN', message: 'unconfirmed' },
      target: { nodeId: 'fixture', resourceId: 'p1' },
    }),
    makeStoredReceipt({
      commandId: preservedIds[1]!,
      expiresAt: pastExpiry,
      state: 'unknown',
      closeoutConfirmed: false,
      settledAt: pastExpiry,
      target: { nodeId: 'fixture', resourceId: 'p2' },
    }),
    makeStoredReceipt({
      commandId: preservedIds[2]!,
      expiresAt: pastExpiry,
      state: 'admitted',
      closeoutConfirmed: false,
      settledAt: undefined,
      target: { nodeId: 'fixture', resourceId: 'p3' },
    }),
    makeStoredReceipt({
      commandId: preservedIds[3]!,
      expiresAt: pastExpiry,
      state: 'completed',
      closeoutConfirmed: true,
      settledAt: pastExpiry,
      target: { nodeId: 'fixture', resourceId: 'p4' },
    }),
  ];
  for (const rec of protectedReceipts) {
    await writeFile(receiptFile(root, rec.commandId), JSON.stringify(rec));
  }

  // 3 evictable settled+confirmed deadline-bearing receipts (oldest to newest).
  const settledIds = [
    `nl1:${futureExpiry}:settled-oldest`,
    `nl1:${futureExpiry}:settled-middle`,
    `nl1:${futureExpiry}:settled-newest`,
  ];
  for (const [idx, id] of settledIds.entries()) {
    await writeFile(
      receiptFile(root, id),
      JSON.stringify(
        makeStoredReceipt({
          commandId: id,
          expiresAt: futureExpiry,
          settledAt: now - (30_000 - idx * 10_000),
          target: { nodeId: 'fixture', resourceId: `s-${idx}` },
        }),
      ),
    );
  }
  assert.equal(await receiptFileCount(root), 8);

  try {
    // Admission at 8/8 evicts down to target 6 -> removes ONLY the 2 oldest settled receipts.
    const admittedCmd: NodeLinkCommand = {
      ...command(futureExpiry),
      commandId: `nl1:${futureExpiry}:admitted-mixed`,
      target: { nodeId: 'fixture', resourceId: 'fresh-mixed' },
    };
    assert.equal((await broker.execute(admittedCmd)).state, 'completed');
    assert.equal(await receiptFileCount(root), 7);

    // 2 oldest settled receipts evicted; newest settled receipt preserved.
    await assert.rejects(readFile(receiptFile(root, settledIds[0]!)), { code: 'ENOENT' });
    await assert.rejects(readFile(receiptFile(root, settledIds[1]!)), { code: 'ENOENT' });
    await readFile(receiptFile(root, settledIds[2]!));

    // Every unconfirmed, custom, and active receipt is preserved.
    for (const id of preservedIds) {
      await readFile(receiptFile(root, id));
    }
    await readFile(receiptFile(root, activeCmd.commandId));
  } finally {
    releaseActive();
    await activeExecution;
  }
});

test('running transition skips rewriting pending.json when the pending entry is unchanged', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'node-link-pending-dedup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pendingPath = path.join(root, 'pending.json');
  let authorizeCalls = 0;
  let admittedIno: bigint | undefined;
  let runningIno: bigint | undefined;
  const broker = new NodeLinkCommands(root, {
    authorize: async () => {
      authorizeCalls += 1;
      // The second authorize runs right after admission wrote pending.json and before running persists.
      if (authorizeCalls === 2) admittedIno = (await stat(pendingPath, { bigint: true })).ino;
    },
    execute: async () => {
      runningIno = (await stat(pendingPath, { bigint: true })).ino;
      return { ok: true };
    },
  });
  const receipt = await broker.execute(command());
  assert.equal(receipt.state, 'completed');
  assert.notEqual(admittedIno, undefined);
  assert.equal(
    runningIno,
    admittedIno,
    'running transition must not rewrite pending.json when the entry is unchanged',
  );
  const settledIno = (await stat(pendingPath, { bigint: true })).ino;
  assert.notEqual(settledIno, admittedIno, 'terminal closeout must atomically update pending.json');
  assert.deepEqual(JSON.parse(await readFile(pendingPath, 'utf8')), []);
});
