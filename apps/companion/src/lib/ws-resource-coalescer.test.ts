import assert from 'node:assert/strict';
import test from 'node:test';

import type { ResourceChangedPayload } from '@farmslot/protocol';

import { TextChunkBatcher } from './stream-chunk-batcher';
import { WsResourceChangeCoalescer } from './ws-resource-coalescer';

test('WsResourceChangeCoalescer collapses rapid bursts keeping highest revisions per resource key', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const emitted: ResourceChangedPayload[] = [];
  const coalescer = new WsResourceChangeCoalescer((payload) => {
    emitted.push(payload as ResourceChangedPayload);
  }, 15);

  for (let rev = 1; rev <= 50; rev += 1) {
    coalescer.enqueue({
      version: 1,
      epoch: 'epoch-1',
      changes: [
        { key: { family: 'runs', scope: 'farm' }, revision: rev, kind: 'updated' },
        {
          key: { family: 'decisions', scope: 'farm' },
          revision: Math.ceil(rev / 2),
          kind: 'updated',
          membershipRevision: rev,
        },
      ],
    });
  }

  // Nothing emitted synchronously inside the burst; one single merged emission on microtask.
  assert.equal(emitted.length, 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.changes.length, 2);
  const runsChange = emitted[0]!.changes.find((c) => c.key.family === 'runs')!;
  const decisionsChange = emitted[0]!.changes.find((c) => c.key.family === 'decisions')!;
  assert.equal(runsChange.revision, 50);
  assert.equal(decisionsChange.revision, 25);
  assert.equal(decisionsChange.membershipRevision, 50);

  // Follow-up ticks during the 15ms cooldown coalesce into one trailing emission.
  for (let rev = 51; rev <= 60; rev += 1) {
    coalescer.enqueue({
      version: 1,
      epoch: 'epoch-1',
      changes: [{ key: { family: 'runs', scope: 'farm' }, revision: rev, kind: 'updated' }],
    });
  }
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(14);
  assert.equal(emitted.length, 1);
  t.mock.timers.tick(1);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1]!.changes[0]!.revision, 60);
  coalescer.clear();
});

test('WsResourceChangeCoalescer flushes immediately on epoch switch, invalid revision, or explicit barrier', () => {
  const emitted: unknown[] = [];
  const coalescer = new WsResourceChangeCoalescer((payload) => emitted.push(payload), 50);

  coalescer.enqueue({
    version: 1,
    epoch: 'epoch-a',
    changes: [{ key: { family: 'runs', scope: 'farm' }, revision: 1, kind: 'updated' }],
  });
  // Epoch switch flushes epoch-a immediately before queuing epoch-b.
  coalescer.enqueue({
    version: 1,
    epoch: 'epoch-b',
    changes: [{ key: { family: 'runs', scope: 'farm' }, revision: 2, kind: 'updated' }],
  });
  assert.equal(emitted.length, 1);
  assert.equal((emitted[0] as ResourceChangedPayload).epoch, 'epoch-a');

  // Explicit barrier (e.g. before delivering an RPC response) flushes epoch-b synchronously.
  coalescer.flush();
  assert.equal(emitted.length, 2);
  assert.equal((emitted[1] as ResourceChangedPayload).epoch, 'epoch-b');

  // Invalid revision bypasses coalescing immediately so protocol resync fires right away.
  coalescer.enqueue({
    version: 1,
    epoch: 'epoch-b',
    changes: [{ key: { family: 'runs', scope: 'farm' }, revision: -1, kind: 'updated' }],
  });
  assert.equal(emitted.length, 3);
  coalescer.clear();
});

test('TextChunkBatcher coalesces streaming chunks and honors flush/clear barriers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const flushed: string[] = [];
  const batcher = new TextChunkBatcher((text) => flushed.push(text), 15);

  for (let i = 0; i < 200; i += 1) {
    batcher.push(`chunk-${i}\n`);
  }
  t.mock.timers.tick(14);
  assert.equal(flushed.length, 0);
  t.mock.timers.tick(1);
  assert.equal(flushed.length, 1);
  assert.ok(flushed[0]!.startsWith('chunk-0\n'));
  assert.ok(flushed[0]!.endsWith('chunk-199\n'));

  batcher.push('before-inspect');
  batcher.flush();
  assert.equal(flushed.length, 2);
  assert.equal(flushed[1], 'before-inspect');

  batcher.push('discarded-on-reset');
  batcher.clear();
  t.mock.timers.tick(15);
  assert.equal(flushed.length, 2);
});

test('TextChunkBatcher with leadingEdge flushes first echo immediately and coalesces burst', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const flushed: string[] = [];
  const batcher = new TextChunkBatcher((text) => flushed.push(text), 20, true);

  // First single-keystroke echo flushes synchronously with 0ms delay.
  batcher.push('a');
  assert.deepEqual(flushed, ['a']);

  // Rapid burst within the window coalesces into one trailing flush.
  for (let i = 0; i < 50; i += 1) batcher.push(`x${i}`);
  t.mock.timers.tick(19);
  assert.equal(flushed.length, 1);
  t.mock.timers.tick(1);
  assert.equal(flushed.length, 2);
  assert.ok(flushed[1]!.startsWith('x0'));
  assert.ok(flushed[1]!.endsWith('x49'));
});

test('WsResourceChangeCoalescer preserves pushed changedEntity body across same-version revision bumps', () => {
  const emitted: Array<{
    changes: Array<{
      revision: number;
      kind: string;
      changedEntity?: { family: string; version: string; entity?: unknown };
    }>;
  }> = [];
  const coalescer = new WsResourceChangeCoalescer((payload) => {
    emitted.push(payload as (typeof emitted)[number]);
  }, 20);

  const entityBody = { id: 'slot-1', status: 'idle' };
  coalescer.enqueue({
    version: 1,
    epoch: 'e1',
    changes: [
      {
        key: { family: 'slot', scope: 'entity', id: 'slot-1' },
        revision: 1,
        kind: 'updated',
        changedEntity: { family: 'slot', version: 'v1', entity: entityBody },
      },
      {
        key: { family: 'slot', scope: 'entity', id: 'slot-1' },
        revision: 2,
        kind: 'updated',
        changedEntity: { family: 'slot', version: 'v1' },
      },
    ],
  });
  coalescer.flush();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.changes[0]!.revision, 2);
  assert.deepEqual(emitted[0]!.changes[0]!.changedEntity?.entity, entityBody);

  // Never carry an old body across a version bump or deletion.
  coalescer.enqueue({
    version: 1,
    epoch: 'e1',
    changes: [
      {
        key: { family: 'slot', scope: 'entity', id: 'slot-1' },
        revision: 3,
        kind: 'updated',
        changedEntity: { family: 'slot', version: 'v1', entity: entityBody },
      },
      {
        key: { family: 'slot', scope: 'entity', id: 'slot-1' },
        revision: 4,
        kind: 'updated',
        changedEntity: { family: 'slot', version: 'v2' },
      },
    ],
  });
  coalescer.flush();
  assert.equal(emitted[1]!.changes[0]!.changedEntity?.entity, undefined);
});
