import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  type DeterministicChecklistCheck,
  NodeLinkFailure,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'gate-read-'));
Object.assign(process.env, {
  FARMSLOT_HOME: root,
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
after(() => rm(root, { recursive: true, force: true }));
await import('../runtime/mock-pty.test-support.js');
const { DeterministicGateBlockedError } = await import('../tasks/worker-terminal-contract.js');
const { readDeterministicGateChecks, heldGateCheckout } =
  await import('./deterministic-gate-read.js');
const { createRun, updateRun } = await import('../runs/store.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');

const NO_WAIT = [0, 0, 0];
const held = async () => 'node:/repo';

const nodeChanged = () =>
  new NodeLinkFailure('STALE_AUTHORITY', 'Workspace or enrolled node changed before execution.');
const ownerOpen = () =>
  new NodeLinkFailure('RESOURCE_BUSY', 'The original resource owner has not confirmed closeout.', {
    admitted: false,
  });

function reader(...outcomes: Array<Error | DeterministicChecklistCheck[]>) {
  const state = {
    calls: 0,
    read: async () => {
      const outcome = outcomes[Math.min(state.calls, outcomes.length - 1)]!;
      state.calls += 1;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
  return state;
}

test('a node change or unconfirmed closeout is read again until the checks answer', async () => {
  // A receipt that carries the refusal has no `admitted` mark; a wrapped one keeps its cause.
  const unmarked = new NodeLinkFailure('RESOURCE_BUSY', ownerOpen().message);
  const wrapped = new Error('checker unavailable', { cause: nodeChanged() });
  for (const errors of [[nodeChanged()], [ownerOpen(), nodeChanged()], [unmarked, wrapped]]) {
    const source = reader(...errors, []);
    assert.deepEqual(await readDeterministicGateChecks(source.read, held, NO_WAIT), {
      checks: [],
      reasons: [],
    });
    assert.equal(source.calls, errors.length + 1);
  }
});

test('a refusal that outlasts the bounded retries holds with its own words', async () => {
  for (const error of [nodeChanged(), ownerOpen()]) {
    const source = reader(error);
    const { checks, reasons } = await readDeterministicGateChecks(source.read, held, NO_WAIT);
    assert.equal(source.calls, NO_WAIT.length + 1);
    assert.equal(checks, undefined);
    assert.deepEqual(reasons, [
      {
        code: 'deterministic-not-passed',
        prerequisite: 'deterministic',
        message: `The declared deterministic checks could not be read: ${error.message}`,
        actionId: 'hold',
      },
    ]);
  }
});

test('an untyped failure holds at once with its message', async () => {
  // The same words without the typed code are not a link refusal.
  const source = reader(new Error(nodeChanged().message));
  const { reasons } = await readDeterministicGateChecks(source.read, held, NO_WAIT);
  assert.equal(source.calls, 1);
  assert.match(reasons[0]!.message, /could not be read: Workspace or enrolled node changed/);
});

test('a refused receipt is never retried and keeps its exact reasons', async () => {
  const owed: RunGatePrerequisiteReason[] = ['missing', 'stale', 'failed'].map((status) => ({
    code: `deterministic-${status}`,
    prerequisite: 'deterministic',
    reference: 'ci.local_check',
    message: `CHECKLIST.md step 4 (ci.local_check) is ${status}.`,
    actionId: 'hold',
  }));
  const named = new DeterministicGateBlockedError('Deterministic CI gate blocked', owed);
  // A transient cause must not turn a judged receipt back into a retry.
  named.cause = nodeChanged();
  const source = reader(named);
  assert.deepEqual((await readDeterministicGateChecks(source.read, held, NO_WAIT)).reasons, owed);
  assert.equal(source.calls, 1);

  const unnamed = reader(new DeterministicGateBlockedError('Deterministic CI gate blocked', []));
  const { reasons } = await readDeterministicGateChecks(unnamed.read, held, NO_WAIT);
  assert.equal(unnamed.calls, 1);
  assert.deepEqual(
    reasons.map(({ message }) => message),
    ['A declared deterministic check has no current passing receipt.'],
  );
});

test('no retry starts once the first attempts used up the window', async () => {
  const slow = { calls: 0 };
  const { reasons } = await readDeterministicGateChecks(
    async () => {
      slow.calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw ownerOpen();
    },
    held,
    NO_WAIT,
    20,
  );
  assert.equal(slow.calls, 1);
  assert.match(reasons[0]!.message, /has not confirmed closeout/);
});

test('no retry starts once checking the checkout used up the window', async () => {
  const source = reader(nodeChanged(), []);
  let lookups = 0;
  const slowLookup = async () => {
    lookups += 1;
    if (lookups > 1) await new Promise((resolve) => setTimeout(resolve, 60));
    return 'node:/repo';
  };
  await readDeterministicGateChecks(source.read, slowLookup, NO_WAIT, 40);
  assert.equal(lookups, 2, 'the first refusal came inside the window');
  assert.equal(source.calls, 1);
});

test('a checkout the run lost or that moved is not read again, so its checks stay owed', async () => {
  // Another checkout has no contract for this run: reading it would report no checks.
  for (const [before, after] of [
    ['node:/repo', null],
    ['node:/repo', 'node:/other'],
    [null, null],
  ]) {
    const source = reader(nodeChanged(), []);
    const seen = [before, after];
    const { checks, reasons } = await readDeterministicGateChecks(
      source.read,
      async () => seen.shift() ?? null,
      NO_WAIT,
    );
    assert.equal(source.calls, 1, `${before} -> ${after}`);
    assert.equal(checks, undefined);
    assert.match(reasons[0]!.message, /Workspace or enrolled node changed/);
  }
});

test('a repeat that read a checkout which moved meanwhile does not count', async () => {
  const source = reader(nodeChanged(), []);
  const seen = ['node:/repo', 'node:/repo', 'node:/other'];
  const { checks, reasons } = await readDeterministicGateChecks(
    source.read,
    async () => seen.shift() ?? null,
    NO_WAIT,
  );
  assert.equal(source.calls, 2);
  assert.equal(checks, undefined);
  assert.match(reasons[0]!.message, /Workspace or enrolled node changed/);
});

test('a checkout lookup that fails holds the gate instead of aborting it', async () => {
  for (const failing of [1, 2, 3]) {
    let lookups = 0;
    const { reasons } = await readDeterministicGateChecks(
      reader(nodeChanged(), []).read,
      async () => {
        lookups += 1;
        if (lookups === failing) throw new Error('Pool directory not found');
        return 'node:/repo';
      },
      NO_WAIT,
    );
    assert.match(reasons[0]!.message, /could not be read: Pool directory not found/);
  }
});

test('a run holds its checkout only while it owns the unreleased slot in one generation', async (t) => {
  const seed = (row: Record<string, unknown>) =>
    writeFile(
      path.join(root, 'status.json'),
      JSON.stringify({ slots: [{ slot: 'gate-slot', slot_epoch: 1, ...row }] }),
    );
  const pool = (slots: unknown[]) =>
    writeFile(
      path.join(root, 'pool/gate-node.json'),
      JSON.stringify({ machine: 'gate-node', host: 'localhost', platform: 'macos', slots }),
    );
  const slot = (repo: string) => ({ id: 'gate-slot', project: 'example-farm', repo, session: 'g' });
  await mkdir(path.join(root, 'pool'), { recursive: true });
  await pool([slot('/repo/one')]);
  const { id } = createRun({
    project: 'example-farm',
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: 'GATE-READ',
  });
  // Waits for the run's queued writes, which would otherwise race the root's removal.
  t.after(() => deleteTestRunIfPresent(id));
  const run = updateRun(id, { slotId: 'gate-slot' });
  assert.ok(run);
  const owned = { current_run_id: id };
  for (const row of [
    owned,
    // The previous owner's cleanup record is what a RESOURCE_BUSY retry waits out.
    { ...owned, cleanup_run_id: 'previous' },
  ]) {
    await seed(row);
    assert.equal(await heldGateCheckout(run, 0), 'gate-node:/repo/one', JSON.stringify(row));
  }
  for (const row of [
    { ...owned, cleanup_run_id: id },
    // fenceRunSlotCleanup keeps the owner while its teardown runs.
    { ...owned, phase: 'releasing' },
    { ...owned, cleanup_release_token: 'teardown' },
    { current_run_id: 'successor' },
    { current_run_id: null },
  ]) {
    await seed(row);
    assert.equal(await heldGateCheckout(run, 0), null, JSON.stringify(row));
  }
  await seed(owned);
  await pool([slot('/repo/two')]);
  assert.equal(await heldGateCheckout(run, 0), 'gate-node:/repo/two', 'a pool edit moves it');
  await pool([]);
  assert.equal(await heldGateCheckout(run, 0), null, 'the slot left the pool');
  await pool([slot('/repo/one')]);
  assert.equal(await heldGateCheckout({ ...run, slotId: null }, 0), null);
  updateRun(id, { engineState: { generation: 1 } });
  assert.equal(await heldGateCheckout(run, 0), null, 'a replay supersedes this read');
});
