import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { recordRecipeAttemptSelection } from '@farmslot/agent-runtime/scripts/retained-recipe-attempt.cjs';
import { RECIPE_ACTION_MANIFEST_SCHEMA_URL } from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import { validateRecipeArtifactDirectory } from '../src/harness/artifact-validation.js';
import {
  type AttemptDocuments,
  type CheckAttempt,
  checkAttempt,
} from '../src/harness/check-attempt.js';
import { renderRetainedArtifactsMarkdown } from '../src/harness/commands/artifacts-markdown.js';
import { type RunReport, writeReviewedRunReport } from '../src/harness/run-report.js';
import { findWeakenedChecks, reviewWeakenedChecks } from '../src/harness/weakened-checks.js';

const { actions } = JSON.parse(
  fs.readFileSync(new URL('./fixtures/proof.action-manifest.json', import.meta.url), 'utf8'),
);

type Node = Record<string, unknown>;
const command = (text: string): Node => ({
  action: 'command',
  cmd: `echo ${text}`,
  intent: 'Read the balance.',
  next: 'check',
});
const check = (contains: string, extra: Node = {}): Node => ({
  action: 'assert_output',
  source: 'read',
  contains,
  intent: 'Check the balance.',
  next: 'done',
  ...extra,
});
const nodes = (read: Node, checks: Record<string, Node> = {}): Record<string, Node> => ({
  read,
  ...checks,
  done: { action: 'end', status: 'pass' },
});

/** Runs recipes for real, one attempt folder each, as `run` lays them out in a task. */
function task(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weakened-checks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runner = createRecipeRunner({
    actionManifest: { $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL, actions },
    adapters: createStandardCoreAdapters().filter(({ action }) => action in actions),
    hud: false,
    runner: { name: 'fixture', source: 'fixture/runner', git_ref: 'a'.repeat(40) },
    logger: { info() {}, warn() {}, error() {} },
  });
  const attempts = path.join(root, 'artifacts/recipe-runs');
  return {
    root,
    attempts,
    async run(id: string, workflowNodes: Record<string, Node>, title = 'Balance proof') {
      const artifactsDir = path.join(attempts, id);
      let report: RunReport | undefined;
      const result = await runner.run({
        projectRoot: root,
        artifactsDir,
        source: { kind: 'operator', trust: 'trusted' },
        recipeDocument: {
          $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
          title,
          workflow: { entry: 'read', nodes: workflowNodes },
        },
        finalizeArtifacts: async (context) => {
          report = await writeReviewedRunReport(context);
        },
      });
      return { result, artifactsDir, report: report! };
    },
  };
}

test('a check that failed and was then edited is flagged by the run and by its publication', async (t) => {
  const f = task(t);
  const failed = await f.run('first', nodes(command('blank'), { check: check('1 BADNEG') }));
  assert.equal(failed.result.status, 'fail');
  assert.equal(failed.report.fields.weakenedChecks, undefined);

  const passed = await f.run('second', nodes(command('blank'), { check: check('blank') }));
  assert.equal(passed.result.status, 'pass');
  const finding = {
    nodeId: 'check',
    action: 'assert_output',
    failedRun: 'first',
    change: 'changed',
    fields: ['contains'],
  };
  assert.deepEqual(passed.report.fields.weakenedChecks, [finding]);
  assert.match(passed.report.preview[0]!, /^REVIEW Check check .* failed in run first/);
  const summary = JSON.parse(fs.readFileSync(passed.result.summaryPath, 'utf8'));
  assert.deepEqual(summary.weakenedChecks, [finding]);

  const validation = await validateRecipeArtifactDirectory(passed.artifactsDir, {});
  assert.equal(validation.status, 'pass', JSON.stringify(validation.checks));
  assert.match(validation.warnings![0]!, /was changed \(contains\)/);

  fs.writeFileSync(path.join(f.root, 'artifacts/pr-description.md'), '## Summary\n\nDone.\n');
  assert.equal(recordRecipeAttemptSelection(f.root, passed.artifactsDir), true);
  const { body } = await renderRetainedArtifactsMarkdown({ directory: f.root });
  const visible = body.slice(body.indexOf('Validation Logs')).split('<details>')[0]!;
  assert.match(visible, /⚠️ Check check \(assert_output\) failed in run first and was changed/);
});

test('removing a failed check or replacing what it reads is flagged', async (t) => {
  const cases: [string, Record<string, Node>, string, string[]?][] = [
    ['removed', nodes({ ...command('blank'), next: 'done' }), 'removed'],
    ['new source', nodes(command('1 BADNEG'), { check: check('1 BADNEG') }), 'changed', ['source']],
  ];
  for (const [name, workflowNodes, change, fields] of cases)
    await t.test(name, async (sub) => {
      const f = task(sub);
      await f.run('first', nodes(command('blank'), { check: check('1 BADNEG') }));
      const { report, result } = await f.run('second', workflowNodes);
      assert.equal(result.status, 'pass', JSON.stringify(result));
      const [finding, ...rest] = report.fields.weakenedChecks ?? [];
      assert.equal(rest.length, 0);
      assert.equal(finding?.change, change);
      assert.deepEqual(finding?.fields, fields);
    });
});

test('a check that later passes as written is not flagged, whatever its name, wording or place', async (t) => {
  const f = task(t);
  const read = { ...command('x'), cmd: 'cat balance.txt' };
  fs.writeFileSync(path.join(f.root, 'balance.txt'), 'blank');
  await f.run('first', nodes(read, { check: check('1 BADNEG') }));
  fs.writeFileSync(path.join(f.root, 'balance.txt'), '1 BADNEG');
  const fixed = await f.run(
    'second',
    nodes(
      { ...read, next: 'renamed' },
      { renamed: check('1 BADNEG', { intent: 'Check the row.' }) },
    ),
  );
  assert.equal(fixed.result.status, 'pass');
  assert.equal(fixed.report.fields.weakenedChecks, undefined);
  // It was proven once, so dropping it afterwards evades no failure.
  const trimmed = await f.run('third', nodes({ ...read, next: 'done' }));
  assert.equal(trimmed.report.fields.weakenedChecks, undefined);
});

test('only earlier attempts of the same proof in the same task compare', async (t) => {
  const f = task(t);
  const failed = await f.run('first', nodes(command('blank'), { check: check('1 BADNEG') }));
  const other = await f.run('second', nodes({ ...command('x'), next: 'done' }), 'Another proof');
  assert.equal(other.report.fields.weakenedChecks, undefined);
  const passed = await f.run('third', nodes({ ...command('x'), next: 'done' }));
  assert.equal(passed.report.fields.weakenedChecks?.length, 1);
  assert.deepEqual(await reviewWeakenedChecks(failed.artifactsDir), { checks: [], unread: [] });
  // The same folders under another name are unrelated runs.
  const elsewhere = path.join(f.root, 'runs');
  fs.renameSync(f.attempts, elsewhere);
  const moved = path.join(elsewhere, 'third');
  const summary = JSON.parse(fs.readFileSync(path.join(moved, 'summary.json'), 'utf8'));
  delete summary.weakenedChecks;
  fs.writeFileSync(path.join(moved, 'summary.json'), JSON.stringify(summary));
  assert.deepEqual(await reviewWeakenedChecks(moved), { checks: [], unread: [] });
});

test('an attempt that cannot be read is named and does not stop the run', async (t) => {
  const f = task(t);
  const failed = await f.run('first', nodes(command('blank'), { check: check('1 BADNEG') }));
  fs.writeFileSync(path.join(failed.artifactsDir, 'recipe.json'), '{');
  const passed = await f.run('second', nodes({ ...command('x'), next: 'done' }));
  assert.equal(passed.result.status, 'pass');
  assert.match(
    passed.report.preview[0]!,
    /^REVIEW Not compared with run first: its package could not be read \(SyntaxError\)$/,
  );
});

test('a finding outlives the attempt it was found in', async (t) => {
  const f = task(t);
  const failed = await f.run('first', nodes(command('blank'), { check: check('1 BADNEG') }));
  const passed = await f.run('second', nodes(command('blank'), { check: check('blank') }));
  const before = await validateRecipeArtifactDirectory(passed.artifactsDir, {});
  assert.equal(before.warnings?.length, 1);
  fs.rmSync(failed.artifactsDir, { recursive: true });
  const after = await validateRecipeArtifactDirectory(passed.artifactsDir, {});
  assert.deepEqual(after.warnings, before.warnings);
});

test('a damaged package is reported, never followed outside its folder', async (t) => {
  const f = task(t);
  const failed = await f.run('first', nodes(command('blank'), { check: check('1 BADNEG') }));
  const passed = await f.run('second', nodes({ ...command('x'), next: 'done' }));
  const unread = async () => (await reviewWeakenedChecks(passed.artifactsDir)).unread;
  assert.deepEqual(await unread(), []);

  const resolution = path.join(failed.artifactsDir, 'recipe-resolution.json');
  const intact = fs.readFileSync(resolution, 'utf8');
  const outside = path.join(f.root, 'outside.json');
  fs.writeFileSync(outside, '{}');
  fs.writeFileSync(
    resolution,
    JSON.stringify({ dependencies: [{ ref: 'home', digest: '../../../outside.json' }] }),
  );
  assert.deepEqual(await unread(), ['first: its package could not be read (INVALID_DIGEST)']);
  fs.writeFileSync(resolution, intact);

  const recipe = path.join(failed.artifactsDir, 'recipe.json');
  fs.renameSync(recipe, outside);
  fs.symlinkSync(outside, recipe);
  assert.deepEqual(await unread(), ['first: its package could not be read (Error)']);

  fs.writeFileSync(path.join(passed.artifactsDir, 'summary.json'), '{"status":');
  const validation = await validateRecipeArtifactDirectory(passed.artifactsDir, {});
  assert.equal(validation.status, 'fail');
  assert.equal(validation.checks.find(({ id }) => id === 'file.summary.json')?.status, 'fail');
});

const attempt = (id: string, extra: Partial<CheckAttempt>): CheckAttempt => ({
  id,
  status: 'pass',
  startedAt: id,
  recipe: { proofTargets: [{ id: 'AC-2' }] },
  params: {},
  nodes: new Map(),
  trace: [],
  ...extra,
});
const wait = (text: string, extra: Node = {}) => ({ action: 'ui.wait_for', text, ...extra });

test('a changed parameter weakens the check inside the recipe it is passed to', () => {
  const called = (rows: string, params = {}) => ({
    params,
    nodes: new Map<string, Node & { action: string }>([
      ['home', { action: 'call', ref: 'home', params: { rows, theme: rows } }],
      ['home/row', wait('{{params.rows}}')],
    ]),
  });
  const failed = [{ nodeId: 'home/row', ok: false, cause_class: 'unknown' }];
  const passed = [{ nodeId: 'home/row', ok: true }];
  const compare = (before: object, after: object) =>
    findWeakenedChecks(attempt('2', { ...after, trace: passed }), [
      attempt('1', { ...before, status: 'fail', trace: failed }),
    ]);
  assert.deepEqual(compare(called('1 BADNEG'), called('Token'))[0]?.fields, ['text']);
  assert.deepEqual(compare(called('1 BADNEG'), called('1 BADNEG')), []);
  const templated = (row: string) => called('{{params.row}}', { row });
  assert.deepEqual(compare(templated('1 BADNEG'), templated('Token'))[0]?.fields, ['text']);
});

test('dropping the claim is flagged; a longer timeout or a failure of the target is not', () => {
  const compare = (after: Node, cause = 'subject') =>
    findWeakenedChecks(
      attempt('2', {
        nodes: new Map([['row', after as Node & { action: string }]]),
        trace: [{ nodeId: 'row', ok: true }],
      }),
      [
        attempt('1', {
          status: 'fail',
          nodes: new Map([['row', wait('1 BADNEG', { proves: ['AC-2'], timeout_ms: 1000 })]]),
          trace: [{ nodeId: 'row', ok: false, cause_class: cause }],
        }),
      ],
    );
  assert.deepEqual(compare(wait('1 BADNEG'))[0]?.fields, ['proves']);
  assert.deepEqual(compare(wait('1 BADNEG', { proves: ['ac-2'], timeout_ms: 9000 })), []);
  assert.equal(compare(wait('Token', { proves: ['AC-2'] })).length, 1);
  assert.deepEqual(compare(wait('Token', { proves: ['AC-2'] }), 'environment'), []);
});

test('a passing run that branches around the failed check is flagged; a run that stopped before it is not', () => {
  const nodes = new Map([['row', wait('1 BADNEG')]]);
  const failed = attempt('1', {
    status: 'fail',
    nodes,
    trace: [{ nodeId: 'row', ok: false, cause_class: 'subject' }],
  });
  assert.equal(findWeakenedChecks(attempt('2', { nodes }), [failed])[0]?.change, 'skipped');
  assert.deepEqual(findWeakenedChecks(attempt('2', { nodes, status: 'fail' }), [failed]), []);
});

type Nodes = Record<string, Node & { action: string }>;
const ran = (
  id: string,
  workflowNodes: Nodes,
  failed?: string,
  extra: Partial<CheckAttempt> = {},
) =>
  attempt(id, {
    status: failed ? 'fail' : 'pass',
    nodes: new Map(Object.entries(workflowNodes)),
    trace: Object.keys(workflowNodes).map((nodeId) => ({
      nodeId,
      ok: nodeId !== failed,
      ...(nodeId === failed ? { cause_class: 'subject' } : {}),
    })),
    ...extra,
  });
const changes = (after: CheckAttempt, ...before: CheckAttempt[]) =>
  findWeakenedChecks(after, before).map(({ nodeId, change, fields }) => [
    nodeId,
    change,
    ...(fields ?? []),
  ]);

test('a check that expects the same as the failed one does not stand in for it', () => {
  const row = wait('1 BADNEG');
  const failed = ran('1', { before: row, after: row }, 'after');
  const weak = wait('BADNEG');
  assert.deepEqual(changes(ran('2', { before: row, after: weak }), failed), [
    ['after', 'changed', 'text'],
  ]);
  assert.deepEqual(changes(ran('2', { renamed: row, after: weak }), failed), [
    ['after', 'changed', 'text'],
  ]);
  assert.deepEqual(changes(ran('2', { before: row }), failed), [['after', 'removed']]);
  assert.deepEqual(changes(ran('2', { before: row, after: row }), failed), []);
  assert.deepEqual(changes(ran('2', { before: row, renamed: row }), failed), []);
  assert.deepEqual(changes(ran('2', { one: row, two: row }), failed), []);
});

test("a called recipe's default counts, and only the part of a parameter a check uses", () => {
  const home = (row: string) => ({
    recipes: new Map([['home', { paramsSchema: { properties: { row: { default: row } } } }]]),
  });
  const called: Nodes = {
    home: { action: 'call', ref: 'home' },
    'home/row': wait('{{params.row}}'),
  };
  const byDefault = ran('1', called, 'home/row', home('1 BADNEG'));
  assert.deepEqual(changes(ran('2', called, undefined, home('BADNEG')), byDefault), [
    ['home/row', 'changed', 'text'],
  ]);
  assert.deepEqual(changes(ran('2', called, undefined, home('1 BADNEG')), byDefault), []);

  const fixture = (row: string, theme: string) => ({ params: { fixture: { row, theme } } });
  const used: Nodes = { row: wait('{{params.fixture.row}}') };
  const failed = ran('1', used, 'row', fixture('1 BADNEG', 'dark'));
  assert.deepEqual(changes(ran('2', used, undefined, fixture('1 BADNEG', 'light')), failed), []);
  assert.deepEqual(changes(ran('2', used, undefined, fixture('BADNEG', 'dark')), failed), [
    ['row', 'changed', 'text'],
  ]);
  // The same value written in place of the parameter.
  assert.deepEqual(changes(ran('2', { row: wait('1 BADNEG') }), failed), []);
});

test('an expectation is followed to the output that decides it and to a templated source', () => {
  const byOutput = (cmd: string): Nodes => ({
    expected: { action: 'command', cmd },
    row: { action: 'assert_output', source: 'read', contains: 'Row {{outputs.expected.stdout}}' },
  });
  const failed = ran('1', byOutput('printf "1 BADNEG"'), 'row');
  assert.deepEqual(changes(ran('2', byOutput('printf BADNEG')), failed), [
    ['row', 'changed', 'contains'],
  ]);
  assert.deepEqual(changes(ran('2', byOutput('printf "1 BADNEG"')), failed), []);

  const bySource: Nodes = {
    real: { action: 'command', cmd: 'cat balance.txt' },
    fixture: { action: 'command', cmd: 'printf "1 BADNEG"' },
    row: { action: 'assert_output', source: '{{params.read}}', contains: '1 BADNEG' },
  };
  const reading = (read: string) => ({ params: { read } });
  assert.deepEqual(
    changes(
      ran('2', bySource, undefined, reading('fixture')),
      ran('1', bySource, 'row', reading('real')),
    ),
    [['row', 'changed', 'source']],
  );

  // The output of a node inside a called recipe, read through a parameter of another call.
  const throughCalls = (cmd: string): Nodes => ({
    setup: { action: 'call', ref: 'setup' },
    'setup/expected': { action: 'command', cmd },
    home: {
      action: 'call',
      ref: 'home',
      params: { row: '{{outputs.setup.outputs.expected.stdout}}' },
    },
    'home/row': wait('{{params.row}}'),
  });
  const nested = ran('1', throughCalls('printf "1 BADNEG"'), 'home/row');
  assert.deepEqual(changes(ran('2', throughCalls('printf BADNEG')), nested), [
    ['home/row', 'changed', 'text'],
  ]);
  assert.deepEqual(changes(ran('2', throughCalls('printf "1 BADNEG"')), nested), []);
});

test('nodes that read each other in a loop compare', () => {
  const loop = (cmd: string): Nodes => ({
    a: { action: 'command', cmd: `${cmd} {{outputs.b.stdout}}` },
    b: { action: 'command', cmd: 'echo {{outputs.a.stdout}}' },
    row: { action: 'assert_output', source: 'b', contains: '1' },
  });
  const failed = ran('1', loop('x'), 'row');
  assert.deepEqual(changes(ran('2', loop('x')), failed), []);
  assert.deepEqual(changes(ran('2', loop('y')), failed), [['row', 'changed', 'source']]);
});

test('binding the claim of a called recipe to another claim is flagged', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const claim = (id: string) => ({ id, claim: `Claim ${id}.` });
  const documents = (call: string, bound: string, ok: boolean): AttemptDocuments => ({
    summary: { status: ok ? 'pass' : 'fail', startedAt: ok ? '2' : '1' },
    trace: [{ nodeId: `${call}/row`, ok, ...(ok ? {} : { cause_class: 'subject' }) }],
    recipe: {
      proofTargets: [claim('AC-1'), claim('AC-2')],
      workflow: {
        entry: call,
        nodes: { [call]: { action: 'call', ref: 'home', claimBindings: { row: bound } } },
      },
    },
    recipeResolution: { dependencies: [{ ref: 'home', digest }] },
    resolvedRecipes: {
      [digest]: {
        proofTargets: [claim('row')],
        workflow: {
          entry: 'open',
          nodes: {
            open: { action: 'ui.press', test_id: 'open', next: 'row' },
            row: wait('1 BADNEG', { proves: ['row'] }),
          },
        },
      },
    },
  });
  const failed = checkAttempt('1', documents('home', 'AC-1', false))!;
  const after = (call: string, bound: string) => checkAttempt('2', documents(call, bound, true))!;
  assert.deepEqual(changes(after('home', 'AC-2'), failed), [['home/row', 'changed', 'proves']]);
  assert.deepEqual(changes(after('home', 'AC-1'), failed), []);
  assert.deepEqual(changes(after('again', 'AC-1'), failed), []);
});

test('a removed test command is flagged when its trace predates the test marker', () => {
  const failed = ran('1', { unit: { action: 'command', cmd: 'yarn test' } }, 'unit');
  assert.deepEqual(changes(ran('2', {}), failed), [['unit', 'removed']]);
  const build = ran('1', { unit: { action: 'command', cmd: 'yarn build' } }, 'unit');
  assert.deepEqual(changes(ran('2', {}), build), []);
});

test("untitled recipes compare by a called recipe's own claim, not by its name alone", () => {
  const calling = (ref: string, text: string): [Nodes, Partial<CheckAttempt>] => [
    { home: { action: 'call', ref }, 'home/row': wait(text, { proves: ['home/row'] }) },
    { recipe: {} },
  ];
  const [before, untitled] = calling('home', '1 BADNEG');
  const failed = ran('1', before, 'home/row', untitled);
  const after = (ref: string) => {
    const [workflowNodes, extra] = calling(ref, 'BADNEG');
    return ran('2', workflowNodes, undefined, extra);
  };
  assert.deepEqual(changes(after('home'), failed), [['home/row', 'changed', 'text']]);
  assert.deepEqual(changes(after('unrelated'), failed), []);
});
