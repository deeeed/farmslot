import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Command } from 'commander';

import { retainTaskExecution } from '../../../agent-runtime/src/task-init/execution-provenance.js';

import { commandTree } from './completion.js';
import { registerRecipeQualityCommand } from './recipe-quality.js';
import { registerReviewCommand } from './review.js';
import { registerTaskCommand, runTaskCommand, taskHelperArgv } from './task.js';

function cli(): Command {
  const program = new Command().exitOverride().option('--json');
  program.configureOutput({ writeOut() {}, writeErr() {} });
  registerTaskCommand(program);
  registerReviewCommand(program);
  registerRecipeQualityCommand(program.command('recipe'));
  return program;
}

test('canonical helper names appear in grammar and generated completions', () => {
  const tree = commandTree(cli());
  assert.deepEqual(
    tree.find((entry) => entry.name === 'task')?.subs.map((entry) => entry.name),
    ['debrief', 'init', 'verify', 'repin', 'mark', 'closeout'],
  );
  assert.deepEqual(
    tree.find((entry) => entry.name === 'review')?.subs.map((entry) => entry.name),
    ['checklist', 'domain'],
  );
  assert.deepEqual(
    tree
      .find((entry) => entry.name === 'recipe')
      ?.subs.find((entry) => entry.name === 'quality')
      ?.subs.map((entry) => entry.name),
    ['build', 'plan', 'advise', 'advisor-status'],
  );
  assert.equal(
    tree.some((entry) => ['checklist', 'recipe-quality'].includes(entry.name)),
    false,
  );
});

test('invalid marker and unknown flags refuse before reading a task or provider', async () => {
  await assert.rejects(
    cli().parseAsync(['task', 'mark', '/missing/task', 'invalid'], { from: 'user' }),
    { code: 'commander.invalidArgument' },
  );
  await assert.rejects(
    cli().parseAsync(['task', 'mark', '/missing/task', '1', '--unsupported'], { from: 'user' }),
    { code: 'commander.unknownOption' },
  );
  await assert.rejects(
    cli().parseAsync(['task', 'init', '/missing/task', '--title', 'Task'], { from: 'user' }),
    { code: 'commander.missingMandatoryOptionValue' },
  );
});

test('mark forwarding preserves explicit negation and consumes binding controls', async () => {
  for (const negate of [false, true]) {
    const program = cli();
    const mark = program.commands
      .find((entry) => entry.name() === 'task')!
      .commands.find((entry) => entry.name() === 'mark')!;
    let forwarded: string[] = [];
    mark.action(() => {
      forwarded = taskHelperArgv(mark);
    });
    await program.parseAsync(
      [
        '--json',
        'task',
        'mark',
        'task-dir',
        'complete',
        '--adapter',
        'headless',
        '--mark-last',
        ...(negate ? ['--no-review'] : []),
      ],
      { from: 'user' },
    );
    assert.deepEqual(forwarded, [
      'task-dir',
      'complete',
      '--mark-last',
      ...(negate ? ['--no-review'] : []),
      '--json',
    ]);
  }
});

// Live run 6ff29609: the engine refused `mark 11` out of order and told the
// worker to run `<task>/mark 11 --skip "<reason>"`, exactly as designed. The
// wrapper runs `farmslot task mark <dir> "$@"`, and this command had no --skip,
// so the CLI answered `unknown option --skip (Did you mean --step?)`. The run
// only continued because the worker bypassed the wrapper and called the
// agent-runtime script directly. The advice the engine gives has to work
// through the path it names.
test('mark forwards a skip reason, as the order refusal instructs', async () => {
  const program = cli();
  const mark = program.commands
    .find((entry) => entry.name() === 'task')!
    .commands.find((entry) => entry.name() === 'mark')!;
  let forwarded: string[] = [];
  mark.action(() => {
    forwarded = taskHelperArgv(mark);
  });
  await program.parseAsync(
    ['task', 'mark', 'task-dir', '11', '--skip', 'the bug still reproduces'],
    { from: 'user' },
  );
  // The reason reaches the mark script as one argument, spaces and all.
  assert.deepEqual(forwarded, ['task-dir', '11', '--skip', 'the bug still reproduces']);
});

test('a missing explicit project refuses before creating an unbound task', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const registry = path.join(root, 'projects');
  fs.mkdirSync(registry);
  const task = path.join(root, 'task');
  const program = cli();
  const init = program.commands
    .find((entry) => entry.name() === 'task')!
    .commands.find((entry) => entry.name() === 'init')!;
  init.action(() => {});
  await program.parseAsync(
    [
      'task',
      'init',
      task,
      '--project',
      'not-registered',
      '--projects-dir',
      registry,
      '--target',
      root,
      '--flow',
      'dev',
      '--template',
      'dev/worker',
      '--title',
      'Selected project',
    ],
    { from: 'user' },
  );
  await assert.rejects(runTaskCommand('init', init), { code: 'PROJECT_NOT_FOUND', exitCode: 2 });
  assert.equal(fs.existsSync(task), false);
  assert.deepEqual(fs.readdirSync(root), ['projects']);
});

for (const selection of ['runtime binding', 'pool slot']) {
  test(`a missing project from ${selection} cannot create an unbound task`, async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-project-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const registry = path.join(root, 'projects');
    const pool = path.join(root, 'pool');
    fs.mkdirSync(registry);
    fs.mkdirSync(pool);
    const previousPool = process.env.FARMSLOT_POOL_DIR;
    const previousContext = process.env.RECIPE_RUNTIME_CONTEXT;
    process.env.FARMSLOT_POOL_DIR = pool;
    delete process.env.RECIPE_RUNTIME_CONTEXT;
    t.after(() => {
      if (previousPool === undefined) delete process.env.FARMSLOT_POOL_DIR;
      else process.env.FARMSLOT_POOL_DIR = previousPool;
      if (previousContext === undefined) delete process.env.RECIPE_RUNTIME_CONTEXT;
      else process.env.RECIPE_RUNTIME_CONTEXT = previousContext;
    });
    if (selection === 'runtime binding') {
      const runtime = path.join(root, 'temp/recipe/runtime');
      fs.mkdirSync(runtime, { recursive: true });
      fs.writeFileSync(
        path.join(runtime, 'agentic-runtime.json'),
        JSON.stringify({ repoRoot: root, project: 'not-registered' }),
      );
    } else {
      fs.writeFileSync(
        path.join(pool, 'local.json'),
        JSON.stringify({
          host: 'localhost',
          slots: [{ id: 'one', repo: root, project: 'not-registered' }],
        }),
      );
    }
    const task = path.join(root, 'task');
    const program = cli();
    const init = program.commands
      .find((entry) => entry.name() === 'task')!
      .commands.find((entry) => entry.name() === 'init')!;
    init.action(() => {});
    await program.parseAsync(
      [
        'task',
        'init',
        task,
        '--projects-dir',
        registry,
        '--target',
        root,
        '--flow',
        'dev',
        '--template',
        'dev/worker',
        '--title',
        'Inherited project',
      ],
      { from: 'user' },
    );
    await assert.rejects(runTaskCommand('init', init), {
      code: 'PROJECT_NOT_FOUND',
      exitCode: 2,
      selectedProject: 'not-registered',
    });
    assert.equal(fs.existsSync(task), false);
  });
}

test('initializing a retained task again preserves its receipt and authored files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-resume-'));
  const previousFarmHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = path.join(root, 'pins');
  t.after(() => {
    if (previousFarmHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousFarmHome;
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed');
  const task = path.join(root, 'task');
  fs.mkdirSync(installed);
  fs.writeFileSync(
    path.join(installed, 'package.json'),
    '{"name":"@farmslot/cli","version":"1.0.0"}',
  );
  fs.writeFileSync(path.join(installed, 'farmslot'), '#!/usr/bin/env node\n');
  retainTaskExecution(task, {
    executable: path.join(installed, 'farmslot'),
    packageRoot: installed,
    distributionRoot: installed,
    bindingIdentity: null,
    inputs: [],
    selectedConfiguration: '{"identity":null}',
  });
  const report = path.join(task, 'TASK.md');
  fs.writeFileSync(report, 'Retained authored task');
  const receipt = fs.readFileSync(path.join(task, 'artifacts/harness-provenance.json'), 'utf8');
  const program = cli();
  const init = program.commands
    .find((entry) => entry.name() === 'task')!
    .commands.find((entry) => entry.name() === 'init')!;
  init.action(() => {});
  await program.parseAsync(
    ['task', 'init', task, '--flow', 'dev', '--template', 'dev/worker', '--title', 'Changed title'],
    { from: 'user' },
  );
  await assert.rejects(runTaskCommand('init', init), { exitCode: 2 });
  assert.equal(fs.readFileSync(report, 'utf8'), 'Retained authored task');
  assert.equal(
    fs.readFileSync(path.join(task, 'artifacts/harness-provenance.json'), 'utf8'),
    receipt,
  );
});

test('current SDK operator, child and completion grammar forwards without aliases', async () => {
  for (const args of [
    ['wait', '--who', 'operator', '--reason', 'review setup'],
    ['resume'],
    [
      'sub',
      'start',
      'child',
      '--step',
      '1',
      '--from',
      'inline:Child',
      '--var',
      'ONE=1',
      '--var',
      'TWO=2',
    ],
    ['sub', 'child', 'complete', '--report', 'artifacts/child.md'],
    ['complete', '--no-review'],
  ]) {
    const program = cli();
    const mark = program.commands
      .find((entry) => entry.name() === 'task')!
      .commands.find((entry) => entry.name() === 'mark')!;
    let forwarded: string[] = [];
    mark.action(() => {
      forwarded = taskHelperArgv(mark);
    });
    await program.parseAsync(['task', 'mark', 'task-dir', ...args], { from: 'user' });
    assert.equal(forwarded[0], 'task-dir');
    assert.equal(forwarded[1], args[0]);
    for (const flag of ['--who', '--report', '--no-review'])
      assert.equal(forwarded.includes(flag), args.includes(flag));
    if (args.includes('--var'))
      assert.deepEqual(
        forwarded.filter((value, index) => forwarded[index - 1] === '--var'),
        ['ONE=1', 'TWO=2'],
      );
  }
});

test('task debrief subcommands expose --prompt-file and --project-dir options', () => {
  const program = cli();
  const debrief = program.commands
    .find((entry) => entry.name() === 'task')!
    .commands.find((entry) => entry.name() === 'debrief')!;
  for (const action of ['prepare', 'finalize', 'validate']) {
    const sub = debrief.commands.find((entry) => entry.name() === action)!;
    const flags = sub.options.map((opt) => opt.long);
    assert.ok(flags.includes('--prompt-file'), `${action} should expose --prompt-file`);
    assert.ok(flags.includes('--project-dir'), `${action} should expose --project-dir`);
  }
});

test('task debrief validate rejects explicit empty --prompt-file= and --project-dir= values', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-debrief-empty-opt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    cli().parseAsync(['task', 'debrief', 'validate', root, '--prompt-file='], { from: 'user' }),
    /handoff debrief prepare\|finalize\|validate\|show/,
  );
  await assert.rejects(
    cli().parseAsync(['task', 'debrief', 'validate', root, '--project-dir='], { from: 'user' }),
    /handoff debrief prepare\|finalize\|validate\|show/,
  );
});

function retainedUnboundTask(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-closeout-'));
  // The task's pin goes to the pin store under FARMSLOT_HOME: keep it inside this fixture.
  const previousFarmHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = path.join(root, 'pins');
  t.after(() => {
    if (previousFarmHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousFarmHome;
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed');
  const task = path.join(root, 'task');
  fs.mkdirSync(installed);
  fs.writeFileSync(
    path.join(installed, 'package.json'),
    '{"name":"@farmslot/cli","version":"1.0.0"}',
  );
  fs.writeFileSync(path.join(installed, 'farmslot'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(installed, 'only-digested'), 'good');
  retainTaskExecution(task, {
    executable: path.join(installed, 'farmslot'),
    packageRoot: installed,
    distributionRoot: installed,
    bindingIdentity: null,
    inputs: [],
    selectedConfiguration: '{"identity":null}',
  });
  return task;
}

async function runTaskCloseout(task: string): Promise<void> {
  const program = cli();
  const closeout = program.commands
    .find((entry) => entry.name() === 'task')!
    .commands.find((entry) => entry.name() === 'closeout')!;
  closeout.action(() => {});
  await program.parseAsync(['task', 'closeout', task], { from: 'user' });
  // An unbound task offers no closeout, so this only reaches the default.
  await runTaskCommand('closeout', closeout);
}

function restoreHandoffBin(t: TestContext, value: string | undefined): void {
  const previous = process.env.HANDOFF_BIN;
  if (value === undefined) delete process.env.HANDOFF_BIN;
  else process.env.HANDOFF_BIN = value;
  t.after(() => {
    if (previous === undefined) delete process.env.HANDOFF_BIN;
    else process.env.HANDOFF_BIN = previous;
  });
}

// A provider's closeout spawns HANDOFF_BIN and refused to run when nothing set it.
test('task closeout defaults HANDOFF_BIN to the handoff CLI this CLI ships', async (t) => {
  restoreHandoffBin(t, undefined);
  const task = retainedUnboundTask(t);
  await runTaskCloseout(task);
  const handoffBin = process.env.HANDOFF_BIN;
  assert.ok(handoffBin, 'HANDOFF_BIN is set');
  assert.ok(handoffBin.endsWith('/packages/cli/bin/handoff.mjs'), handoffBin);
  // Spawned as a provider does (directly, it is executable), the handoff CLI answers for the task.
  const result = spawnSync(handoffBin, ['closeout', task, '--json'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, 'HANDOFF_CLOSEOUT_FAILED');
});

test('task closeout keeps an explicit HANDOFF_BIN', async (t) => {
  restoreHandoffBin(t, '/opt/custom/handoff');
  await runTaskCloseout(retainedUnboundTask(t));
  assert.equal(process.env.HANDOFF_BIN, '/opt/custom/handoff');
});

/** Run `task mark` for real, with how often the pin's file was read before `during` and in all. */
async function markStep(t: TestContext, task: string, step: string, during?: () => void) {
  const program = cli();
  const mark = program.commands
    .find((entry) => entry.name() === 'task')!
    .commands.find((entry) => entry.name() === 'mark')!;
  mark.action(() => {});
  await program.parseAsync(['task', 'mark', task, step], { from: 'user' });
  const read = fs.readFileSync;
  let reads = 0;
  let verifications = 0;
  const spy = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (path.basename(String(args[0])) === 'provenance.json') verifications += 1;
    // Read by every content check and by nothing else.
    if (String(args[0]).endsWith('/cli/only-digested')) reads += 1;
    if (String(args[0]).endsWith('/cli/package.json')) during?.();
    return read(...args);
  });
  try {
    const status = await runTaskCommand('mark', mark);
    // One receipt and one pin per mark: a repin meanwhile cannot lend it another pin's check.
    assert.equal(verifications, 1);
    return { status, reads };
  } finally {
    spy.mock.restore();
  }
}

for (const [name, last, ended] of [
  ['completes the run', 'Finish with `./mark complete --mark-last --skip-learnings`', 'complete'],
  ['is a plain last row', 'two', 'running'],
] as const)
  test(`a mark whose row ${name} reads every pinned byte first`, async (t) => {
    restoreHandoffBin(t, undefined);
    const task = retainedUnboundTask(t);
    const checklist = path.join(task, 'CHECKLIST.md');
    const signal = () => JSON.parse(fs.readFileSync(path.join(task, 'SIGNAL.json'), 'utf8')).status;
    fs.writeFileSync(checklist, `- [ ] one\n- [ ] ${last}\n- [ ] three\n`);
    fs.writeFileSync(path.join(task, 'artifacts/report.md'), 'Done.\n');
    await delay(150); // Older than the record's clock tick.
    assert.deepEqual(await markStep(t, task, 'start'), { status: 0, reads: 1 });
    assert.deepEqual(await markStep(t, task, '1'), { status: 0, reads: 0 });
    // Row 3 goes away during the mark's own verification, which makes row 2 the last one.
    const shorten = () =>
      fs.writeFileSync(checklist, fs.readFileSync(checklist, 'utf8').replace('- [ ] three\n', ''));
    const state = () =>
      Object.fromEntries(
        fs
          .readdirSync(task, { recursive: true, encoding: 'utf8' })
          .filter((file) => fs.statSync(path.join(task, file)).isFile())
          .map((file) => [file, fs.readFileSync(path.join(task, file), 'utf8')]),
      );
    const before = state();
    assert.deepEqual(await markStep(t, task, '2', shorten), { status: 1, reads: 0 });
    assert.deepEqual(state(), {
      ...before,
      'CHECKLIST.md': before['CHECKLIST.md']!.replace('- [ ] three\n', ''),
    });
    assert.equal(signal(), 'running');

    // The same mark again is seen as the last row's, so it cannot be refused twice for this.
    const { pin } = JSON.parse(
      fs.readFileSync(path.join(task, 'artifacts/harness-provenance.json'), 'utf8'),
    );
    const file = path.join(pin, 'cli/only-digested');
    fs.writeFileSync(file, 'tampered');
    await assert.rejects(markStep(t, task, '2'), { code: 'TASK_INPUT_CHANGED' });
    assert.equal(signal(), 'running');
    fs.writeFileSync(file, 'good');
    assert.deepEqual(await markStep(t, task, '2'), { status: 0, reads: 1 });
    assert.equal(signal(), ended);
  });

test('a mark that did read every pinned byte completes a run whose checklist changed', async (t) => {
  restoreHandoffBin(t, undefined);
  const task = retainedUnboundTask(t);
  const checklist = path.join(task, 'CHECKLIST.md');
  const rows = '- [x] one\n- [ ] Finish with `./mark complete --mark-last --skip-learnings`\n';
  fs.writeFileSync(checklist, `${rows}- [ ] three\n`);
  fs.writeFileSync(path.join(task, 'artifacts/report.md'), 'Done.\n');
  fs.writeFileSync(path.join(task, 'SIGNAL.json'), '{"status":"running"}\n');
  // No record yet: allowed to reuse one, this mark had to read everything instead.
  const shorten = () => fs.writeFileSync(checklist, rows);
  assert.deepEqual(await markStep(t, task, '2', shorten), { status: 0, reads: 1 });
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(task, 'SIGNAL.json'), 'utf8')).status,
    'complete',
  );
});

for (const [name, during, expected] of [
  ['an ended run reads every pinned byte first', '', { status: 0, reads: 1 }],
  ['a run that ends during its pin check', 'verifySelectedTask', { status: 1, reads: 0 }],
  ['a run that ends after its last check', 'preserveTerminalSignal', { status: 1, reads: 0 }],
] as const)
  test(`a mark on ${name}, before it restates a claim`, async (t) => {
    restoreHandoffBin(t, undefined);
    const task = retainedUnboundTask(t);
    const checklist = path.join(task, 'CHECKLIST.md');
    const signalFile = path.join(task, 'SIGNAL.json');
    const proof = path.join(task, 'artifacts/report.md');
    const signal = () => JSON.parse(fs.readFileSync(signalFile, 'utf8'));
    fs.writeFileSync(checklist, '- [ ] one [PROOF: artifacts/report.md]\n- [ ] two\n');
    fs.writeFileSync(proof, 'Done.\n');
    await delay(150); // Older than the record's clock tick.
    assert.deepEqual(await markStep(t, task, 'start'), { status: 0, reads: 1 });
    assert.deepEqual(await markStep(t, task, '1'), { status: 0, reads: 0 });
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(proof, later, later);
    const ledger = signal().checklistTiming;

    // The run is blocked. During a mark row 2 goes away as well, so that row 1 is the last one.
    const end = () => {
      fs.writeFileSync(signalFile, JSON.stringify({ ...signal(), status: 'blocked' }));
      if (during) fs.writeFileSync(checklist, '- [x] one [PROOF: artifacts/report.md]\n');
    };
    let ended = during === '';
    if (ended) end();
    const read = fs.readFileSync;
    const spy = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (!ended && new Error().stack?.includes(during)) {
        ended = true;
        end();
      }
      return read(...args);
    });
    try {
      assert.deepEqual(await markStep(t, task, '1'), expected);
    } finally {
      spy.mock.restore();
    }
    assert.equal(ended, true);
    assert.equal(signal().status, 'blocked');
    if (expected.status === 1) {
      assert.deepEqual(signal().checklistTiming, ledger);
      // The same mark again finds the run ended, so it cannot be refused twice for this.
      assert.deepEqual(await markStep(t, task, '1'), { status: 0, reads: 1 });
    }
    assert.ok(signal().checklistTiming.events[0].remarkedAt);
  });
