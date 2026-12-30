import assert from 'node:assert/strict';
import test from 'node:test';

import type { SlotStatus } from '@farmslot/protocol';

import type { SlotVars } from '../../core/index.js';
import {
  nodeLinkOffline,
  NodeRequestNotAcceptedError,
  NodeRpcTimeoutError,
  NodeTransportUnavailableError,
} from '../../fleet/node-transport-errors.js';

import { nodeProbeFailureDetail, slotCheckResult } from './check-result.js';

const slotVars: SlotVars = {
  slotId: 'mobile-fixture',
  machine: 'fixture',
  platform: 'ios',
  host: 'localhost',
  sshUser: 'test',
  osType: 'darwin',
  claudePath: '',
  codexPath: '',
  opencodePath: '',
  cursorPath: '',
  grokPath: '',
  dispatchCmd: '',
  recycleCmd: '',
  repo: '/fixture',
  session: 'mobile-fixture',
  slotMode: 'dispatch',
  slotEnabled: true,
  sshTarget: '',
  remoteRepo: '/fixture',
  projectName: 'fixture',
  resourceVars: {},
};

const cachedReady: SlotStatus = {
  slot: 'mobile-fixture',
  machine: 'fixture',
  platform: 'ios',
  project: 'fixture',
  health: { ssh: 'OK', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
  branch: 'main',
  agent: 'idle',
  enabled: true,
  dispatchable: true,
  lifecycle: 'ready',
  phase: null,
  warm: true,
  taskId: null,
  taskFile: null,
  dispatchedAt: null,
  completedAt: null,
  runner: null,
  model: null,
  deviceName: null,
  taskPhase: null,
  taskStepProgress: null,
};

test('a failing live devserver probe overrides a cached OK, dispatchable slot', () => {
  const { ready, failures, result } = slotCheckResult(
    slotVars,
    [
      { name: 'node-link', status: 'pass', detail: 'LOCAL' },
      { name: 'device', status: 'pass', detail: 'Simulator booted' },
      { name: 'devserver', status: 'fail', detail: 'DevServer not running' },
      { name: 'health', status: 'pass', detail: 'Health - Wallet' },
    ],
    cachedReady,
  );
  assert.equal(ready, false);
  assert.equal(failures, 1);
  assert.equal(result.slot.dispatchable, false);
  assert.equal(result.slot.health.devserver, 'FAIL');
  assert.deepEqual(
    { ssh: result.slot.health.ssh, device: result.slot.health.device, cdp: result.slot.health.cdp },
    { ssh: 'OK', device: 'sim:OK', cdp: 'Wallet' },
  );
  assert.equal(cachedReady.health.devserver, 'OK', 'the cached snapshot is not mutated');
});

test('failing device and health probes mark their cached fields', () => {
  const { result } = slotCheckResult(
    slotVars,
    [
      { name: 'device', status: 'fail', detail: 'Simulator not booted' },
      { name: 'health', status: 'fail', detail: 'Health not ready' },
    ],
    cachedReady,
  );
  assert.equal(result.slot.health.device, 'FAIL');
  assert.equal(result.slot.health.cdp, 'FAIL');
  assert.equal(result.slot.dispatchable, false);
});

test('an offline node marks the health field released clients read', () => {
  const { result } = slotCheckResult(
    slotVars,
    [{ name: 'node-link', status: 'fail', detail: 'Node offline' }],
    cachedReady,
  );
  assert.equal(result.slot.health.ssh, 'FAIL');
  assert.equal(result.slot.dispatchable, false);
});

test('only a node without a connection is reported offline', () => {
  const detail = (error: unknown) => nodeProbeFailureDetail('m', error);
  assert.match(detail(nodeLinkOffline('m', false)), /^Node offline: Node m is offline/u);
  assert.match(detail(nodeLinkOffline('m', true)), /^Node offline: /u);
  for (const error of [
    new NodeRpcTimeoutError('m', 5_000),
    new NodeRequestNotAcceptedError('m', 'draining'),
    new NodeTransportUnavailableError('m', 'connection-replaced', 'replaced'),
    new Error('refused'),
  ])
    assert.equal(detail(error), `Node check failed on m: ${error.message}`);
});

test('a warning alone keeps cached health but is not dispatchable', () => {
  const { ready, warnings, result } = slotCheckResult(
    slotVars,
    [{ name: 'cleanup', status: 'warn', detail: 'Stale files' }],
    cachedReady,
  );
  assert.equal(ready, false);
  assert.equal(warnings, 1);
  assert.deepEqual(result.slot.health, cachedReady.health);
  assert.equal(result.slot.dispatchable, false);
  assert.deepEqual(result.checks, [{ name: 'cleanup', status: 'fail', detail: 'Stale files' }]);
});

test('all live probes passing keeps a cached dispatchable slot dispatchable', () => {
  const { ready, result } = slotCheckResult(
    slotVars,
    [{ name: 'devserver', status: 'pass', detail: 'DevServer running' }],
    cachedReady,
  );
  assert.equal(ready, true);
  assert.equal(result.slot.dispatchable, true);
  assert.equal(result.slot.health.devserver, 'OK');
});

test('an uncached slot reports unknown health and is not dispatchable', () => {
  const { result } = slotCheckResult(slotVars, [], undefined);
  assert.equal(result.slot.slot, 'mobile-fixture');
  assert.equal(result.slot.health.devserver, '-');
  assert.equal(result.slot.dispatchable, false);
});
