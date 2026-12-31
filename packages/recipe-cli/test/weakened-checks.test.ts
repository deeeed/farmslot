import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { recordRecipeAttemptSelection } from '@farmslot/agent-runtime/scripts/retained-recipe-attempt.cjs';
import { RECIPE_ACTION_MANIFEST_SCHEMA_URL } from '@farmslot/protocol';
import { createRecipeRunner, createStandardCoreAdapters } from '@farmslot/recipe-runner';

import { validateRecipeArtifactDirectory } from '../src/harness/artifact-validation.js';
import { renderRetainedArtifactsMarkdown } from '../src/harness/commands/artifacts-markdown.js';
import { type RunReport, writeRunReport } from '../src/harness/run-report.js';
import {
  type CheckAttempt,
  findWeakenedChecks,
  reviewWeakenedChecks,
} from '../src/harness/weakened-checks.js';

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
          report = writeRunReport(context);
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
  assert.deepEqual(reviewWeakenedChecks(failed.artifactsDir), { checks: [], unread: [] });
  // The same folders under another name are unrelated runs.
  const elsewhere = path.join(f.root, 'runs');
  fs.renameSync(f.attempts, elsewhere);
  assert.deepEqual(reviewWeakenedChecks(path.join(elsewhere, 'third')), { checks: [], unread: [] });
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
  assert.deepEqual(compare(called('1 BADNEG'), called('Token'))[0]?.fields, ['params.rows']);
  assert.deepEqual(compare(called('1 BADNEG'), called('1 BADNEG')), []);
  const templated = (row: string) => called('{{params.row}}', { row });
  assert.deepEqual(compare(templated('1 BADNEG'), templated('Token'))[0]?.fields, ['params.row']);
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
