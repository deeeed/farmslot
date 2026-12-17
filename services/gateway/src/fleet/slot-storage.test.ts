import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { WebSocket } from 'ws';

import type { PoolConfig } from '@farmslot/protocol';

import { registerNode, unregisterByWs } from './machine-registry.js';
import {
  acceptNodeStorage,
  bindSlotCheckouts,
  onSlotMountReported,
  onSlotStorageChange,
  publishSlotStorage,
  slotMountConfirmed,
  type SlotStorageChange,
  slotStorageError,
  watchNodeStorage,
} from './slot-storage.js';

const pool = (machine: string, repos: Record<string, string>): PoolConfig =>
  ({
    machine,
    host: `${machine}.invalid`,
    platform: 'cli',
    project: 'proof',
    slots: Object.entries(repos).map(([id, repo]) => ({ id, repo })),
  }) as PoolConfig;

const loss = (repo: string) => ({
  path: repo,
  volume: '/Volumes/disk',
  error: `Storage unavailable: /Volumes/disk is not mounted (${repo})`,
});
const A = '/Volumes/disk/a';
const B = '/Volumes/disk/b';
const pools = [
  pool('far', { 'far-1': A, 'far-2': B, 'far-3': '/srv/c' }),
  pool('near', { 'near-1': A }),
];

test('a remote volume takes its slots away and gives them back, once each', (t) => {
  const warn = mock.method(console, 'warn', () => {});
  const changes: SlotStorageChange[] = [];
  const lines = () => warn.mock.calls.map((call) => String(call.arguments[0]));
  t.after(() => {
    warn.mock.restore();
    bindSlotCheckouts([]);
  });
  bindSlotCheckouts(pools);
  t.after(onSlotStorageChange((change) => changes.push(change)));

  const lost = { unavailable: [loss(A), loss(B)] };
  acceptNodeStorage('far', lost);
  assert.match(slotStorageError('far-1') ?? '', /not mounted/);
  assert.equal(slotStorageError('far-3'), undefined, 'A slot off the volume stays usable');
  assert.equal(
    slotStorageError('near-1'),
    undefined,
    'The same path on another machine is its own',
  );

  // The node repeats its report on every reconnect, and every fleet read publishes.
  acceptNodeStorage('far', lost);
  publishSlotStorage();
  assert.deepEqual(changes, [{ lost: ['far-1', 'far-2'], restored: [] }]);
  assert.deepEqual(lines(), [
    '[storage] far: /Volumes/disk is not mounted; unavailable until it is back: far-1, far-2',
  ]);

  const late: SlotStorageChange[] = [];
  onSlotStorageChange((change) => late.push(change))();
  assert.deepEqual(late, [{ lost: ['far-1', 'far-2'], restored: [] }]);

  acceptNodeStorage('far', { unavailable: [] });
  assert.equal(slotStorageError('far-1'), undefined);
  assert.deepEqual(changes.slice(1), [{ lost: [], restored: ['far-1', 'far-2'] }]);
  assert.equal(
    lines().at(-1),
    '[storage] far: /Volumes/disk is mounted again; available: far-1, far-2',
  );
  assert.equal(lines().length, 2);
});

test('a slot moved off the lost volume is usable at once', (t) => {
  const warn = mock.method(console, 'warn', () => {});
  t.after(() => {
    warn.mock.restore();
    bindSlotCheckouts([]);
  });
  bindSlotCheckouts(pools);
  acceptNodeStorage('far', { unavailable: [loss(A)] });
  assert.ok(slotStorageError('far-1'));
  bindSlotCheckouts([pool('far', { 'far-1': '/srv/a' })]);
  assert.equal(slotStorageError('far-1'), undefined);
});

test('a node that cannot report volumes ends the loss its predecessor reported, unconfirmed', async (t) => {
  const warn = mock.method(console, 'warn', () => {});
  const changes: SlotStorageChange[] = [];
  const older: WebSocket = Object.create(WebSocket.prototype);
  t.after(() => {
    warn.mock.restore();
    unregisterByWs(older);
    bindSlotCheckouts([]);
  });
  bindSlotCheckouts(pools);
  t.after(onSlotStorageChange((change) => changes.push(change)));
  acceptNodeStorage('far', { unavailable: [loss(A)] });

  await watchNodeStorage('far');
  assert.ok(slotStorageError('far-1'), 'The last report stands while no node is connected');

  registerNode('far', 1, older);
  await watchNodeStorage('far');
  assert.equal(slotStorageError('far-1'), undefined);
  // Back in use, but nothing confirmed the volume is mounted: not announced as a remount.
  assert.deepEqual(changes, [
    { lost: ['far-1'], restored: [] },
    { lost: [], restored: [], unreported: ['far-1'] },
  ]);
  const lines = warn.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines.filter((line) => line.includes('is mounted again')).length, 0);
  assert.equal(
    lines.at(-1),
    '[storage] far: its node does not report volumes; last report dropped',
  );

  assert.equal(slotMountConfirmed('far-1'), false, 'an older node confirms no mount');

  // A node that reports volumes again confirms it, without announcing a remount it never saw.
  const mounted: string[][] = [];
  t.after(onSlotMountReported((slotIds) => mounted.push(slotIds)));
  acceptNodeStorage('far', { unavailable: [loss(B)] });
  assert.equal(slotMountConfirmed('far-1'), true);
  assert.equal(slotMountConfirmed('far-2'), false);
  assert.deepEqual(mounted, [['far-1', 'far-3']]);
});
