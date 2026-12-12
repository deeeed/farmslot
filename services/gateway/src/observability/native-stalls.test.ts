import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';
import {
  type CredentialStore,
  emptyCredentialStore,
  readCredentialStoreSnapshot,
} from '@farmslot/credential-store';

import { resourceRevisions } from '../resources/revisions.js';
import { issuedNodeAssignments } from '../runners/native/node.js';
import { createGatewayAuthRuntime } from '../security/auth.js';
import { standaloneWaitTargets } from '../security/native-standalone.js';

import { nativeStallMessage, NativeStallMonitor, nativeStalls } from './native-stalls.js';

const now = Date.parse('2026-12-12T10:00:00.000Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const target = (owner: string) => ({ owner, issuance: owner });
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

test('a stall is raised once it reaches its threshold: approval 5 min, queued input 10 min, a turn 30 min', () => {
  const stalls = nativeStalls(
    [
      row('fresh', {
        pendingRequestSince: ago(4),
        queuedInputSince: ago(9),
        turnStartedAt: ago(29),
      }),
      row('approval', { pendingRequestSince: ago(5) }),
      row('queued', { queuedInputSince: ago(10) }),
      row('turn', { name: 'lead', turnStartedAt: ago(30) }),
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
  assert.equal(stalls[2].id, `native-stall:node-a:turn:turn:${ago(30)}`);
  assert.equal(nativeStallMessage(stalls[0]), 'An approval or question has waited at least 5 min.');
  assert.equal(stalls[2].name, 'lead');
});

test('an approval is raised 5 minutes after it was asked, not at the next minute sweep', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const asked = now + 30_000;
  const raisedAt: number[] = [];
  let reads = 0;
  const monitor = new NativeStallMonitor(
    () => raisedAt.push(Date.now()),
    () => new Map([['node-a', target('owner-a')]]),
    async () => {
      reads += 1;
      return Date.now() < asked
        ? []
        : [row('a', { pendingRequestSince: new Date(asked).toISOString() })];
    },
  );
  t.after(() => monitor.stop());
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  monitor.start();
  await settled();
  for (let second = 0; second < 8 * 60; second += 1) {
    t.mock.timers.tick(1_000);
    await settled();
  }
  assert.deepEqual(raisedAt, [asked + 5 * 60_000]);
  // At 0-5 minutes, at the threshold (5:30), then a minute apart.
  assert.equal(reads, 9);
  monitor.stop();
  t.mock.timers.tick(5 * 60_000);
  await settled();
  assert.equal(reads, 9, 'a stopped monitor reads nothing');
});

test('Attention advances on stall transitions without devices or PR records', async () => {
  let rows = [row('a', { turnStartedAt: ago(45) })];
  const revision = resourceRevisions.revision(attention);
  const monitor = new NativeStallMonitor(
    () => {},
    () => new Map([['node-a', target('owner-a')]]),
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
  const issuance = new Map([['node-a', target('owner-a')]]);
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
  issuance.set('node-a', target('replacement'));
  assert.deepEqual(monitor.current(), []);
  await monitor.tick(now + 120_000);
  issuance.set('node-a', target('owner-a'));
  assert.deepEqual(monitor.current(), []);
});

test('a fast reply from the former owner cannot publish while a second host is still pending', async () => {
  const issuance = new Map([
    ['node-a', target('owner-a')],
    ['node-b', target('owner-b')],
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
  issuance.set('node-a', target('replacement'));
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
        ['node-a', target('owner-a')],
        ['node-b', target('owner-b')],
      ]),
    async (_owner, node) =>
      node === 'node-a' ? { sessions: [] } : [row('a', { turnStartedAt: ago(45) })],
  );
  await monitor.tick(now);
  assert.deepEqual(monitor.current(), []);
});

/** A real credential store in a private home, and a way to issue nodes to its one owner. */
function issuedNodes(t: TestContext) {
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
  return { home, writer, owner, issue };
}

test("replacing a node's credential hides its stall until a read under the new one", async (t) => {
  const { writer, owner, issue } = issuedNodes(t);
  const revoked = issue('revoked-host');
  issue('slow-host');
  assert.equal(standaloneWaitTargets().get('revoked-host')?.owner, owner.id);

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
  // A replacement credential for the same owner confirms nothing the old one read.
  writer.issueCredential(revoked.node.id, 'replacement');
  assert.equal(standaloneWaitTargets().get('revoked-host')?.owner, owner.id);
  assert.deepEqual(monitor.current(), []);
  finishSlow([]);
  await sweep;
  assert.deepEqual(monitor.current(), []);
  await monitor.tick(now + 120_000);
  assert.equal(monitor.current().length, 1);
});

test('a sweep over offline nodes scans the credentials once per snapshot', async (t) => {
  const { home, issue } = issuedNodes(t);
  for (const machine of ['offline-a', 'offline-b', 'offline-c']) issue(machine);
  t.mock.method(console, 'warn', () => {});
  // A file written moments ago is read again at each 100 ms recheck; an older one keeps its
  // snapshot from the next recheck on.
  const old = new Date(Date.now() - 60_000);
  utimesSync(path.join(home, 'credentials.json'), old, old);
  await delay(120);
  const { credentials } = readCredentialStoreSnapshot();
  const iterate = Array.prototype[Symbol.iterator];
  let scans = 0;
  t.after(() => {
    Array.prototype[Symbol.iterator] = iterate;
  });
  Array.prototype[Symbol.iterator] = function (this: unknown[]) {
    if (this === credentials) scans += 1;
    return iterate.call(this);
  };
  // The production router: every node is issued and none is connected.
  const monitor = new NativeStallMonitor(() => {});
  await monitor.tick(now);
  await monitor.tick(now + 60_000);
  assert.equal(scans, 1);
  // A change is a new snapshot, so it is never answered from the old index.
  issue('offline-d');
  assert.ok(standaloneWaitTargets().has('offline-d'));
});

test('issued assignments take one pass over the credentials, however many nodes there are', () => {
  let reads = 0;
  const store: CredentialStore = {
    ...emptyCredentialStore(),
    principals: [
      { id: 'owner', subject: { type: 'service', displayName: 'owner' }, roles: [] },
      ...['a', 'b', 'c', 'twice', 'twice'].map((machine, index) => ({
        id: `node-${index}`,
        subject: {
          type: 'node' as const,
          machine,
          displayName: machine,
          nativeOwnerPrincipalId: 'owner',
        },
        roles: [],
      })),
    ],
    credentials: Array.from({ length: 40 }, (_, index) => ({
      id: `credential-${index}`,
      principalId: `node-${index % 5}`,
      displayName: 'fixture',
      secret: { scheme: 'scrypt-v1' as const, salt: '', hash: '' },
      origin: 'issued' as const,
      createdAt: ago(60),
      get revokedAt() {
        reads += 1;
        return index < 5 ? null : ago(30);
      },
    })),
  };
  const assignments = issuedNodeAssignments(store);
  assert.equal(reads, 40);
  // Two principals for one machine assign it to neither.
  assert.deepEqual([...assignments.keys()], ['a', 'b', 'c']);
  assert.deepEqual(assignments.get('a')?.credentialIds, ['credential-0']);
});
