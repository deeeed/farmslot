import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  NativeSessionListReply,
  NativeSessionListResult,
  Principal,
} from '@farmslot/protocol';
import { mergeNativeSessionList } from '@farmslot/protocol/client-cache';

import { sessionListReply, SessionListRevisions } from './session-list-delta.js';

type Row = NativeSessionListResult['sessions'][number];

const NODES = ['local', 'node-a', 'node-b'];

function row(id: number, node: string, change = 0): Row {
  return {
    ...{ id: `session-${id}`, executionNodeId: node, ownerPrincipalId: 'owner', hostPid: 1 },
    ...{ generation: 'one', runner: 'claude', nativeSessionId: `native-${id}` },
    ...{ accountContextId: 'account', cwd: `/work/é-${id}`, name: `Session ${id}` },
    ...{ executable: 'claude', version: '1', mode: 'default', accountMode: 'native' },
    capabilities: {
      ...{ modes: ['default'], streaming: true, tools: true, approvals: true },
      ...{ questions: true, interrupt: true, resume: true },
    },
    state: change % 2 ? 'running' : 'closed',
    journalBytes: change,
    ...(change % 3 === 1
      ? { activeSubagentCount: 1, activeSubagents: [{ id: `child-${change}`, label: 'Child' }] }
      : {}),
  };
}

/** Deterministic, so a failing seed can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

/** What the socket does to a reply. */
const sent = (reply: NativeSessionListReply): NativeSessionListReply =>
  JSON.parse(JSON.stringify(reply));

function mutate(rows: Row[], pick: (below: number) => number, nextId: () => number): Row[] {
  const next = [...rows];
  for (let change = pick(5); change > 0; change--) {
    const at = pick(next.length + 1);
    const kind = pick(6);
    if (kind === 0) next.splice(at, 0, row(nextId(), NODES[pick(3)]));
    else if (kind === 1) next.splice(at, 1);
    else if (kind === 2 && next[at]) next.splice(pick(next.length), 0, ...next.splice(at, 1));
    else if (kind === 3 && next[at]) next.splice(pick(next.length), 0, next[at]);
    else if (next[at])
      next[at] = { ...row(0, next[at].executionNodeId, nextId()), id: next[at].id };
  }
  return next;
}

test('a merged list always equals the full list, whatever changed since', () => {
  let deltas = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const pick = random(seed);
    let id = 0;
    const nextId = () => ++id;
    // Small enough that readers also ask for revisions that are gone.
    const gateway = new SessionListRevisions({ lists: 6, rows: 400 });
    let rows = Array.from({ length: pick(60) }, () => row(nextId(), NODES[pick(3)]));
    const readers = Array.from({ length: 4 }, (_, index) => ({
      scope: index < 3 ? 'principal-1' : 'principal-2',
      held: undefined as NativeSessionListResult | undefined,
    }));
    for (let round = 0; round < 60; round++) {
      rows = mutate(rows, pick, nextId);
      const reader = readers[pick(4)];
      // The second principal may not see node-b; now and then node-a is offline for everyone.
      const offline = pick(8) === 0;
      const sessions = rows.filter(
        ({ executionNodeId: node }) =>
          !(offline && node === 'node-a') && !(reader.scope === 'principal-2' && node === 'node-b'),
      );
      const full: NativeSessionListResult = {
        sessions,
        unavailableExecutionNodes: offline
          ? [{ executionNodeId: 'node-a', message: `Offline ${pick(3)}` }]
          : [],
      };
      const reply = sent(gateway.reply(reader.scope, reader.held?.revision ?? null, full));
      if (reply.delta) deltas++;
      const merged = mergeNativeSessionList(reader.held, reply);
      assert(merged, `seed ${seed}, round ${round}: the delta did not fit the held list`);
      const { revision: _revision, ...list } = merged;
      assert.deepEqual(list, full, `seed ${seed}, round ${round}`);
      assert.equal(JSON.stringify(list.sessions), JSON.stringify(sessions), `seed ${seed}`);
      reader.held = merged;
      assert(gateway.size.lists <= 6 && gateway.size.rows <= 400);
    }
  }
  assert(deltas > 500, `Only ${deltas} replies were deltas`);
});

test('a delta carries only changed rows and keeps every other held object', () => {
  const gateway = new SessionListRevisions();
  const rows = Array.from({ length: 500 }, (_, index) => row(index, 'local'));
  const held = sent(gateway.reply('p', null, { sessions: rows })) as NativeSessionListResult;
  const next = rows.filter((_, index) => index !== 300);
  next[20] = row(20, 'local', 1);
  const reply = sent(gateway.reply('p', held.revision!, { sessions: next }));
  assert.deepEqual(reply.delta?.order, [[0, 20], 1, [21, 279], [301, 199]]);
  assert.deepEqual(
    reply.delta.rows.map(({ id }) => id),
    ['session-20'],
  );
  assert(!JSON.stringify(reply).includes('session-300'), 'A removed row is never named');
  const merged = mergeNativeSessionList(held, reply)!;
  assert.equal(merged.sessions[0], held.sessions[0]);
  assert.equal(merged.sessions.at(-1), held.sessions.at(-1));
  const again = gateway.reply('p', merged.revision!, { sessions: next });
  assert.equal(mergeNativeSessionList(merged, again), merged, 'An unchanged list stays itself');
});

test('an unknown, foreign, expired or restarted revision gets the full list', () => {
  const gateway = new SessionListRevisions({ lists: 2, rows: 100 });
  const list = (change: number) => ({ sessions: [row(1, 'local', change)] });
  const first = gateway.reply('one', null, list(0)).revision!;
  const isFull = (reply: NativeSessionListReply) => reply.sessions?.length === 1 && !reply.delta;
  assert(isFull(gateway.reply('one', 'unknown', list(0))));
  assert(isFull(gateway.reply('two', first, list(0))), 'Another reader');
  assert(isFull(new SessionListRevisions().reply('one', first, list(0))), 'Another process');
  assert(!isFull(gateway.reply('one', first, list(0))));
  gateway.reply('one', null, list(1));
  gateway.reply('one', null, list(2));
  assert(isFull(gateway.reply('one', first, list(2))), 'Dropped by the bound');
  const large = { sessions: Array.from({ length: 101 }, (_, index) => row(index, 'local')) };
  const { revision } = gateway.reply('one', null, large);
  assert.deepEqual(gateway.size, { lists: 0, rows: 0 }, 'A list over the bound is not kept');
  assert.equal(gateway.reply('one', revision!, large).delta, undefined);
});

test('a request without `since` gets the plain list, whatever its parameters', () => {
  const reader: Principal = {
    id: 'one',
    subject: { type: 'person', displayName: 'One' },
    roles: [],
  };
  const list = { sessions: [row(1, 'local')] };
  const frame = { type: 'req', id: '1', method: 'native.session.list' } as const;
  assert.equal(sessionListReply(frame, reader, list), list);
  for (const params of [undefined, null, {}])
    assert.equal(sessionListReply({ ...frame, params }, reader, list), list);
  const first = sessionListReply({ ...frame, params: { since: null } }, reader, list);
  assert.match((first as NativeSessionListResult).revision!, /\.1-[0-9a-z]+$/u);
  assert.throws(() => sessionListReply({ ...frame, params: { since: 1 } }, reader, list), {
    code: 'INVALID_PARAMS',
  });
});
