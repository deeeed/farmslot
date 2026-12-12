import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';

import { resourceRevisions } from '../resources/revisions.js';
import { createGatewayAuthRuntime } from '../security/auth.js';
import { standaloneWaitTargets } from '../security/native-standalone.js';

import { NativeStallMonitor, nativeStalls } from './native-stalls.js';

const now = Date.parse('2026-12-12T10:00:00.000Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const attention = { family: 'pr-automation', scope: 'farm' } as const;

function row(id: string, fields: Partial<NativeSessionWait> = {}): NativeSessionWait {
  return {
    id,
    runner: 'claude',
    ownerPrincipalId: 'owner-a',
    executionNodeId: 'node-a',
    ...fields,
  };
}

test('a stall is raised only past its threshold: approval 5 min, queued input 10 min, a turn 30 min', () => {
  const stalls = nativeStalls(
    [
      row('fresh', {
        pendingRequestSince: ago(4),
        queuedInputSince: ago(9),
        turnStartedAt: ago(29),
      }),
      row('approval', { pendingRequestSince: ago(6) }),
      row('queued', { queuedInputSince: ago(11) }),
      row('turn', { name: 'lead', turnStartedAt: ago(31) }),
    ],
    now,
  );
  assert.deepEqual(
    stalls.map((stall) => [stall.sessionId, stall.kind]),
    [
      ['approval', 'approval'],
      ['queued', 'queued'],
      ['turn', 'turn'],
    ],
  );
  assert.equal(stalls[2].id, `native-stall:node-a:turn:turn:${ago(31)}`);
  assert.equal(stalls[2].name, 'lead');
});

test('Attention advances on stall transitions without devices or PR records', async () => {
  let rows = [row('a', { turnStartedAt: ago(45) })];
  const revision = resourceRevisions.revision(attention);
  const monitor = new NativeStallMonitor(
    () => {},
    () => new Map([['node-a', 'owner-a']]),
    async () => rows,
  );
  await monitor.tick(now);
  assert.equal(resourceRevisions.revision(attention), revision + 1);
  await monitor.tick(now + 60_000);
  assert.equal(resourceRevisions.revision(attention), revision + 1);
  rows = [];
  await monitor.tick(now + 120_000);
  assert.equal(resourceRevisions.revision(attention), revision + 2);
});

test('an unreachable host keeps a stall only while its issued owner remains the same', async () => {
  const issuance = new Map([['node-a', 'owner-a']]);
  let offline = false;
  const monitor = new NativeStallMonitor(
    () => {},
    () => issuance,
    async () => {
      if (offline) throw new Error('host offline');
      return [row('a', { turnStartedAt: ago(45) })];
    },
  );
  await monitor.tick(now);
  offline = true;
  await monitor.tick(now + 60_000);
  assert.equal(monitor.current().length, 1);
  issuance.set('node-a', 'replacement');
  assert.deepEqual(monitor.current(), []);
  await monitor.tick(now + 120_000);
  issuance.set('node-a', 'owner-a');
  assert.deepEqual(monitor.current(), []);
});

test('a fast reply from the former owner cannot publish while a second host is still pending', async () => {
  const issuance = new Map([
    ['node-a', 'owner-a'],
    ['node-b', 'owner-b'],
  ]);
  let resolveSlow!: (rows: NativeSessionWait[]) => void;
  const slow = new Promise<NativeSessionWait[]>((resolve) => {
    resolveSlow = resolve;
  });
  const monitor = new NativeStallMonitor(
    () => {},
    () => issuance,
    async (_owner, node) => (node === 'node-a' ? [row('a', { turnStartedAt: ago(45) })] : slow),
  );
  const sweep = monitor.tick(now);
  await Promise.resolve();
  issuance.set('node-a', 'replacement');
  resolveSlow([
    row('b', {
      executionNodeId: 'node-b',
      ownerPrincipalId: 'owner-b',
      pendingRequestSince: ago(7),
    }),
  ]);
  await sweep;
  assert.deepEqual(
    monitor.current().map((stall) => stall.sessionId),
    ['b'],
  );
});

test('a malformed or mismatched wait row never creates an alert', async () => {
  const monitor = new NativeStallMonitor(
    () => {},
    () =>
      new Map([
        ['node-a', 'owner-a'],
        ['node-b', 'owner-b'],
      ]),
    async (_owner, node) =>
      node === 'node-a' ? { sessions: [] } : [row('a', { turnStartedAt: ago(45) })],
  );
  await monitor.tick(now);
  assert.deepEqual(monitor.current(), []);
});

test("revoking a node's last credential drops its stall, even while another host is being read", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'native-stalls-'));
  const priorHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  t.after(() => {
    if (priorHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = priorHome;
    rmSync(home, { recursive: true, force: true });
  });
  const { writer } = createGatewayAuthRuntime({
    FARMSLOT_HOME: home,
    FARMSLOT_GATEWAY_AUTH_MODE: 'none',
  });
  const owner = writer.createPrincipal({ type: 'person', displayName: 'Stall owner' }, []);
  const issue = (machine: string) => {
    const node = writer.createPrincipal(
      { type: 'node', machine, displayName: machine, nativeOwnerPrincipalId: owner.id },
      [],
    );
    return { node, credential: writer.issueCredential(node.id, machine) };
  };
  const revoked = issue('revoked-host');
  issue('slow-host');
  assert.equal(standaloneWaitTargets().get('revoked-host'), owner.id);

  let slow: Promise<unknown> = Promise.resolve([]);
  const monitor = new NativeStallMonitor(
    () => {},
    standaloneWaitTargets,
    async (ownerPrincipalId, executionNodeId) => {
      if (executionNodeId === 'slow-host') return slow;
      if (executionNodeId !== 'revoked-host') return [];
      return [row('a', { ownerPrincipalId, executionNodeId, turnStartedAt: ago(45) })];
    },
  );
  await monitor.tick(now);
  assert.equal(monitor.current().length, 1);

  let finishSlow!: (rows: unknown) => void;
  slow = new Promise((resolve) => {
    finishSlow = resolve;
  });
  const sweep = monitor.tick(now + 60_000);
  writer.revokeCredential(revoked.credential.record.id);
  assert.deepEqual(monitor.current(), []);
  finishSlow([]);
  await sweep;
  assert.deepEqual(monitor.current(), []);
  // The sweep dropped it, so a new credential cannot bring the old alert back.
  writer.issueCredential(revoked.node.id, 'replacement');
  assert.equal(standaloneWaitTargets().get('revoked-host'), owner.id);
  assert.deepEqual(monitor.current(), []);
});
