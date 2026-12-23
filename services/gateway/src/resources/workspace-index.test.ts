import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WorkspaceIndexer } from '@farmslot/capabilities/workspace-index';
import type { ResourceKey } from '@farmslot/protocol/client-cache';

import { WorkspaceIndexes } from './workspace-index.js';
import { type WorkspaceBinding, WorkspaceObservations } from './workspace-observations.js';

const key: ResourceKey = { family: 'workspace-index', slotId: 'slot-a' };

async function until(ready: () => boolean, timeoutMs = 4_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a new file reaches an observer as one delta; an edit lists again and publishes nothing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workspace-index-'));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a.ts'), 'a');
  const indexer = new WorkspaceIndexer();
  const observations = new WorkspaceObservations(() => {});
  const published: ResourceKey[] = [];
  const indexes = new WorkspaceIndexes({
    list: ({ binding, taskDir }, request) =>
      indexer.read({ root: binding.root, taskDir, ...request }),
    observed: () => new Set(['q']),
    publish: (changed) => published.push(changed),
    watch: (binding, listener) => observations.watch(binding, listener),
  });
  t.after(async () => {
    indexes.dispose();
    observations.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const binding: WorkspaceBinding = { root, sourceId: root, keys: [], current: async () => true };
  const read = async (since?: string) => {
    await indexes.refresh('q', [key], async () => ({ binding }));
    return indexes.answer('q', since);
  };

  const first = await read();
  assert.deepEqual(first.full, ['src/a.ts']);
  assert.equal(indexer.listed, 1);
  assert.deepEqual((await read(first.revision)).delta?.added, []);
  assert.equal(indexer.listed, 1, 'a clean list is answered without listing');

  await writeFile(path.join(root, 'src/a.ts'), 'edited');
  await until(() => indexer.listed === 2);
  await read();
  assert.equal(published.length, 0);

  await writeFile(path.join(root, 'src/b.ts'), 'b');
  await until(() => published.length > 0);
  assert.deepEqual((await read(first.revision)).delta, {
    from: first.revision,
    added: ['src/b.ts'],
    removed: [],
  });
});

test('events list 300 ms after the last one, at most every 2 s, and only while observed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const listedAt: number[] = [];
  let changed = () => {};
  let observed = new Set(['q']);
  const indexes = new WorkspaceIndexes({
    list: async (_target, request) => {
      if (request.summary) listedAt.push(Date.now() - 1_000_000);
      return { revision: 'same', source: 'git', truncated: false };
    },
    observed: () => observed,
    publish: () => assert.fail('an unchanged list was published'),
    watch: async (_binding, listener) => {
      changed = listener.changed;
      return { close() {} };
    },
  });
  t.after(() => indexes.dispose());
  const binding: WorkspaceBinding = {
    root: '/w',
    sourceId: 'w',
    keys: [],
    current: async () => true,
  };
  const advance = async (ms: number, event = false) => {
    for (let at = 0; at < ms; at += 100) {
      if (event) changed();
      t.mock.timers.tick(100);
      // The relist resolves its workspace and lists: a few promise turns.
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    }
  };
  await indexes.refresh('q', [key], async () => ({ binding }));
  assert.deepEqual(listedAt, [0]);

  await advance(5_000);
  changed();
  await advance(1_000);
  assert.deepEqual(listedAt, [0, 5_300], 'one event lists once it has settled');

  await advance(4_000);
  await advance(6_000, true);
  const burst = listedAt.slice(2);
  assert.ok(burst.length >= 2, 'constant events do not hold the list back');
  for (const [index, at] of listedAt.entries())
    if (index) assert.ok(at - listedAt[index - 1] >= 2_000, `listed again after ${at}`);

  await advance(4_000);
  const before = listedAt.length;
  observed = new Set();
  await advance(3_000, true);
  assert.equal(listedAt.length, before, 'nobody looks, nothing lists');
  await indexes.refresh('q', [key], async () => ({ binding }));
  assert.equal(listedAt.length, before + 1, 'the next read lists');
});

test('a failed list is told once, and its recovery too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let failing = false;
  let published = 0;
  let changed = () => {};
  const indexes = new WorkspaceIndexes({
    list: async () => {
      if (failing) throw new Error('disk gone');
      return { revision: 'r1', source: 'walk', truncated: false };
    },
    observed: () => new Set(['q']),
    publish: () => published++,
    watch: async (_binding, listener) => {
      changed = listener.changed;
      return { close() {} };
    },
  });
  t.after(() => indexes.dispose());
  const binding: WorkspaceBinding = {
    root: '/w',
    sourceId: 'w',
    keys: [],
    current: async () => true,
  };
  const read = () => indexes.refresh('q', [key], async () => ({ binding }));
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };
  await read();
  failing = true;
  changed();
  await advance(3_000);
  assert.equal(published, 1);
  await assert.rejects(read(), /disk gone/);
  await advance(11_000);
  assert.equal(published, 1);
  failing = false;
  await advance(11_000);
  assert.equal(published, 2);
});
