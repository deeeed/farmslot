import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';

import { isLocalForHostname } from '@farmslot/slot-config';

import { farmslotDirForSlot } from '../fleet/farm-paths.js';
import { getMachineHealth, updateMachineMetrics } from '../fleet/node-health.js';

import { executionNodeMatchesSlotForHostname } from './locality.js';

test('isLocalForHostname recognizes macOS .local OS hostnames matching short machine and .local host', () => {
  assert.equal(isLocalForHostname('macpro.local', 'macpro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('macpro', 'macpro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('macpro.tail73dab7.ts.net', 'macpro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('MACPRO.LOCAL', 'MacPro', 'macpro.local'), true);
  assert.equal(isLocalForHostname('mini.local', 'mini', 'macpro.local'), false);
  assert.equal(isLocalForHostname('macwork.local', 'macwork', 'macpro.local'), false);
});

test('isLocalForHostname does not treat a bare SSH host alias as local when machine differs', () => {
  assert.equal(isLocalForHostname('builder', 'worker', 'builder.local'), false);
  assert.equal(isLocalForHostname('builder', 'worker', 'builder'), false);
  assert.equal(isLocalForHostname('builder.local', 'builder', 'builder'), true);
  assert.equal(isLocalForHostname('localhost', 'anything', 'macpro.local'), true);
  assert.equal(isLocalForHostname('127.0.0.1', 'anything', 'macpro.local'), true);
  assert.equal(isLocalForHostname('203.0.113.77', 'remote-node', 'macpro.local'), false);
  assert.equal(isLocalForHostname('', '', ''), false);
});

test('executionNodeMatchesSlotForHostname accepts pre-upgrade .local bindings only for matching local machines', () => {
  const localSlot = { host: 'macpro.local', machine: 'macpro' };
  assert.equal(executionNodeMatchesSlotForHostname(localSlot, 'local', 'macpro.local'), true);
  assert.equal(executionNodeMatchesSlotForHostname(localSlot, 'macpro', 'macpro.local'), true);
  assert.equal(executionNodeMatchesSlotForHostname(localSlot, 'mini', 'macpro.local'), false);

  // A local pool with an alias machine ID whose host matches `macpro.local` preserves its saved route.
  const aliasedLocalSlot = { host: 'macpro.local', machine: 'build-farm' };
  assert.equal(
    executionNodeMatchesSlotForHostname(aliasedLocalSlot, 'build-farm', 'macpro.local'),
    true,
  );
  assert.equal(
    executionNodeMatchesSlotForHostname(aliasedLocalSlot, 'local', 'macpro.local'),
    true,
  );
  assert.equal(
    executionNodeMatchesSlotForHostname(aliasedLocalSlot, 'other-node', 'macpro.local'),
    false,
  );

  // Moving a remote machine to localhost must NOT reuse its old remote node binding.
  const movedToLoopback = { host: 'localhost', machine: 'worker-a' };
  assert.equal(
    executionNodeMatchesSlotForHostname(movedToLoopback, 'worker-a', 'macpro.local'),
    false,
  );
  assert.equal(executionNodeMatchesSlotForHostname(movedToLoopback, 'local', 'macpro.local'), true);

  // Non-.local OS hostnames never had the macOS `.local` mismatch.
  assert.equal(executionNodeMatchesSlotForHostname(localSlot, 'macpro', 'macpro'), false);
  assert.equal(executionNodeMatchesSlotForHostname(localSlot, 'local', 'macpro'), true);

  // Remote slots only accept their own machine ID.
  const remoteSlot = { host: 'mini.local', machine: 'mini' };
  assert.equal(executionNodeMatchesSlotForHostname(remoteSlot, 'mini', 'macpro.local'), true);
  assert.equal(executionNodeMatchesSlotForHostname(remoteSlot, 'local', 'macpro.local'), false);
  assert.equal(executionNodeMatchesSlotForHostname(remoteSlot, 'macpro', 'macpro.local'), false);
});

test('farmslotDirForSlot keeps bare SSH host aliases non-local when machine differs', (t) => {
  const localShort = os
    .hostname()
    .replace(/\.local$/, '')
    .toLowerCase();
  if (localShort === 'localhost' || localShort === '127.0.0.1') {
    t.skip('host OS hostname is loopback');
    return;
  }
  const remoteDir = farmslotDirForSlot({
    host: localShort,
    machine: 'distinct-remote-worker',
    machineEnv: { FARMSLOT_HOME: '/remote/farmslot-home' },
  });
  assert.notEqual(remoteDir, process.cwd());
  assert.match(remoteDir, /farmslot-node/);
});

test('updateMachineMetrics assigns gateway cpuCores only to the exact local machine ID', () => {
  const localId = os.hostname().replace(/\.local$/, '');
  const suffixedRemoteId = `${localId}.local`;
  const sample = {
    cpuPercent: 12,
    memoryPercent: 40,
    memoryUsedGb: 8,
    memoryTotalGb: 32,
    diskPercent: 30,
    diskFreeGb: 200,
    loadAvg1: 1.5,
    loadAvg5: 1.2,
    uptimeSeconds: 1000,
    collectedAt: new Date().toISOString(),
  };

  updateMachineMetrics(localId, sample);
  assert.equal(getMachineHealth(localId)?.capacity?.cpuCores, os.cpus().length);

  updateMachineMetrics(suffixedRemoteId, sample);
  assert.equal(getMachineHealth(suffixedRemoteId)?.capacity?.cpuCores, 0);
});
