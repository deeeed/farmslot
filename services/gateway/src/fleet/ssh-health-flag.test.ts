import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { slotRecoveryEligibility, type SlotStatus } from '@farmslot/protocol';

import { slotCheckResult } from '../methods/slot/check-result.js';
import { makeVars } from '../runners/test-fixtures.js';

import { nodeLinkOffline, NodeRpcTimeoutError } from './node-transport-errors.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'ssh-health-flag-'));
after(() => rm(root, { recursive: true, force: true }));
for (const dir of ['pool', 'projects/demo', 'scripts', 'services/gateway', 'home'])
  await mkdir(path.join(root, dir), { recursive: true });
const statusPath = path.join(root, 'status.json');
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_TEST_STATUS_FILE: statusPath,
});
await writeFile(path.join(root, 'CLAUDE.md'), '# Fixture\n');
await writeFile(path.join(root, 'scripts/dev.sh'), 'exit 1\n');
await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
await writeFile(
  path.join(root, 'projects/demo/project.json'),
  JSON.stringify({ name: 'demo', default_branch: 'main' }),
);
await writeFile(
  path.join(root, 'pool/biggy.json'),
  JSON.stringify({
    machine: 'biggy',
    host: 'biggy.local',
    ssh_user: 'operator',
    platform: 'cli',
    project: 'demo',
    node_link: 'on',
    slots: [{ id: 'biggy-mme-1', repo: '/repos/biggy-mme-1', session: 'mme-1' }],
  }),
);
await writeFile(
  statusPath,
  JSON.stringify({
    checked_at: new Date().toISOString(),
    slots: [
      {
        slot: 'biggy-mme-1',
        machine: 'biggy',
        platform: 'cli',
        project: 'demo',
        ssh: 'FAIL',
        dev: '-',
        devserver: '-',
        cdp: '-',
        fixtures: '-',
        branch: 'feat/trial',
        agent: 'idle',
        enabled: true,
        mode: 'dispatch',
        dispatchable: false,
        lifecycle: 'ready',
        phase: null,
        warm: false,
        slot_epoch: 1,
      },
    ],
  }),
);

const { connectedMachineAt, noteHostProbeResult, watchNodeConnectivityOverlay } =
  await import('./live-connectivity.js');
const { registerNode, unregisterByWs } = await import('./machine-registry.js');
const { getCachedFleet, hasStaleOfflineSlots, loadFleetStatus } = await import('./state.js');
const { checkSSHPerMachine } = await import('../methods/fleet.js');

async function openLoopbackSocket(): Promise<{ ws: WebSocket; close: () => Promise<void> }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const connected = once(server, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  const [peer] = await connected;
  assert(peer instanceof WebSocket);
  await once(client, 'open');
  return {
    ws: peer,
    close: async () => {
      client.terminate();
      peer.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('connected node-link machine clears stale FAIL ssh health on fleet reads and recovery eligibility', async (t) => {
  const before = await loadFleetStatus(true);
  const offlineSlot = before.slots.find((s) => s.slot === 'biggy-mme-1');
  assert.ok(offlineSlot);
  assert.equal(offlineSlot.health.ssh, 'FAIL', 'offline node keeps FAIL');
  assert.equal(slotRecoveryEligibility(offlineSlot).detail, 'Node is offline');

  const { ws, close } = await openLoopbackSocket();
  const invalidated: Array<readonly string[]> = [];
  const stopWatch = watchNodeConnectivityOverlay(
    () => before.slots,
    (ids) => invalidated.push(ids),
  );
  registerNode('biggy', 4242, ws);
  t.after(async () => {
    stopWatch();
    unregisterByWs(ws);
    await close();
  });

  const live = getCachedFleet();
  const connectedSlot = live?.slots.find((s) => s.slot === 'biggy-mme-1');
  assert.ok(connectedSlot);
  assert.equal(
    connectedSlot.health.ssh,
    'OK',
    'live connected node must not stick on stale ssh FAIL',
  );
  assert.deepEqual(invalidated, [['biggy-mme-1']], 'connect invalidates cached entities');
  const eligibility = slotRecoveryEligibility({
    ...connectedSlot,
    workspace: {
      epoch: 1,
      currentRunId: null,
      cleanupRunId: null,
      handoffRunId: null,
      branch: 'feat/trial',
      defaultBranch: 'main',
      headSha: 'a'.repeat(40),
      dirtyFingerprint: 'b'.repeat(64),
      recoveryId: null,
      observedAt: new Date().toISOString(),
      localDefaultSha: 'c'.repeat(40),
      defaultFetchedAt: new Date().toISOString(),
      remoteDefaultSha: 'c'.repeat(40),
      remoteObservedAt: new Date().toISOString(),
      behind: 0,
      remoteAdvanced: false,
      publication: 'unpushed',
      dirtyCount: 0,
      unpublishedCount: 1,
    },
  });
  assert.equal(eligibility.allowed, true, eligibility.detail);

  // A fresh probe failure on this same wedged socket must NOT be masked back to OK,
  // and a late 'ok' from an older connection must NOT clear this connection's failure.
  const connAt = connectedMachineAt('biggy');
  assert.ok(connAt);
  noteHostProbeResult('biggy', 'fail', connAt);
  noteHostProbeResult('biggy', 'ok', '2026-01-01T00:00:00.000Z');
  assert.equal(
    getCachedFleet()?.slots.find((s) => s.slot === 'biggy-mme-1')?.health.ssh,
    'FAIL',
    'fresh probe failure on wedged open socket is not masked or cleared by obsolete ok',
  );

  // A fresh probe success for this connection clears the wedged failure.
  noteHostProbeResult('biggy', 'ok', connAt);
  assert.equal(getCachedFleet()?.slots.find((s) => s.slot === 'biggy-mme-1')?.health.ssh, 'OK');

  unregisterByWs(ws);
  const afterDisconnect = getCachedFleet()?.slots.find((s) => s.slot === 'biggy-mme-1');
  assert.equal(afterDisconnect?.health.ssh, 'FAIL', 'disconnect restores underlying FAIL');
  assert.equal(invalidated.length, 4, 'connect, probe fail/ok, and disconnect all invalidate');
});

test('disconnecting a live node flips persisted ssh OK rows to FAIL until reconnect', async (t) => {
  const { ws, close } = await openLoopbackSocket();
  registerNode('biggy-ok', 4243, ws);
  t.after(async () => {
    unregisterByWs(ws);
    await close();
  });
  const okRow: SlotStatus = {
    slot: 'biggy-ok-1',
    machine: 'biggy-ok',
    platform: 'cli',
    project: 'demo',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: 'OK' },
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
  const { applyLiveConnectivityOverlay } = await import('./live-connectivity.js');
  const invalidated: Array<readonly string[]> = [];
  const stop = watchNodeConnectivityOverlay(
    () => [okRow],
    (ids) => invalidated.push(ids),
  );
  t.after(stop);

  unregisterByWs(ws);
  const disconnectedCopy = { ...okRow, health: { ...okRow.health } };
  applyLiveConnectivityOverlay(disconnectedCopy);
  assert.equal(disconnectedCopy.health.ssh, 'FAIL');
  assert.deepEqual(invalidated, [['biggy-ok-1']]);
});

test('slotCheckResult overrides stale cached ssh FAIL when live node-link check passes', () => {
  const vars = makeVars({
    slotId: 'biggy-mme-1',
    machine: 'biggy',
    host: 'biggy.local',
    projectName: 'demo',
  });
  const cached: SlotStatus = {
    slot: 'biggy-mme-1',
    machine: 'biggy',
    platform: 'cli',
    project: 'demo',
    health: { ssh: 'FAIL', device: '-', devserver: 'OK', cdp: 'OK', fixtures: 'OK' },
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
  const { ready, result } = slotCheckResult(
    vars,
    [{ name: 'node-link', status: 'pass', detail: 'Connected via node-link to biggy' }],
    cached,
  );
  assert.equal(ready, true);
  assert.equal(result.slot.health.ssh, 'OK');
});

test('hasStaleOfflineSlots detects persisted FAIL rows for reconnect refresh', async () => {
  await loadFleetStatus(true);
  assert.equal(hasStaleOfflineSlots('biggy'), true);
  assert.equal(hasStaleOfflineSlots('other-host'), false);
});

test('checkSSHPerMachine uses fast ephemeral node-link probe and falls back to control-lane exec on transient error', async () => {
  const pool = {
    machine: 'biggy',
    project: 'demo',
    platform: 'cli',
    os: 'darwin',
    host: 'biggy.local',
    ssh_user: 'operator',
    node_link: 'on' as const,
    slots: [{ id: 'biggy-mme-1', enabled: true, repo: '/repos/biggy-mme-1', session: 'mme-1' }],
  };
  const vars = makeVars({ slotId: 'biggy-mme-1', machine: 'biggy', host: 'biggy.local' });

  // 1. Ephemeral probe succeeds -> no durable shell exec needed, timeout budget forwarded
  const fastCalls: Array<{ cmd: string; lane?: string }> = [];
  const seenTimeouts: Array<number | undefined> = [];
  const okStatus = await checkSSHPerMachine(
    [pool],
    async () => vars,
    async (_v, cmd, opts) => {
      fastCalls.push({ cmd, lane: opts.nodeLinkLane });
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async (_machine, _programs, timeoutMs) => {
      seenTimeouts.push(timeoutMs);
      return { paths: { sh: '/bin/sh' } };
    },
  );
  assert.equal(okStatus.get('biggy.local'), 'ok');
  assert.equal(fastCalls.length, 0, 'fast ephemeral system.which skips durable shell echo');
  assert.deepEqual(seenTimeouts, [5_000]);

  // 2. Transient timeout on ephemeral probe -> falls back to control-lane echo ok
  const fallbackCalls: Array<{ cmd: string; lane?: string }> = [];
  const fallbackStatus = await checkSSHPerMachine(
    [pool],
    async () => vars,
    async (_v, cmd, opts) => {
      fallbackCalls.push({ cmd, lane: opts.nodeLinkLane });
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async () => {
      throw new NodeRpcTimeoutError('biggy', 5_000);
    },
  );
  assert.equal(fallbackStatus.get('biggy.local'), 'ok');
  assert.deepEqual(fallbackCalls, [{ cmd: 'echo ok', lane: 'control' }]);

  // 3. Definitive offline error -> fails immediately without shell fallback
  const offlineCalls: Array<{ cmd: string; lane?: string }> = [];
  const offlineStatus = await checkSSHPerMachine(
    [pool],
    async () => vars,
    async (_v, cmd, opts) => {
      offlineCalls.push({ cmd, lane: opts.nodeLinkLane });
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    async () => {
      throw nodeLinkOffline('biggy', false);
    },
  );
  assert.equal(offlineStatus.get('biggy.local'), 'fail');
  assert.equal(offlineCalls.length, 0, 'offline node does not run fallback shell command');
});
