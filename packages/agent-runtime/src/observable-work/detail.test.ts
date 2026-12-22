import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { type JsonObject, MAX_SNAPSHOT_BYTES } from './json.js';
import { proveWorkUnit } from './prove.js';
import { MAX_WORK_ASKS, parseWorkSnapshot, serializeWorkSnapshot } from './schema.js';
import { detailFields } from './steps.js';
import { createWorkUnit, putWorkUnit, replyToWorkUnit, resolveWorkUnit } from './store.js';
import { initial, question, temporaryDirectory } from './work.test-support.js';

// The optional context of a unit: step details, the decision log and what is said about a proof.

const step = (id: string, status: string, extra: JsonObject = {}): JsonObject => ({
  id,
  title: `Step ${id}`,
  status,
  ...extra,
});
const iso = (at: number) => new Date(at).toISOString();

describe('observable work question log', () => {
  it('has one open entry at most, and it is the question the unit asks', (t) => {
    const options = { root: temporaryDirectory(t) };
    const unit = createWorkUnit(initial(question), options);
    const parse = (asks: unknown) =>
      parseWorkSnapshot(Buffer.from(JSON.stringify({ ...unit, asks })));
    const [open] = unit.asks!;
    assert.deepEqual(parse([open]), unit);
    // An older writer opens `ask` and leaves the log alone.
    assert.equal(parse([{ ...open, status: 'resolved' }]).ask?.text, question.ask.text);
    assert.throws(() => parse([{ ...open, id: 'q9' }, open]), /one open entry/);
    assert.throws(() => parse([{ ...open, id: 'q2' }]), /must be the question in ask/);
    // A pending reply is a commit of its own; the entry keeps the revision that asked.
    const replied = replyToWorkUnit(unit.id, 1, 'keep', options);
    assert.deepEqual([replied.seq, replied.asks?.[0]?.id], [2, 'q1']);
    const renamed = { ...replied, asks: [{ ...open, id: 'q2' }] };
    assert.throws(
      () => parseWorkSnapshot(Buffer.from(JSON.stringify(renamed))),
      /must be the question in ask/,
    );
    assert.equal(
      resolveWorkUnit(unit.id, 2, 'accept', 'running', options).asks?.[0]?.chosen,
      'keep',
    );
    assert.throws(() => parse([{ ...open, prompt: 'Another?' }]), /must be the question in ask/);
    assert.throws(
      () => parse([{ ...open, options: { keep: 'Drop them', skip: 'Skip them' } }]),
      /must be the question in ask/,
    );
  });
});

describe('observable work step detail', () => {
  it('stamps when each step started and finished, and keeps a time the caller names', (t) => {
    let at = 1_000;
    const options = { root: temporaryDirectory(t), now: () => at };
    const { id, steps } = createWorkUnit(
      initial({ steps: [step('a', 'in_progress'), step('b', 'pending')] }),
      options,
    );
    assert.deepEqual(
      steps?.map(({ startedAt, finishedAt }) => [startedAt, finishedAt]),
      [
        [iso(1_000), undefined],
        [undefined, undefined],
      ],
    );
    const times = (seq: number, next: JsonObject[]) =>
      putWorkUnit(id, seq, { steps: next }, options).steps?.map(({ startedAt, finishedAt }) => [
        startedAt,
        finishedAt,
      ]);
    at = 2_000;
    // A writer that knows only id, title and status loses no time.
    assert.deepEqual(times(1, [step('a', 'done'), step('b', 'in_progress')]), [
      [iso(1_000), iso(2_000)],
      [iso(2_000), undefined],
    ]);
    at = 3_000;
    assert.deepEqual(times(2, [step('a', 'in_progress'), step('b', 'failed')]), [
      [iso(3_000), undefined],
      [iso(2_000), iso(3_000)],
    ]);
    at = 4_000;
    assert.deepEqual(
      times(3, [step('a', 'done', { finishedAt: iso(3_500) }), step('b', 'pending')]),
      [
        [iso(3_000), iso(3_500)],
        [undefined, undefined],
      ],
    );
  });

  it('adds evidence and files to the step in progress, once each', (t) => {
    const options = { root: temporaryDirectory(t) };
    const unit = createWorkUnit(
      initial({ steps: [step('a', 'done'), step('b', 'in_progress', { files: ['a.ts'] })] }),
      options,
    );
    const next = putWorkUnit(
      unit.id,
      1,
      (current) =>
        detailFields(current, { note: 'Green', evidence: ['12 pass'], files: ['a.ts', 'b.ts'] }),
      options,
    );
    assert.equal(next.note, 'Green');
    assert.deepEqual(
      [next.steps?.[1]?.evidence, next.steps?.[1]?.files],
      [['12 pass'], ['a.ts', 'b.ts']],
    );
    assert.equal(next.steps?.[0]?.evidence, undefined);
    assert.throws(() => detailFields({ seq: 1 }, { files: ['a.ts'] }), /no named steps/);
    assert.throws(() => detailFields(next, { step: 7, note: 'x' }), /there is no step 8/);
    const idle = { seq: 1, steps: [{ id: 'a', title: 'A', status: 'done' as const }] };
    assert.throws(() => detailFields(idle, { files: ['a.ts'] }), /no step is in progress/);
  });
});

describe('observable work decision log', () => {
  it('keeps a question from asked to resolved, and only the runtime writes it', (t) => {
    let at = 1_000;
    const options = { root: temporaryDirectory(t), now: () => at };
    const { id } = createWorkUnit(initial(), options);
    const { text: prompt, choices } = question.ask;
    const opened = putWorkUnit(id, 1, question, options);
    assert.deepEqual(opened.asks, [
      { id: 'q2', status: 'open', prompt, options: choices, at: iso(1_000) },
    ]);
    at = 2_000;
    replyToWorkUnit(id, 2, 'keep', options);
    const closed = resolveWorkUnit(id, 3, 'accept', 'running', options, { note: 'Keeping' });
    assert.deepEqual(closed.asks, [
      { id: 'q2', status: 'resolved', prompt, options: choices, chosen: 'keep', at: iso(2_000) },
    ]);
    assert.deepEqual([closed.ask, closed.note], [undefined, 'Keeping']);
    putWorkUnit(id, 4, question, options);
    const withdrawn = resolveWorkUnit(id, 5, 'withdraw', 'running', options);
    assert.deepEqual(
      withdrawn.asks?.map(({ id: q, status, chosen }) => [q, status, chosen]),
      [
        ['q2', 'resolved', 'keep'],
        ['q5', 'resolved', undefined],
      ],
    );
    assert.throws(() => putWorkUnit(id, 6, { asks: null }, options), /cannot set asks/);
  });

  it('forgets the oldest questions rather than refuse a write', (t) => {
    const options = { root: temporaryDirectory(t) };
    const big = (n: number) => ({
      state: 'blocked',
      ask: { text: `${n} ${'x'.repeat(500)}`, choices: { a: 'é'.repeat(120), b: 'è'.repeat(120) } },
    });
    let { id, seq, asks } = createWorkUnit(
      initial({ ext: { 'org.example.fill': { pad: 'y'.repeat(6_000) } } }),
      options,
    );
    for (let n = 1; n <= MAX_WORK_ASKS + 2; n++) {
      ({ seq } = putWorkUnit(id, seq, big(n), options));
      const closed = resolveWorkUnit(id, seq, 'withdraw', 'running', options);
      ({ seq, asks } = closed);
      assert.ok(serializeWorkSnapshot(closed).byteLength <= MAX_SNAPSHOT_BYTES);
    }
    assert.ok(asks && asks.length > 1 && asks.length < MAX_WORK_ASKS);
    assert.match(asks.at(-1)!.prompt, /^14 /);
  });
});

describe('observable work proof detail', () => {
  it('collects the checks of one commit and starts over on the next', async (t) => {
    const home = temporaryDirectory(t);
    const repo = path.join(home, 'repo');
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: home,
        env: { PATH: process.env.PATH, HOME: home },
        encoding: 'utf8',
      }).trim();
    const commit = () =>
      git(
        ...['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com'],
        ...['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x'],
      );
    git('init', '-q', repo);
    writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
    git('-C', repo, 'add', 'tracked.txt');
    commit();
    const options = { root: path.join(home, 'root') };
    const { id } = createWorkUnit(initial({ steps: [step('a', 'in_progress')] }), options);
    const run = { cwd: repo, recorder: 'test.recorder' };
    const first = await proveWorkUnit(
      id,
      1,
      {
        ...run,
        argv: ['true'],
        check: 'unit',
        report: { breakPaths: { caught: 2, total: 2 }, reviewVerdict: 'approved' },
        detail: { evidence: ['unit: pass'] },
      },
      options,
    );
    assert.deepEqual(first.snapshot.steps?.[0]?.evidence, ['unit: pass']);
    const second = await proveWorkUnit(
      id,
      2,
      { ...run, argv: ['sh', '-c', 'exit 4'], check: 'lint' },
      options,
    );
    assert.deepEqual(second.snapshot.proof, {
      format: first.snapshot.proof?.format,
      digest: second.digest,
      headSha: git('-C', repo, 'rev-parse', 'HEAD'),
      checks: [
        { name: 'unit', status: 'pass' },
        { name: 'lint', status: 'fail', detail: 'exit code 4' },
      ],
      breakPaths: { caught: 2, total: 2 },
      reviewVerdict: 'approved',
    });
    writeFileSync(path.join(repo, 'tracked.txt'), 'two\n');
    const dirty = await proveWorkUnit(id, 3, { ...run, argv: ['true'], check: 'lint' }, options);
    assert.deepEqual(dirty.snapshot.proof?.checks?.at(-1), {
      name: 'lint',
      status: 'warn',
      detail: 'ran on uncommitted changes',
    });
    git('-C', repo, 'checkout', '-q', 'tracked.txt');
    commit();
    const moved = await proveWorkUnit(id, 4, { ...run, argv: ['true'], check: 'unit' }, options);
    assert.deepEqual(moved.snapshot.proof?.checks, [{ name: 'unit', status: 'pass' }]);
    assert.equal(moved.snapshot.proof?.reviewVerdict, undefined);
  });

  it('refuses details outside their limits', () => {
    const parse = (fields: object) =>
      parseWorkSnapshot(
        Buffer.from(
          JSON.stringify({ v: 1, id: 'a'.repeat(32), seq: 1, at: 1, ...initial(), ...fields }),
        ),
      );
    const proof = { format: 'org.example.report', digest: `sha256:${'5d'.repeat(32)}` };
    const one = (extra: JsonObject) => ({
      plan: { total: 1, done: 0 },
      steps: [step('a', 'pending', extra)],
    });
    const open = {
      id: 'q1',
      status: 'open',
      prompt: '?',
      options: { a: 'A', b: 'B' },
      at: iso(1),
    };
    const cases: [object, RegExp][] = [
      [one({ note: '' }), /note as text/],
      [one({ startedAt: 'yesterday' }), /startedAt as a UTC time/],
      [one({ startedAt: '2026-13-45T99:00:00Z' }), /startedAt as a UTC time/],
      [one({ evidence: [] }), /evidence as a list of 1 to 8/],
      [one({ files: Array.from({ length: 21 }, (_, n) => `f${n}`) }), /files as a list of 1 to 20/],
      [{ proof: { ...proof, headSha: 'abc1234' } }, /headSha as a full commit id/],
      [{ proof: { ...proof, breakPaths: { caught: 3, total: 2 } } }, /more than its total/],
      [{ proof: { ...proof, reviewVerdict: 'fine' } }, /reviewVerdict as one of/],
      [{ asks: [open] }, /an open entry in asks requires ask/],
      [{ asks: [{ ...open, status: 'resolved', chosen: 'c' }] }, /asks.chosen/],
    ];
    for (const [fields, message] of cases) assert.throws(() => parse(fields), message);
  });
});
