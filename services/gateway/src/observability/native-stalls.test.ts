import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { type TestContext } from 'node:test';

import type { NativeSessionWait } from '@farmslot/agent-runtime/native/supervision';
import { type CredentialStore, emptyCredentialStore } from '@farmslot/credential-store';

// The router loads this on its first call. Loaded here, that cost is not a test's.
import '../resources/native-observations.js';

import { resourceRevisions } from '../resources/revisions.js';
import { issuedNodeAssignments } from '../runners/native/node.js';
import { createGatewayAuthRuntime } from '../security/auth.js';
import { standaloneWaitTargets } from '../security/native-standalone.js';

import { classifyWaits, nativeStallMessage, NativeStallMonitor } from './native-stalls.js';

const now = Date.parse('2026-12-12T10:00:00.000Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const target = (owner: string) => ({ owner, issuance: owner });
const attention = { family: 'pr-automation', scope: 'farm' } as const;

/** Hold the clock at `now`; the result moves it to a number of minutes after. */
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now });
  return (minutes: number) => t.mock.timers.setTime(now + minutes * 60_000);
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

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
  const { stalls, dueAt } = classifyWaits(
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
  assert.equal(dueAt, now + 60_000, "the fresh session's waits are each a minute short");
  assert.equal(stalls[2].id, `native-stall:node-a:turn:turn:${ago(30)}`);
  assert.equal(nativeStallMessage(stalls[0]), 'An approval or question has waited at least 5 min.');
  assert.equal(stalls[2].name, 'lead');
});

/** A started monitor on a mocked clock. `hosts` answers each read from the time it is asked. */
function startedMonitor(t: TestContext, hosts: Record<string, () => Promise<NativeSessionWait[]>>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
  const reads = Object.fromEntries(
    Object.keys(hosts).map((node): [string, number[]] => [node, []]),
  );
  /** Seconds after the start at which each session was first listed as stalled. */
  const raised: Record<string, number> = {};
  const seconds = () => (Date.now() - now) / 1_000;
  const monitor = new NativeStallMonitor(
    () => {
      for (const { sessionId } of monitor.current()) raised[sessionId] ??= seconds();
    },
    () => new Map(Object.keys(hosts).map((node) => [node, target('owner-a')])),
    (_owner, node) => {
      reads[node].push(seconds());
      return hosts[node]();
    },
  );
  t.after(() => monitor.stop());
  monitor.start();
  const run = async (duration: number) => {
    await settled();
    for (let second = 0; second < duration; second += 1) {
      t.mock.timers.tick(1_000);
      await settled();
    }
  };
  return { monitor, raised, reads, run };
}
const asked = (node: string, second: number) =>
  row(node, {
    executionNodeId: node,
    pendingRequestSince: new Date(now + second * 1_000).toISOString(),
  });

test('an approval is raised 5 minutes after it was asked, and a stopped monitor reads nothing', async (t) => {
  const { monitor, raised, reads, run } = startedMonitor(t, {
    'node-a': async () => (Date.now() < now + 30_000 ? [] : [asked('node-a', 30)]),
  });
  await run(8 * 60);
  assert.deepEqual(raised, { 'node-a': 330 });
  // The limit adds one read. The sweeps stay on the minute.
  assert.deepEqual(reads['node-a'], [0, 60, 120, 180, 240, 300, 330, 360, 420, 480]);
  monitor.stop();
  await run(5 * 60);
  assert.equal(reads['node-a'].length, 10);
});

test('a limit reached on one host reads that host only', async (t) => {
  const nodes = Array.from({ length: 10 }, (_, index) => `node-${index}`);
  const { raised, reads, run } = startedMonitor(
    t,
    Object.fromEntries(
      nodes.map((node, index) => [
        node,
        async () => (Date.now() < now + 30_000 ? [] : [asked(node, 10 + 3 * index)]),
      ]),
    ),
  );
  await run(359);
  for (const [index, node] of nodes.entries()) {
    const limit = 310 + 3 * index;
    assert.equal(raised[node], limit);
    assert.deepEqual(reads[node], [0, 60, 120, 180, 240, 300, limit]);
  }
});

test('a host that does not answer delays no other host', async (t) => {
  const { raised, reads, run } = startedMonitor(t, {
    'node-a': async () => [asked('node-a', 10)],
    // Every read takes the full request timeout, then fails.
    'node-slow': () =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 60_000)),
  });
  t.mock.method(console, 'warn', () => {});
  await run(8 * 60);
  assert.deepEqual(raised, { 'node-a': 310 });
  assert.deepEqual(reads['node-a'], [0, 60, 120, 180, 240, 300, 310, 360, 420, 480]);
  assert.ok(reads['node-slow'].length <= 9, 'one read at a time');
});

test('a wait that reaches its limit while its host answers is raised with the answer', async (t) => {
  const { raised, reads, run } = startedMonitor(t, {
    // Asked at 0:05, so its limit falls inside the read that starts at 5:00 and takes 20 s.
    'node-a': () =>
      new Promise((resolve) => setTimeout(() => resolve([asked('node-a', 5)]), 20_000)),
  });
  await run(359);
  assert.deepEqual(raised, { 'node-a': 320 });
  assert.deepEqual(reads['node-a'], [0, 60, 120, 180, 240, 300]);
});

test('Attention advances on stall transitions without devices or PR records', async (t) => {
  const at = clock(t);
  let rows = [row('a', { turnStartedAt: ago(45) })];
  const revision = resourceRevisions.revision(attention);
  const monitor = new NativeStallMonitor(
    () => {},
    () => new Map([['node-a', target('owner-a')]]),
    async () => rows,
  );
  await monitor.tick();
  assert.equal(resourceRevisions.revision(attention), revision + 1);
  at(1);
  await monitor.tick();
  assert.equal(resourceRevisions.revision(attention), revision + 1);
  rows = [];
  at(2);
  await monitor.tick();
  assert.equal(resourceRevisions.revision(attention), revision + 2);
});

test('an unreachable host keeps a stall only while its issued owner remains the same', async (t) => {
  const at = clock(t);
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
  await monitor.tick();
  offline = true;
  at(1);
  await monitor.tick();
  assert.equal(monitor.current().length, 1);
  issuance.set('node-a', target('replacement'));
  assert.deepEqual(monitor.current(), []);
  at(2);
  await monitor.tick();
  issuance.set('node-a', target('owner-a'));
  assert.deepEqual(monitor.current(), []);
});

test("a former owner's reply is not published, and no other host waits for it", async (t) => {
  clock(t);
  const issuance = new Map([
    ['node-a', target('owner-a')],
    ['node-b', target('owner-b')],
  ]);
  let answer!: (rows: NativeSessionWait[]) => void;
  const former = new Promise<NativeSessionWait[]>((resolve) => (answer = resolve));
  let published = 0;
  const monitor = new NativeStallMonitor(
    () => (published += 1),
    () => issuance,
    async (owner, node) =>
      node === 'node-a'
        ? former
        : [
            row('b', {
              executionNodeId: node,
              ownerPrincipalId: owner,
              pendingRequestSince: ago(7),
            }),
          ],
  );
  const sweep = monitor.tick();
  await settled();
  const stalled = () => monitor.current().map((stall) => stall.sessionId);
  assert.deepEqual(stalled(), ['b']);
  issuance.set('node-a', target('replacement'));
  answer([row('a', { turnStartedAt: ago(45) })]);
  await sweep;
  issuance.set('node-a', target('owner-a'));
  assert.deepEqual(stalled(), ['b']);
  assert.equal(published, 1);
});

test('a malformed or mismatched wait row never creates an alert', async (t) => {
  clock(t);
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
  await monitor.tick();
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
  const at = clock(t);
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
  await monitor.tick();
  assert.equal(monitor.current().length, 1);

  let finishSlow!: (rows: unknown) => void;
  slow = new Promise((resolve) => {
    finishSlow = resolve;
  });
  at(1);
  const sweep = monitor.tick();
  writer.revokeCredential(revoked.credential.record.id);
  assert.deepEqual(monitor.current(), []);
  // A replacement credential for the same owner confirms nothing the old one read.
  writer.issueCredential(revoked.node.id, 'replacement');
  assert.equal(standaloneWaitTargets().get('revoked-host')?.owner, owner.id);
  assert.deepEqual(monitor.current(), []);
  finishSlow([]);
  await sweep;
  assert.deepEqual(monitor.current(), []);
  at(2);
  await monitor.tick();
  assert.equal(monitor.current().length, 1);
});

test('sweeps over offline nodes share one assignment index until the credentials change', async (t) => {
  clock(t);
  // The store rechecks its file every 100 ms of this clock.
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { issue } = issuedNodes(t);
  for (const machine of ['offline-a', 'offline-b', 'offline-c']) issue(machine);
  const warned = t.mock.method(console, 'warn', () => {});
  const index = issuedNodeAssignments();
  // The production router: every node is issued and none is connected.
  const monitor = new NativeStallMonitor(() => {});
  await monitor.tick();
  await monitor.tick();
  assert.equal(warned.mock.callCount(), 3, 'each offline node is reported once');
  assert.equal(issuedNodeAssignments(), index);
  issue('offline-d');
  elapsed += 100;
  assert.notEqual(issuedNodeAssignments(), index);
  assert.ok(standaloneWaitTargets().has('offline-d'));
});

test('an idle sweep builds its targets once, however many hosts answer', async (t) => {
  clock(t);
  const priorOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  t.after(() => {
    if (priorOwner !== undefined) process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = priorOwner;
  });
  for (const size of [10, 40]) {
    let scans = 0;
    const owner = {
      id: 'owner',
      subject: { type: 'service' as const, displayName: 'owner' },
      roles: [],
      // Building the targets checks each owner once.
      get generation() {
        scans += 1;
        return 0;
      },
    };
    const machines = Array.from({ length: size }, (_, index) => `node-${index}`);
    const store: CredentialStore = {
      ...emptyCredentialStore(),
      principals: [
        owner,
        ...machines.map((machine) => ({
          id: machine,
          subject: {
            type: 'node' as const,
            machine,
            displayName: machine,
            nativeOwnerPrincipalId: 'owner',
          },
          roles: [],
        })),
      ],
      credentials: machines.map((machine) => ({
        id: `credential-${machine}`,
        principalId: machine,
        displayName: 'fixture',
        secret: { scheme: 'scrypt-v1' as const, salt: '', hash: '' },
        origin: 'issued' as const,
        createdAt: ago(60),
        revokedAt: null,
      })),
    };
    const read: string[] = [];
    const monitor = new NativeStallMonitor(
      () => {},
      () => standaloneWaitTargets(store),
      async (_owner, node) => {
        read.push(node);
        return [];
      },
    );
    await monitor.tick();
    await monitor.tick();
    assert.equal(read.length, 2 * size);
    assert.equal(scans, 1);
    // The local host's owner comes from the environment, not the snapshot.
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner';
    assert.equal(standaloneWaitTargets(store).get('local')?.owner, 'owner');
    delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    assert.ok(!standaloneWaitTargets(store).has('local'));
  }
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
  assert.equal(issuedNodeAssignments(store), assignments);
  assert.equal(reads, 40);
  // Two principals for one machine assign it to neither.
  assert.deepEqual([...assignments.keys()], ['a', 'b', 'c']);
  assert.deepEqual(assignments.get('a')?.credentialIds, ['credential-0']);
});
