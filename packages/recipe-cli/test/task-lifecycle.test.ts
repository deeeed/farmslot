import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  changedLines,
  readTaskView,
  renderAcceptanceLines,
  renderTaskView,
  runStatusWatch,
} from '../src/harness/commands/status-watch.js';
import type { TaskRunLifecycle } from '../src/harness/task-run.js';
import { collectTaskView } from '../src/harness/task-view.js';

function task(t: TestContext, branch: string, surface = 'farmslot') {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'task-lifecycle-'));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const dir = path.join(target, 'temp/tasks/dev/task');
  fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', branch, target]);
  fs.writeFileSync(path.join(target, 'seed'), 'seed');
  const git = (args: string[]) => execFileSync('git', ['-C', target, ...args], { stdio: 'ignore' });
  git(['add', 'seed']);
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'test: fixture',
  ]);
  fs.writeFileSync(
    path.join(dir, 'inputs/handoff.json'),
    JSON.stringify({
      schemaVersion: 1,
      surface,
      attemptId: 'run-1',
      project: 'example',
      startedAt: new Date().toISOString(),
      task: { ticket: 'TAT-4475', title: 'Status' },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'inputs/recipe-binding.json'),
    JSON.stringify({ identity: { target }, checkoutRoot: target }),
  );
  fs.writeFileSync(
    path.join(dir, 'SIGNAL.json'),
    JSON.stringify({ status: 'complete', timestamp: new Date().toISOString() }),
  );
  return { target, dir };
}

for (const branch of ['feat/tat-4475-pixel6-profile', 'comparison/profile-a']) {
  test(`the recorded checkout binding owns a completed worker on ${branch} while its run reviews`, (t) => {
    const { target, dir } = task(t, branch);
    const view = collectTaskView(target, dir, Date.now(), {
      id: 'run-1',
      project: 'example',
      status: 'reviewing',
      terminal: false,
    });
    assert.equal(view.activity.ongoing, true);
    assert.equal(view.run?.status, 'reviewing');
    assert.equal('branchCarriesTicket' in view.activity, false);
  });
}

test('a binding to a different checkout is not ongoing even with a matching ticket branch', (t) => {
  const { target, dir } = task(t, 'feat/TAT-4475', 'skill');
  fs.writeFileSync(
    path.join(dir, 'SIGNAL.json'),
    JSON.stringify({ status: 'running', timestamp: new Date().toISOString() }),
  );
  fs.writeFileSync(
    path.join(dir, 'inputs/recipe-binding.json'),
    JSON.stringify({ identity: { target: path.join(target, 'other') } }),
  );
  assert.deepEqual(collectTaskView(target, dir, Date.now()).activity.reason, 'foreign-task');
});

test('managed worker completion with unavailable lifecycle is unknown, not finished', (t) => {
  const { target, dir } = task(t, 'comparison/a');
  assert.equal(collectTaskView(target, dir, Date.now()).activity.reason, 'run-unavailable');
});

test('parent completion and skill-only worker completion keep their normal terminal result', (t) => {
  const { target, dir } = task(t, 'comparison/a');
  const done = collectTaskView(target, dir, Date.now(), {
    id: 'run-1',
    project: 'example',
    status: 'done',
    terminal: true,
  });
  assert.equal(done.activity.ongoing, false);
  assert.equal(done.run?.status, 'done');
  const skill = task(t, 'comparison/b', 'skill');
  assert.equal(collectTaskView(skill.target, skill.dir, Date.now()).activity.reason, 'finished');
});

test('the same watch follows reviewing and fixing after worker completion until the run ends', async (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  let state: TaskRunLifecycle = {
    id: 'run-1',
    project: 'example',
    status: 'reviewing',
    terminal: false,
  };
  let opens = 0,
    closes = 0,
    ticks = 0;
  const frames: string[] = [];
  await runStatusWatch(
    { target, taskDir: dir, json: true, watch: true },
    {
      now: () => Date.now(),
      isTty: false,
      write: (text) => frames.push(text),
      observeRun: async () => {
        opens++;
        return {
          current: () => state,
          close: async () => {
            closes++;
          },
        };
      },
      wait: async () => {
        ticks++;
        assert.ok(ticks < 3);
        state = { ...state, status: ticks === 1 ? 'fixing' : 'done', terminal: ticks === 2 };
      },
    },
  );
  assert.equal(opens, 1);
  assert.equal(closes, 1);
  assert.equal(ticks, 2);
  assert.deepEqual(
    frames.map((line) => JSON.parse(line).run.status),
    ['reviewing', 'fixing', 'done'],
  );
});

test('a watch retains the bound run through task-file cleanup while review continues', async (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  let state: TaskRunLifecycle = {
    id: 'run-1',
    project: 'example',
    status: 'reviewing',
    terminal: false,
  };
  let ticks = 0;
  const frames: string[] = [];
  await runStatusWatch(
    { target, json: true, watch: true },
    {
      now: () => Date.now(),
      isTty: false,
      write: (text) => frames.push(text),
      observeRun: async () => ({ current: () => state, close: async () => {} }),
      wait: async () => {
        ticks++;
        assert.ok(ticks < 3, 'lost the bound run after cleanup');
        if (ticks === 1) fs.rmSync(dir, { recursive: true, force: true });
        else state = { ...state, status: 'done', terminal: true };
      },
    },
  );
  assert.equal(ticks, 2);
  assert.equal(JSON.parse(frames.at(-1)!).run.status, 'done');
});

test('status shows the approved plan a task was started with', (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true });
  const plan =
    '# T-1 · fix-bug\nApproved by @engineer · 2026-11-12 · planned against origin/main@abc1234\n';
  fs.writeFileSync(path.join(dir, 'inputs', 'plan.md'), plan);
  const view = collectTaskView(target, dir, Date.now());
  assert.equal(view.plan?.approvedBy, '@engineer');
  assert.equal(view.plan?.base, 'origin/main@abc1234');
  assert.equal(view.plan?.sha256, createHash('sha256').update(plan).digest('hex'));
  assert.equal(view.plan?.approved, false);
  assert.match(
    renderTaskView(view, 'status', true).join('\n'),
    /plan not matching its approval inputs\/plan\.md/,
  );
  const sha = createHash('sha256').update(plan).digest('hex');
  fs.appendFileSync(
    path.join(dir, 'TASK.md'),
    `\n## Approved plan\n\nThe engineer approved \`inputs/plan.md\` (sha256 ${sha}) for this task.\n`,
  );
  const approved = collectTaskView(target, dir, Date.now());
  assert.equal(approved.plan?.approved, true);
  assert.match(
    renderTaskView(approved, 'status', true).join('\n'),
    /plan approved inputs\/plan\.md · sha [0-9a-f]{8} · by @engineer · base origin\/main@abc1234/,
  );
});

test('the watch keeps each acceptance criterion to one line of the terminal', () => {
  const view = {
    acceptance: [
      {
        id: 'AC-1',
        text: 'first line\nsecond line that is long enough to need cutting here',
        status: null,
      },
    ],
  };
  const [, row] = renderAcceptanceLines(view, 50);
  const plain = row!.replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(!plain.includes('\n'), plain);
  assert.ok([...plain].length <= 50, plain);
  assert.match(plain, /…$/);
  assert.match(
    renderAcceptanceLines(view)[1]!,
    /second line that is long enough to need cutting here/,
  );
});

test('an unavailable lifecycle is explicit without treating the worker signal as run completion', (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  const text = renderTaskView(collectTaskView(target, dir, Date.now()), 'status').join('\n');
  assert.match(text, /lifecycle unavailable/);
  assert.doesNotMatch(text, /no ongoing task detected/);
});

test('lifecycle updates for a different binding never turn this task into an ongoing run', (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  const view = collectTaskView(target, dir, Date.now(), {
    id: 'other',
    project: 'example',
    status: 'reviewing',
    terminal: false,
  });
  assert.equal(view.activity.reason, 'run-unavailable');
});

test('one-shot views use and close the same lifecycle source', async (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  let closed = false;
  const view = await readTaskView(target, dir, Date.now(), async () => ({
    current: () => ({ id: 'run-1', project: 'example', status: 'reviewing', terminal: false }),
    close: async () => {
      closed = true;
    },
  }));
  assert.equal(view.run?.status, 'reviewing');
  assert.equal(view.activity.ongoing, true);
  assert.equal(closed, true);
});

test('a new bound run is a new watch context even when its path and phase match', (t) => {
  const { target, dir } = task(t, 'comparison/profile');
  const first = collectTaskView(target, dir, Date.now(), {
    id: 'run-1',
    project: 'example',
    status: 'reviewing',
    terminal: false,
  });
  const next = { ...first, run: { ...first.run!, id: 'run-2' } };
  assert.ok(changedLines(first, next).length > 0);
});

test('checkout ownership uses the recorded checkout root when the runtime target is a nested app', (t) => {
  const { target, dir } = task(t, 'comparison/nested');
  fs.writeFileSync(
    path.join(dir, 'inputs/recipe-binding.json'),
    JSON.stringify({ checkoutRoot: target, identity: { target: path.join(target, 'apps/site') } }),
  );
  for (const selected of [target, path.join(target, 'apps/site')]) {
    fs.mkdirSync(selected, { recursive: true });
    const view = collectTaskView(selected, dir, Date.now(), {
      id: 'run-1',
      project: 'example',
      status: 'reviewing',
      terminal: false,
    });
    assert.equal(view.binding?.matchesCheckout, true);
    assert.equal(view.activity.ongoing, true);
  }
});

test('standalone skill and fast views add no lifecycle process', async (t) => {
  const skill = task(t, 'comparison/skill', 'skill');
  const connect = async () => assert.fail('unexpected lifecycle observation');
  assert.equal(
    (await readTaskView(skill.target, skill.dir, Date.now(), connect)).activity.reason,
    'finished',
  );
  const managed = task(t, 'comparison/fast');
  const frames: string[] = [];
  await runStatusWatch(
    { target: managed.target, taskDir: managed.dir, json: true, watch: false, fast: true },
    {
      now: () => Date.now(),
      isTty: false,
      write: (text) => frames.push(text),
      observeRun: connect,
      wait: async () => assert.fail('one-shot waited'),
    },
  );
  assert.equal(JSON.parse(frames[0]).activity.reason, 'run-unavailable');
});

test("the task view shows only the worker checklist's child units, not a reviewer's on the same step", (t) => {
  const { target, dir } = task(t, 'feat/TAT-4769');
  fs.writeFileSync(path.join(dir, 'CHECKLIST.md'), '# Task\n\n- [ ] 1. Build.\n- [ ] 2. Test.\n');
  fs.mkdirSync(path.join(dir, 'subtasks'));
  const unit = (id: string, checklist: string) => ({
    id,
    parent: { checklist, stepNumber: 2 },
    checklist: `subtasks/${id}.md`,
    signal: `subtasks/${id}-SIGNAL.json`,
    source: { kind: 'inline' },
    registeredAt: new Date().toISOString(),
  });
  fs.writeFileSync(
    path.join(dir, 'subtasks/index.json'),
    JSON.stringify({
      schemaVersion: 1,
      units: [unit('worker-check', 'CHECKLIST.md'), unit('perps-review', 'REVIEW.rev-1.md')],
    }),
  );
  for (const id of ['worker-check', 'perps-review']) {
    fs.writeFileSync(path.join(dir, `subtasks/${id}.md`), '- [ ] 1. Row.\n');
    fs.writeFileSync(path.join(dir, `subtasks/${id}-SIGNAL.json`), '{"status":"running"}');
  }
  const view = collectTaskView(target, dir, Date.now());
  assert.deepEqual(
    view.subtasks.map((entry) => entry.id),
    ['worker-check'],
  );
});

test('status counts a criterion as proven only for a clean run on the checkout HEAD', (t) => {
  const { target, dir } = task(t, 'fix/proof-source');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', target, ...args], { encoding: 'utf8' }).trim();
  const attempt = 'artifacts/recipe-runs/attempt-1';
  fs.mkdirSync(path.join(dir, attempt), { recursive: true });
  const ledger = path.join(dir, 'artifacts/acceptance-status.json');
  fs.writeFileSync(
    ledger,
    JSON.stringify({
      schemaVersion: 1,
      criteria: [
        {
          id: 'AC-1',
          text: 'It works',
          verdict: 'proven',
          evidence: [`${attempt}/trace.json`],
          recipeNodes: ['check'],
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  const recorded = fs.readFileSync(ledger, 'utf8');
  // The two fields the runner records, observed from the real checkout.
  const recordRun = () =>
    fs.writeFileSync(
      path.join(dir, attempt, 'summary.json'),
      JSON.stringify({
        sourceCommit: git('rev-parse', 'HEAD'),
        sourceDirty: git('status', '--porcelain', '--untracked-files=no') !== '',
      }),
    );
  const row = () => collectTaskView(target, dir, Date.now()).acceptance![0]!.status!;

  recordRun();
  assert.equal(row().verdict, 'proven');

  fs.writeFileSync(path.join(target, 'seed'), 'uncommitted');
  recordRun();
  assert.equal(row().verdict, 'weak');
  assert.match(row().note!, /uncommitted changes/);
  const contract = path.join(dir, 'inputs/worker-terminal-contract.json');
  fs.writeFileSync(contract, JSON.stringify({ uncommittedOutput: true }));
  assert.equal(row().verdict, 'proven', 'a blind trial leaves its output uncommitted on purpose');
  fs.rmSync(contract);

  git('checkout', '-q', '--', 'seed');
  recordRun();
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--allow-empty',
    '-qm',
    'fix: later',
  );
  assert.equal(row().verdict, 'weak');
  assert.match(row().note!, /not the reviewed commit/);
  // The comparison uses the full commit, however short the checkout abbreviates it.
  git('config', 'core.abbrev', '5');
  git('update-ref', 'HEAD', 'HEAD~1');
  assert.equal(row().verdict, 'proven');
  git('update-ref', 'HEAD', 'HEAD@{1}');
  assert.equal(row().verdict, 'weak');
  assert.equal(fs.readFileSync(ledger, 'utf8'), recorded);
});
