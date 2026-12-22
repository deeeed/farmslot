import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import type { JsonObject } from './json.js';
import { withFileLock } from './lock.js';
import {
  createWorkUnit,
  putWorkUnit,
  readWorkCollection,
  readWorkUnit,
  replyToWorkUnit,
  resolveWorkUnit,
} from './store.js';
import { initial, question, raceWorkers, temporaryDirectory } from './work.test-support.js';

describe('observable work store', () => {
  it('creates one private unit and advances seq by one per real change', (t) => {
    const root = path.join(temporaryDirectory(t), 'new', 'root');
    let now = 1000;
    const options = { root, now: () => now };
    const created = createWorkUnit(initial({ plan: { total: 3, done: 0 } }), options);
    assert.match(created.id, /^[0-9a-f]{32}$/);
    assert.equal(created.seq, 1);
    assert.equal(created.progressAt, 1000);
    // The producer's clock may go backward; only seq orders a unit.
    now = 500;
    const noted = putWorkUnit(created.id, 1, { note: 'Reading' }, options);
    assert.deepEqual([noted.seq, noted.at, noted.progressAt], [2, 500, 1000]);
    const stepped = putWorkUnit(created.id, 2, { plan: { total: 3, done: 1 } }, options);
    assert.deepEqual([stepped.seq, stepped.progressAt], [3, 500]);
    assert.deepEqual(readWorkUnit(root, created.id).snapshot, stepped);
    assert.deepEqual(readdirSync(path.join(root, created.id)).sort(), ['owner.lock', 'work.json']);
  });

  it('refuses immutable fields, heartbeats, illegal states and edits of a final unit', (t) => {
    const options = { root: temporaryDirectory(t) };
    const { id } = createWorkUnit(initial({ plan: { total: 3, done: 1 } }), options);
    const forbidden: JsonObject[] = [
      { id: 'a'.repeat(32) },
      { v: 1 },
      { seq: 9 },
      { at: 9 },
      { producer: 'org.other' },
      { parent: 'a'.repeat(32) },
      { last: { q: 1 } },
      { ask: { ...question.ask, reply: 'keep' }, state: 'blocked' },
    ];
    for (const fields of forbidden)
      assert.throws(() => putWorkUnit(id, 1, fields, options), { exitCode: 2 });
    for (const [fields, message] of [
      [{}, /nothing changed/],
      [{ state: 'running' }, /nothing changed/],
      [{ plan: { total: 3, done: 1 } }, /nothing changed/],
      [{ progressAt: 5 }, /progressAt moves only/],
      [{ note: 'Still here', progressAt: 5 }, /progressAt moves only/],
      [{ state: 'queued' }, /cannot go from running to queued/],
    ] as const)
      assert.throws(() => putWorkUnit(id, 1, fields, options), { exitCode: 3, message });
    assert.equal(readWorkUnit(options.root, id).snapshot.seq, 1);
    let reads = 0;
    const shifting = {
      state: 'blocked',
      get ask() {
        reads += 1;
        return reads === 1 ? question.ask : { ...question.ask, reply: 'keep' };
      },
    };
    const asked = putWorkUnit(id, 1, () => shifting, options);
    assert.deepEqual([asked.ask?.reply, reads], [undefined, 1]);
    resolveWorkUnit(id, 2, 'withdraw', 'done', options);
    for (const state of ['running', 'blocked', 'failed', 'done'])
      assert.throws(() => putWorkUnit(id, 3, { state, note: 'Again' }, options), {
        exitCode: 3,
        message: /final; reopening means a new unit/,
      });
  });

  it('derives the plan from named steps and never takes both', (t) => {
    const root = temporaryDirectory(t);
    let at = 1_000;
    const options = { root, now: () => at };
    const step = (id: string, status: string) => ({ id, title: `Step ${id}`, status });
    const steps = [step('a', 'in_progress'), step('b', 'pending'), step('c', 'pending')];
    const unit = createWorkUnit(initial({ steps }), options);
    assert.deepEqual(unit.plan, { total: 3, done: 0, current: 'Step a' });
    assert.equal(unit.progressAt, 1_000);
    at = 2_000;
    const moved = putWorkUnit(
      unit.id,
      1,
      { steps: [step('a', 'done'), step('b', 'skipped'), step('c', 'failed')] },
      options,
    );
    // Skipped work needs nothing more; failed work does.
    assert.deepEqual(moved.plan, { total: 3, done: 2 });
    assert.equal(moved.progressAt, 2_000);
    const both: JsonObject[] = [
      { plan: { total: 3, done: 3 } },
      { plan: null },
      { plan: { total: 1, done: 0 }, steps: [step('a', 'pending')] },
    ];
    for (const fields of both)
      assert.throws(() => putWorkUnit(unit.id, 2, fields, options), {
        exitCode: 3,
        message: /plan follows from the named steps/,
      });
    assert.throws(() => createWorkUnit(initial({ steps, plan: { total: 3, done: 0 } }), options), {
      exitCode: 2,
      message: /plan follows from the named steps/,
    });
    const untouched = putWorkUnit(unit.id, 2, { note: 'Same steps' }, options);
    assert.deepEqual([untouched.steps, untouched.plan], [moved.steps, moved.plan]);
    // Without its steps the unit counts by itself again.
    const scalar = putWorkUnit(unit.id, 3, { steps: null, plan: { total: 9, done: 2 } }, options);
    assert.deepEqual([scalar.steps, scalar.plan], [undefined, { total: 9, done: 2 }]);
  });

  it('keeps extensions it does not know', (t) => {
    const options = { root: temporaryDirectory(t) };
    const foreign = { 'org.unknown.tool': { deep: { list: [1, 'two'] } } };
    const { id } = createWorkUnit(initial({ ext: foreign }), options);
    const added = putWorkUnit(id, 1, { ext: { 'org.example.agent': { a: 1 } } }, options);
    assert.deepEqual(added.ext, { ...foreign, 'org.example.agent': { a: 1 } });
    const removed = putWorkUnit(id, 2, { ext: { 'org.example.agent': null }, note: 'x' }, options);
    assert.deepEqual(removed.ext, foreign);
    assert.throws(() => putWorkUnit(id, 3, { ext: null }, options), { exitCode: 2 });
  });

  it('freezes everything while a question is open', (t) => {
    const options = { root: temporaryDirectory(t) };
    const { id } = createWorkUnit(initial(), options);
    const asked = putWorkUnit(id, 1, question, options);
    const cost = { usd: 1, basis: 'metered' };
    const edits: JsonObject[] = [{ note: 'x' }, { cost }, { plan: { total: 2, done: 1 } }];
    const states: JsonObject[] = [
      { state: 'done' },
      { state: 'cancelled' },
      { state: 'running', ask: null },
    ];
    for (const fields of [...edits, ...states])
      assert.throws(() => putWorkUnit(id, 2, fields, options), {
        exitCode: 3,
        message: /question is open/,
      });
    const erase = (current: { ask?: unknown }) => {
      delete current.ask;
      return { state: 'running' };
    };
    assert.throws(() => putWorkUnit(id, 2, erase, options), /question is open/);
    assert.throws(() => replyToWorkUnit(id, 2, 'other', options), { exitCode: 2 });
    assert.throws(() => resolveWorkUnit(id, 2, 'accept', 'running', options), /no reply to accept/);
    const replied = replyToWorkUnit(id, 2, 'keep', options);
    assert.deepEqual(
      { ...replied, at: 0 },
      { ...asked, seq: 3, at: 0, ask: { ...asked.ask, reply: 'keep' } },
    );
    assert.throws(() => replyToWorkUnit(id, 2, 'keep', options), { exitCode: 3 });
    assert.throws(() => replyToWorkUnit(id, 3, 'keep', options), /already has a reply/);
    assert.throws(() => putWorkUnit(id, 3, { state: 'done' }, options), /question is open/);
    assert.throws(() => resolveWorkUnit(id, 3, 'withdraw', 'running', options), /arrived first/);
    assert.throws(() => resolveWorkUnit(id, 3, 'accept', 'queued', options), /cannot go from/);
    assert.throws(() => resolveWorkUnit(id, 3, 'accept', 'cancelled', options), /use reject/);
    const settled = resolveWorkUnit(id, 3, 'accept', 'running', options);
    assert.deepEqual(
      [settled.seq, settled.state, settled.last, settled.ask],
      [4, 'running', { q: 2, accepted: 'keep' }, undefined],
    );
    putWorkUnit(id, 4, question, options);
    replyToWorkUnit(id, 5, 'skip', options);
    const rejected = resolveWorkUnit(id, 6, 'reject', 'cancelled', options);
    assert.deepEqual([rejected.state, rejected.last], ['cancelled', { q: 5 }]);
    assert.throws(() => replyToWorkUnit(id, 7, 'keep', options), { exitCode: 3 });
  });

  it('reports an unknown commit when the directory sync fails, and leaves the unit readable', (t) => {
    const options = { root: temporaryDirectory(t) };
    const { id } = createWorkUnit(initial(), options);
    const failingSync = {
      ...options,
      io: {
        syncDirectory() {
          throw Object.assign(new Error('disk gone'), { code: 'EIO' });
        },
      },
    };
    assert.throws(() => putWorkUnit(id, 1, { note: 'maybe' }, failingSync), {
      exitCode: 5,
      commitUnknown: true,
      details: { id },
    });
    assert.equal(readWorkUnit(options.root, id).snapshot.seq, 2);
    assert.throws(() => putWorkUnit(id, 1, { note: 'maybe' }, options), { exitCode: 3 });
  });

  it('answers busy without writing, for both ways of taking the lock', (t) => {
    const root = temporaryDirectory(t);
    const { id } = createWorkUnit(initial(), { root });
    const native = process.platform === 'darwin' ? (['native'] as const) : [];
    for (const holder of ['helper', ...native] as const)
      for (const lockStrategy of ['helper', ...native] as const)
        withFileLock(
          path.join(root, id, 'owner.lock'),
          () =>
            assert.throws(
              () => putWorkUnit(id, 1, { note: 'x' }, { root, lockTimeoutMs: 30, lockStrategy }),
              { exitCode: 4 },
            ),
          { strategy: holder },
        );
    // A lock file left on disk is not a held lock.
    assert.equal(putWorkUnit(id, 1, { note: 'x' }, { root, lockStrategy: 'helper' }).seq, 2);
  });

  it('refuses links, special entries and missing or corrupt data', (t) => {
    const directory = temporaryDirectory(t);
    const root = path.join(directory, 'root');
    const options = { root };
    const units = Array.from({ length: 5 }, () => createWorkUnit(initial(), options).id);
    const [linkedFile, linkedUnit, corrupt, pipe, good] = units as [
      string,
      string,
      string,
      string,
      string,
    ];
    renameSync(path.join(root, linkedFile, 'work.json'), path.join(directory, 'outside.json'));
    symlinkSync(path.join(directory, 'outside.json'), path.join(root, linkedFile, 'work.json'));
    renameSync(path.join(root, linkedUnit), path.join(directory, 'outside'));
    symlinkSync(path.join(directory, 'outside'), path.join(root, linkedUnit));
    writeFileSync(path.join(root, corrupt, 'work.json'), '{"v":1');
    // A pipe must be refused, not waited on.
    rmSync(path.join(root, pipe, 'work.json'));
    execFileSync('mkfifo', [path.join(root, pipe, 'work.json')]);
    // Neither an unfinished creation nor a leftover temporary file is a unit.
    mkdirSync(path.join(root, 'f'.repeat(32)));
    writeFileSync(path.join(root, good, 'work.json.0000.tmp'), '{');
    const entries = new Map(readWorkCollection(root).map((entry) => [entry.id, entry]));
    assert.deepEqual([...entries.keys()].sort(), [...units].sort());
    for (const id of [linkedFile, linkedUnit, corrupt, pipe]) {
      assert.ok('error' in entries.get(id)!, id);
      assert.throws(() => putWorkUnit(id, 1, { note: 'x' }, options), { exitCode: 2 });
    }
    assert.ok('snapshot' in entries.get(good)!);
    rmSync(path.join(root, good, 'work.json'));
    assert.throws(() => putWorkUnit(good, 1, { note: 'x' }, options), { exitCode: 2 });
    assert.throws(() => putWorkUnit('0'.repeat(32), 1, { note: 'x' }, options), { exitCode: 2 });
    assert.throws(() => readWorkUnit(root, '../outside'), { exitCode: 2 });
  });
});

describe('observable work public surface', () => {
  it('offers no way around the decision rules', async () => {
    assert.ok(!('mutateWorkUnit' in (await import('./index.js'))));
  });
  it('refuses the macOS lock elsewhere instead of locking nothing', (t) => {
    const root = temporaryDirectory(t);
    const { id } = createWorkUnit(initial(), { root });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    t.after(() => Object.defineProperty(process, 'platform', platform));
    assert.throws(
      () => withFileLock(path.join(root, id, 'owner.lock'), () => {}, { strategy: 'native' }),
      /works only on macOS/,
    );
  });
});

describe('observable work under contention', () => {
  const count = (results: { exitCode?: number }[], exitCode: number) =>
    results.filter((result) => result.exitCode === exitCode).length;

  it('lets exactly one of 24 writer processes commit against one seq', async (t) => {
    const root = temporaryDirectory(t);
    const { id } = createWorkUnit(initial(), { root });
    const results = await raceWorkers(
      t,
      Array.from({ length: 24 }, (_, index) => ({
        root,
        id,
        seq: 1,
        verb: 'put' as const,
        value: `writer ${index}`,
        // Both lock implementations must exclude each other.
        ...(index % 4 === 0 ? { strategy: 'helper' as const } : {}),
      })),
    );
    assert.deepEqual([count(results, 0), count(results, 3)], [1, 23]);
    assert.equal(readWorkUnit(root, id).snapshot.seq, 2);
    assert.deepEqual(readdirSync(path.join(root, id)).sort(), ['owner.lock', 'work.json']);
  });

  it('records one outcome when replies race each other and a withdrawal', async (t) => {
    const root = temporaryDirectory(t);
    const open = () => {
      const { id } = createWorkUnit(initial(question), { root });
      return { root, id, seq: 1 };
    };
    const replies = open();
    const withdrawal = open();
    const [first, second, third, fourth] = await raceWorkers(t, [
      { ...replies, verb: 'reply', value: 'keep' },
      { ...replies, verb: 'reply', value: 'skip' },
      { ...withdrawal, verb: 'reply', value: 'keep' },
      { ...withdrawal, verb: 'resolve', value: '' },
    ]);
    assert.deepEqual([first!.exitCode, second!.exitCode].sort(), [0, 3]);
    const { ask } = readWorkUnit(root, replies.id).snapshot;
    assert.equal(ask?.reply, first!.exitCode === 0 ? 'keep' : 'skip');
    assert.deepEqual([third!.exitCode, fourth!.exitCode].sort(), [0, 3]);
    const settled = readWorkUnit(root, withdrawal.id).snapshot;
    assert.equal(settled.seq, 2);
    assert.equal(settled.ask?.reply, third!.exitCode === 0 ? 'keep' : undefined);
    assert.deepEqual(settled.last, third!.exitCode === 0 ? undefined : { q: 1 });
  });

  it('survives an owner killed on either side of the rename and before it can answer', async (t) => {
    const root = temporaryDirectory(t);
    const points = ['before-rename', 'after-rename', 'before-acknowledgement'] as const;
    const ids = points.map(() => createWorkUnit(initial(), { root }).id);
    const results = await raceWorkers(
      t,
      points.map((dieAt, index) => ({
        root,
        id: ids[index]!,
        seq: 1,
        verb: 'put' as const,
        value: 'from the dead',
        dieAt,
      })),
    );
    for (const [index, point] of points.entries()) {
      const id = ids[index]!;
      assert.equal(results[index]!.signal, 'SIGKILL');
      const seq = point === 'before-rename' ? 1 : 2;
      assert.equal(readWorkUnit(root, id).snapshot.seq, seq, point);
      const leftovers = readdirSync(path.join(root, id)).filter((name) => name.endsWith('.tmp'));
      assert.equal(leftovers.length, point === 'before-rename' ? 1 : 0);
      // The dead owner's lock went with it, and its temporary file is never promoted.
      assert.equal(
        putWorkUnit(id, seq, { note: 'next' }, { root, lockTimeoutMs: 50 }).seq,
        seq + 1,
      );
      assert.match(readFileSync(path.join(root, id, 'work.json'), 'utf8'), /"note":"next"/);
    }
  });
});
