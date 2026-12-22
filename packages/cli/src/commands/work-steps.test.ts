import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { inProcess } from './work.test-support.js';

const named = (...titles: string[]) => titles.flatMap((title) => ['--step', title]);

describe('farmslot work with named steps', () => {
  it('follows the printed commands from the first step to the end', async (t) => {
    const { work } = inProcess(t);
    const started = await work(['init', '--title', 'Ship', ...named('Plan it', 'Build', 'Test')]);
    const { id, steps, plan } = started.data.snapshot;
    assert.deepEqual(steps, [
      { id: 's1', title: 'Plan it', status: 'in_progress' },
      { id: 's2', title: 'Build', status: 'pending' },
      { id: 's3', title: 'Test', status: 'pending' },
    ]);
    assert.deepEqual(plan, { total: 3, done: 0, current: 'Plan it' });
    let { next } = started.data;
    const plans: unknown[] = [];
    for (const expected of [
      'step ID --if-seq 1 --step 1 --status done --next 2',
      'step ID --if-seq 2 --step 2 --status done --next 3',
      'step ID --if-seq 3 --step 3 --status done',
      'put ID --if-seq 4 --state done',
    ]) {
      assert.equal(next, `farmslot work ${expected.replace('ID', id)}`);
      const { code, data } = await work(next.split(' ').slice(2));
      assert.equal(code, 0);
      plans.push(data.snapshot.plan);
      ({ next } = data);
    }
    assert.deepEqual(plans, [
      { total: 3, done: 1, current: 'Build' },
      { total: 3, done: 2, current: 'Test' },
      { total: 3, done: 3 },
      { total: 3, done: 3 },
    ]);
  });

  it('starts nothing in a queued unit, and leaves the verdict after a failed step open', async (t) => {
    const { work } = inProcess(t);
    const queued = await work(['init', '--title', 'Q', '--state', 'queued', ...named('A', 'B')]);
    const { id } = queued.data.snapshot;
    assert.deepEqual(queued.data.snapshot.plan, { total: 2, done: 0 });
    assert.equal(
      queued.data.next,
      `farmslot work step ${id} --if-seq 1 --step 1 --status in_progress`,
    );
    const step = (seq: string, ...rest: string[]) => work(['step', id, '--if-seq', seq, ...rest]);
    await step('1', '--step', '1', '--status', 'failed');
    const last = await step('2', '--step', '2', '--status', 'skipped', '--note', 'Not needed');
    assert.deepEqual(last.data.snapshot.plan, { total: 2, done: 1 });
    assert.equal(last.data.snapshot.note, 'Not needed');
    assert.equal(last.data.next, `farmslot work put ${id} --if-seq 3 --state <state>`);
  });

  it('says what is wrong with a step call and how to correct it', async (t) => {
    const { work } = inProcess(t);
    const { id } = (await work(['init', '--title', 'S', ...named('A', 'B')])).data.snapshot;
    const scalar = (await work(['init', '--title', 'C', '--total', '2'])).data.snapshot.id;
    const step = `step ${id} --if-seq 1`;
    const cases: [string[], RegExp, string][] = [
      [[], /needs --step and --status/, `${step} --step <n> --status <status>`],
      [
        ['--step', '3', '--status', 'done'],
        /from 1 to 2, got 3/,
        `${step} --step <n> --status done`,
      ],
      [
        ['--step', '0', '--status', 'done'],
        /from 1 to 2, got 0/,
        `${step} --step <n> --status done`,
      ],
      [['--step', '1'], /--status must be one of/, `${step} --step 1 --status <status>`],
      [['--status', 'done'], /need --step/, `${step} --step <n> --status done`],
      [
        ['--step', '1', '--status', 'done', '--next', '1'],
        /another step/,
        `${step} --step 1 --status done --next <n>`,
      ],
      [
        ['--step', '1', '--status', 'done', '--done', '1'],
        /leave out --done/,
        `${step} --step 1 --status done`,
      ],
    ];
    for (const [flags, message, action] of cases) {
      const { code, error } = await work(['step', id, '--if-seq', '1', ...flags]);
      assert.equal(code, 2);
      assert.match(error.message, message);
      assert.equal(error.userAction, `farmslot work ${action}`);
    }
    // The two ways to report a plan never mix; the read shows the right next command.
    for (const args of [
      ['step', id, '--done', '1'],
      ['put', id, '--total', '4'],
      ['step', scalar, '--step', '1', '--status', 'done'],
    ]) {
      const { code, error } = await work([...args, '--if-seq', '1']);
      assert.equal(code, 3);
      assert.match(error.userAction, new RegExp(`^farmslot work read ${args[1]}`));
    }
    assert.equal((await work(['read', id])).data.snapshot.seq, 1);
  });

  it('caps the names at 20 and refuses counts next to them', async (t) => {
    const { work } = inProcess(t);
    const titles = Array.from({ length: 21 }, (_, index) => `Step ${index + 1}`);
    const over = await work(['init', '--title', 'Many', ...named(...titles)]);
    assert.equal(over.code, 2);
    assert.match(over.error.message, /at most 20 steps can be named, got 21/);
    assert.equal(over.error.userAction, 'farmslot work init --total 21 --title Many');
    const counted = await work(['init', '--title', 'Many', '--total', '9', ...named(...titles)]);
    assert.equal(counted.error.userAction, over.error.userAction);
    const full = await work(['init', '--title', 'Many', ...named(...titles.slice(1))]);
    assert.equal(full.data.snapshot.steps?.length, 20);
    for (const counts of [
      ['--total', '3'],
      ['--done', '0'],
      ['--current', 'A', '--total', '1'],
    ]) {
      const both = await work(['init', '--title', 'Both', ...counts, ...named('A')]);
      assert.equal(both.code, 2);
      assert.equal(both.error.userAction, 'farmslot work init --title Both --step A');
    }
  });
});
