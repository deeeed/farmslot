import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { WorkspaceIndexer } from '@farmslot/capabilities/workspace-index';
import type { ResourceKey } from '@farmslot/protocol/client-cache';

import { indexReaderId, WorkspaceIndexes } from './workspace-index.js';
import { type WorkspaceBinding, WorkspaceObservations } from './workspace-observations.js';

const key: ResourceKey = { family: 'workspace-index', slotId: 'slot-a' };
/** As `manual().open(id, …, keyed)` registers it. */
const readerOf = (id: string, keyed = id) =>
  indexReaderId(id, [{ family: 'workspace-index', slotId: keyed }]);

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
    observed: () => new Set([readerOf('q', 'slot-a')]),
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
  let observed = new Set([readerOf('q', 'slot-a')]);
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
    observed: () => new Set([readerOf('q', 'slot-a')]),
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

/** Lists and lookups that the test settles by hand, on mocked time. */
function manual(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const lists: Array<{ accept?: string; reply(revision: string): void; fail(): void }> = [];
  const observed = new Set<string>();
  const published: string[] = [];
  const watch = { changed: () => {}, closed: 0 };
  const indexes = new WorkspaceIndexes({
    list: (_target, { accept }) =>
      new Promise((resolve, reject) => {
        const reply = (revision: string) => resolve({ revision, source: 'git', truncated: false });
        lists.push({ accept, reply, fail: () => reject(new Error('disk gone')) });
      }),
    observed: () => observed,
    publish: (changed) => published.push(JSON.stringify(changed)),
    watch: async (_binding, listener) => {
      watch.changed = listener.changed;
      return { close: () => watch.closed++ };
    },
  });
  t.after(() => indexes.dispose());
  const turns = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await turns();
  };
  const binding: WorkspaceBinding = {
    root: '/w',
    sourceId: 'w',
    keys: [],
    current: async () => true,
  };
  const open = async (id: string, resolve = async () => ({ binding }), keyed = id) => {
    const reading = indexes.refresh(id, [{ family: 'workspace-index', slotId: keyed }], resolve);
    await turns();
    return reading;
  };
  return { advance, binding, indexes, lists, observed, open, published, turns, watch };
}

test('a file that appears while a slow list runs is listed after it', async (t) => {
  const { advance, indexes, lists, observed, turns, watch } = manual(t);
  observed.add(readerOf('q', 'slot-a'));
  const reading = indexes.refresh('q', [key], async () => ({
    binding: { root: '/w', sourceId: 'w', keys: [], current: async () => true },
  }));
  await turns();
  watch.changed();
  await advance(5_000);
  assert.equal(lists.length, 1, 'one list at a time');
  lists[0].reply('a');
  await reading;
  await turns();
  await advance(5_000);
  assert.equal(lists.length, 2);
});

test('an answer that comes after a newer list does not bring the old one back', async (t) => {
  const { advance, indexes, lists, observed, open, published, turns, watch } = manual(t);
  observed.add(readerOf('q'));
  const reading = open('q');
  await turns();
  lists[0].reply('a');
  await reading;
  const answer = indexes.answer('q', undefined);
  assert.equal(lists[1].accept, 'a');
  watch.changed();
  await advance(3_000);
  lists[2].reply('b');
  await turns();
  assert.equal(published.length, 1);
  lists[1].reply('a');
  await answer;
  assert.equal(published.length, 1);
  void indexes.answer('q', undefined);
  assert.equal(lists[3].accept, 'b');
});

test('a session that ended is dropped, and another in its directory stays current', async (t) => {
  const { advance, binding, lists, observed, open, published, turns, watch } = manual(t);
  let ended = false;
  const first = open('ended', async () => {
    if (ended) throw new Error('closed');
    return { binding };
  });
  await turns();
  lists[0].reply('a');
  await first;
  await open('live');
  observed.add(readerOf('live'));
  ended = true;
  watch.changed();
  await advance(3_000);
  assert.equal(lists.length, 2, 'the live session lists at once');
  lists[1].reply('b');
  await turns();
  assert.ok(published.some((id) => id.includes('live')));
});

test('refused and idle readers are let go, and the watch with the last one', async (t) => {
  const { advance, indexes, lists, observed, open, turns, watch } = manual(t);
  await assert.rejects(
    open('refused', async () => {
      throw new Error('not yours');
    }),
    /not yours/,
  );
  assert.equal(lists.length, 0);
  const reading = open('shown');
  await turns();
  lists[0].reply('a');
  await reading;
  await open('left');
  observed.add(readerOf('shown'));
  await advance(25 * 60_000);
  assert.deepEqual([indexes.holds('shown'), indexes.holds('left')], [true, false]);
  assert.equal(watch.closed, 0);
  observed.clear();
  await advance(25 * 60_000);
  assert.deepEqual([indexes.holds('shown'), watch.closed], [false, 1]);
});

test('a late answer is refused although the list went back to what it was', async (t) => {
  const { advance, indexes, lists, observed, open, published, turns, watch } = manual(t);
  observed.add(readerOf('q'));
  const reading = open('q');
  await turns();
  lists[0].reply('a');
  await reading;
  const answer = indexes.answer('q', undefined);
  for (const [at, revision] of ['b', 'a'].entries()) {
    watch.changed();
    await advance(3_000);
    lists[2 + at].reply(revision);
    await turns();
  }
  assert.equal(published.length, 2);
  lists[1].reply('x');
  await answer;
  assert.equal(published.length, 2);
  void indexes.answer('q', undefined);
  assert.equal(lists[4].accept, 'a');
});

test('two people who read one session are both told', async (t) => {
  const { advance, lists, observed, open, published, turns, watch } = manual(t);
  for (const who of ['owner', 'admin']) observed.add(readerOf('q', who));
  const reading = open('q', undefined, 'owner');
  await turns();
  lists[0].reply('a');
  await reading;
  await open('q', undefined, 'admin');
  watch.changed();
  await advance(3_000);
  lists[1].reply('b');
  await turns();
  assert.deepEqual(
    ['owner', 'admin'].map((who) => published.filter((id) => id.includes(who)).length),
    [1, 1],
  );
});

test('after a recovery the next change does not wait for the old retry', async (t) => {
  const { advance, lists, observed, open, turns, watch } = manual(t);
  observed.add(readerOf('q'));
  const reading = open('q');
  await turns();
  lists[0].reply('a');
  await reading;
  watch.changed();
  await advance(3_000);
  lists[1].fail();
  await turns();
  const again = open('q');
  await turns();
  lists[2].reply('a');
  await again;
  watch.changed();
  await advance(2_100);
  assert.equal(lists.length, 4);
});

test('a lookup that fails after a newer read succeeded changes nothing', async (t) => {
  const { advance, binding, indexes, lists, observed, open, published, turns, watch } = manual(t);
  observed.add(readerOf('q'));
  let refuse = () => {};
  let slow = false;
  const reading = open('q', async () => {
    if (slow) await new Promise((_resolve, reject) => (refuse = () => reject(new Error('old'))));
    return { binding };
  });
  await turns();
  lists[0].reply('a');
  await reading;
  slow = true;
  watch.changed();
  await advance(3_000);
  const again = open('q');
  await turns();
  lists[1].reply('a');
  await again;
  refuse();
  await turns();
  assert.equal(indexes.holds('q'), true);
  assert.deepEqual(published, []);
});

test('someone who left neither delays the others nor stays', async (t) => {
  const { advance, binding, lists, observed, open, published, turns, watch } = manual(t);
  let lookups = 0;
  let hang = false;
  const leaving = async () => {
    lookups++;
    if (hang) await new Promise(() => {});
    return { binding };
  };
  const reading = open('q', leaving, 'owner');
  await turns();
  lists[0].reply('a');
  await reading;
  await open('q', undefined, 'admin');
  // The owner's client is gone; the admin's still shows the list.
  observed.add(readerOf('q', 'admin'));
  await advance(6_000);
  hang = true;
  const before = lookups;
  watch.changed();
  await advance(3_000);
  lists[1].reply('b');
  await turns();
  assert.equal(lookups, before);
  assert.equal(published.filter((id) => id.includes('admin')).length, 1);
  await advance(25 * 60_000);
  const told = published.filter((id) => id.includes('owner')).length;
  watch.changed();
  await advance(3_000);
  lists[2].reply('c');
  await turns();
  assert.equal(published.filter((id) => id.includes('owner')).length, told, 'forgotten');
  assert.equal(published.filter((id) => id.includes('admin')).length, 2);
});
