import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { NodeLinkFailure, type NodeLinkUnsettledCommand } from '@farmslot/protocol';

import { slotGuarded, unsettledCommandSlots } from '../core/native-worker-exclusion.js';

import { getNode } from './machine-registry.js';
import { NodeRpcTimeoutError, NodeTransportUnavailableError } from './node-rpc.js';
import { connectSettlingNode, type SettlingNode } from './settling-node.test-support.js';
import {
  type CloseoutDeps,
  closeoutRunCommands,
  slotCloseoutBlocker,
} from './slot-command-closeout.js';

const slot = { slotId: 'closeout-1', machine: 'closeout-node' };
const open: NodeLinkUnsettledCommand = {
  commandId: 'cmd-1',
  operation: 'process.exec',
  runId: 'fb387436-aaaa',
  state: 'running',
};

let connected: SettlingNode | undefined;
afterEach(() => {
  connected?.disconnect();
  connected = undefined;
});

/** Fails the settle request the way a node that never answers, or left, does. */
const failing = (error: Error): CloseoutDeps => ({
  send: async () => {
    throw error;
  },
});

test('a release cancels only its own run, and is held by what will not end', async () => {
  let left = [open];
  connected = connectSettlingNode(slot.machine, () => left);
  assert.equal(
    await closeoutRunCommands(slot, 'run-1'),
    'Node commands on closeout-1 have not closed out: process.exec cmd-1 (running, run fb387436).',
  );
  left = [];
  assert.equal(await closeoutRunCommands(slot, 'run-1'), null);
  assert.deepEqual(connected.asked, [
    { resourceId: 'closeout-1', runId: 'run-1', waitMs: 30_000, cancelAfterMs: 10_000 },
    { resourceId: 'closeout-1', runId: 'run-1', waitMs: 30_000, cancelAfterMs: 10_000 },
  ]);
  assert.equal(slotGuarded(slot.slotId), false, 'the release holds the row itself');
});

test('a slot released without a run cancels nothing', async () => {
  connected = connectSettlingNode(slot.machine, () => [open]);
  assert.equal(await closeoutRunCommands(slot, null), null);
  assert.deepEqual(connected.asked, []);
});

test('an unknown outcome names the way out', async () => {
  connected = connectSettlingNode(slot.machine, () => [{ commandId: 'cmd-2', state: 'unknown' }]);
  assert.match(
    (await closeoutRunCommands(slot, 'run-1')) ?? '',
    /command cmd-2 \(unknown, no run\)\. Restart the node agent/,
  );
});

test('a claim never cancels, and guards the slot until its node settled it', async () => {
  let finish = (_left: NodeLinkUnsettledCommand[]) => {};
  const watching = new Promise<NodeLinkUnsettledCommand[]>((resolve) => (finish = resolve));
  let calls = 0;
  connected = connectSettlingNode(slot.machine, () => (++calls === 1 ? [open] : watching));
  const cleared = new Promise<string>((resolve) => {
    const stop = unsettledCommandSlots.onCleared((slotId) => {
      stop();
      resolve(slotId);
    });
  });
  assert.match((await slotCloseoutBlocker(slot)) ?? '', /cmd-1/);
  assert.equal(slotGuarded(slot.slotId), true, 'selection skips the slot');
  assert.deepEqual(connected.asked, [
    { resourceId: 'closeout-1', waitMs: 15_000 },
    { resourceId: 'closeout-1', waitMs: 60_000 },
  ]);
  finish([]);
  assert.equal(await cleared, 'closeout-1');
  assert.equal(slotGuarded(slot.slotId), false);
});

test('a settled slot is claimable at once and is not watched', async () => {
  connected = connectSettlingNode(slot.machine, () => []);
  assert.equal(await slotCloseoutBlocker(slot), null);
  assert.equal(slotGuarded(slot.slotId), false);
  assert.equal(connected.asked.length, 1);
});

test('a command that stays open is asked about again only after a pause', async () => {
  const answers = [[open], [open], []];
  connected = connectSettlingNode(slot.machine, () => answers.shift() ?? []);
  const pauses: number[] = [];
  const cleared = new Promise<void>((resolve) => {
    const stop = unsettledCommandSlots.onCleared(() => {
      stop();
      resolve();
    });
  });
  await slotCloseoutBlocker(slot, { sleep: async (ms) => void pauses.push(ms) });
  await cleared;
  assert.deepEqual(pauses, [15_000]);
});

test('only a node that confirmed it is settled lets a slot go', async () => {
  assert.equal(await slotCloseoutBlocker(slot), null, 'no node link to ask');
  connected = connectSettlingNode(slot.machine, () => [open]);
  const left = new NodeTransportUnavailableError(slot.machine, 'disconnected', 'gone');
  assert.match((await closeoutRunCommands(slot, 'run-1', failing(left))) ?? '', /closed out: gone/);
  assert.match(
    (await closeoutRunCommands(slot, 'run-1', failing(new NodeRpcTimeoutError(slot.machine, 1)))) ??
      '',
    /did not confirm/,
  );
  await assert.rejects(closeoutRunCommands(slot, 'run-1', failing(new Error('bug'))), /bug/);
  await assert.rejects(
    closeoutRunCommands(slot, 'run-1', { send: async () => ({ unsettled: 'x' }) }),
    /invalid settle result/,
  );
});

test('a node that cannot list its commands is asked by running one, as the next owner would', async () => {
  connected = connectSettlingNode(slot.machine, () => [open]);
  const older = { ...getNode(slot.machine)!, nodeLink: { commands: 1 as const } };
  const busy = new NodeLinkFailure('RESOURCE_BUSY', 'The original owner has not closed out.', {
    admitted: false,
  });
  let probes = 0;
  let refusals = 2;
  const deps: CloseoutDeps = {
    node: () => older,
    sleep: async () => {},
    probe: async () => {
      probes += 1;
      if (refusals-- > 0) throw busy;
    },
  };
  const cleared = new Promise<void>((resolve) => {
    const stop = unsettledCommandSlots.onCleared(() => {
      stop();
      resolve();
    });
  });
  assert.match(
    (await slotCloseoutBlocker(slot, deps)) ?? '',
    /refuses a new owner for closeout-1: .* Update its node agent/,
  );
  assert.equal(slotGuarded(slot.slotId), true);
  await cleared;
  assert.equal(await slotCloseoutBlocker(slot, deps), null);
  assert.equal(probes, 4, 'claim, two watch rounds, claim');
  assert.equal(await closeoutRunCommands(slot, 'run-1', deps), null, 'it cannot cancel for a run');
  assert.equal(probes, 4);
  assert.deepEqual(connected.asked, []);
  await assert.rejects(
    slotCloseoutBlocker(slot, { ...deps, probe: async () => Promise.reject(new Error('bug')) }),
    /bug/,
  );
});
