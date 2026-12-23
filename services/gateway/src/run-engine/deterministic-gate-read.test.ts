import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type DeterministicChecklistCheck,
  NodeLinkFailure,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { DeterministicGateBlockedError } from '../tasks/worker-terminal-contract.js';

import {
  DETERMINISTIC_READ_RETRY_DELAYS_MS,
  readDeterministicGateChecks,
} from './deterministic-gate-read.js';

const NO_WAIT = [0, 0, 0];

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
    assert.deepEqual(await readDeterministicGateChecks(source.read, NO_WAIT), {
      checks: [],
      reasons: [],
    });
    assert.equal(source.calls, errors.length + 1);
  }
});

test('a refusal that outlasts the bounded retries holds with its own words', async () => {
  for (const error of [nodeChanged(), ownerOpen()]) {
    const source = reader(error);
    const { checks, reasons } = await readDeterministicGateChecks(source.read, NO_WAIT);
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
  const total = DETERMINISTIC_READ_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
  assert.ok(total <= 5_000, 'a gate refresh RPC waits on these retries');
});

test('an untyped failure holds at once with its message', async () => {
  // The same words without the typed code are not a link refusal.
  const source = reader(new Error(nodeChanged().message));
  const { reasons } = await readDeterministicGateChecks(source.read, NO_WAIT);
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
  assert.deepEqual((await readDeterministicGateChecks(source.read, NO_WAIT)).reasons, owed);
  assert.equal(source.calls, 1);

  const unnamed = reader(new DeterministicGateBlockedError('Deterministic CI gate blocked', []));
  const { reasons } = await readDeterministicGateChecks(unnamed.read, NO_WAIT);
  assert.equal(unnamed.calls, 1);
  assert.deepEqual(
    reasons.map(({ message }) => message),
    ['A declared deterministic check has no current passing receipt.'],
  );
});
