import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  type EvalDatasetCase,
  type EvalDatasetCaseFields,
  type EvalTrialStartParams,
  Methods,
} from '@farmslot/protocol';

import { addCaseParams } from './eval-dataset.js';
import { evalRun, evalRunFailure, formatEvalRun } from './eval-run.js';
import { type EvalRunOptions, parseEvalArm } from './eval-run-plan.js';

const stored = (caseId: string, fields: Partial<EvalDatasetCaseFields> = {}): EvalDatasetCase => ({
  version: 1,
  kind: 'eval-case',
  caseId,
  project: 'shop',
  taskProfile: 'fix-bug',
  objectiveHash: 'digest',
  problemStatement: 'Totals are wrong',
  source: { kind: 'merged-pr', repo: 'acme/shop', prNumber: 7 },
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  ...fields,
  candidateStrategies: [],
});
const cases = [stored('cart'), stored('login')];
const slot = (id: string, fields: object = {}) => ({
  slot: id,
  project: 'shop',
  enabled: true,
  ...fields,
});
const options = (fields: Partial<EvalRunOptions> = {}): EvalRunOptions => ({
  dataset: 'suite',
  arm: ['codex/gpt-6.3-astra', 'codex/gpt-6.3-astra,recipes=none'],
  slot: ['s1'],
  ...fields,
});

/** A gateway stand-in that records what it is asked; the live proof uses a real one. */
function gateway(replies: Record<string, unknown> = {}, refuse = (_params: string) => false) {
  const sent: Array<{ method: string; params: unknown }> = [];
  const known: Record<string, unknown> = {
    [Methods.EVAL_DATASET_GET]: { dataset: { datasetId: 'suite', project: 'shop' }, cases },
    [Methods.FLEET_STATUS]: {
      fleet: { slots: [slot('s1'), slot('s2'), slot('off', { enabled: false })] },
    },
    [Methods.EVAL_BENCH_GET]: { trials: [] },
    [Methods.EVAL_EXPERIMENT_CREATE]: {
      experimentKey: 'key',
      experimentManifestPath: '/m.json',
      referencePackage: {},
    },
    [Methods.EVAL_TRIAL_START]: { deduped: false, trialId: 'trial-1', run: { id: 'run-1' } },
    ...replies,
  };
  return {
    sent,
    starts: () =>
      sent
        .filter(({ method }) => method === Methods.EVAL_TRIAL_START)
        .map(({ params }) => params as EvalTrialStartParams),
    call: async <T>(method: string, params?: unknown) => {
      sent.push({ method, params });
      if (method === Methods.EVAL_TRIAL_START && refuse(JSON.stringify(params)))
        throw new Error('refused');
      return known[method] as T;
    },
  };
}
const writes = ({ sent }: ReturnType<typeof gateway>) =>
  sent.filter(({ method }) =>
    [Methods.EVAL_EXPERIMENT_CREATE, Methods.EVAL_TRIAL_START].some((name) => name === method),
  ).length;

test('a wave starts every case with every arm on the named slots', async () => {
  const client = gateway();
  const report = await evalRun(client, options({ reviewMaxRetries: '2' }));
  assert.deepEqual(
    report.trials.map(({ caseId, status, trialId }) => [caseId, status, trialId]),
    ['cart', 'cart', 'login', 'login'].map((id) => [id, 'started', 'trial-1']),
  );
  const starts = client.starts();
  assert.equal(new Set(starts.map(({ trialId }) => trialId)).size, 4);
  const [own, baseline] = starts;
  assert.equal('recipeLibraries' in own, false);
  assert.deepEqual([baseline.recipeLibraries, baseline.isolation], [[], 'capsule']);
  assert.equal(baseline.axes.harness, undefined);
  for (const start of starts)
    assert.deepEqual([start.slotId, start.reviewMaxRetries, start.suiteId], ['s1', 2, 'suite']);
  const two = gateway();
  await evalRun(two, options({ slot: ['s1', 's2'], case: ['login'] }));
  assert.equal(two.starts().length, 2);
  assert.deepEqual(
    [two.starts()[0].slotId, two.starts()[0].allowedSlots],
    [undefined, ['s1', 's2']],
  );
  assert.match(formatEvalRun(report), /2 cases × 2 arms = 4 trials on s1/);
});

test('a dry run plans the same trials and writes nothing', async () => {
  const client = gateway();
  const dry = await evalRun(client, options({ dryRun: true }));
  assert.equal(writes(client), 0);
  assert.equal(
    dry.trials.every(({ status }) => status === 'planned'),
    true,
  );
  // Another arm order is the same wave.
  const [first, second] = options().arm;
  const real = await evalRun(gateway(), options({ arm: [second, first] }));
  const ids = (trials: typeof dry.trials) => trials.map(({ cellTrialId }) => cellTrialId).sort();
  assert.deepEqual(ids(real.trials), ids(dry.trials));
});

const [baseCommit, headCommit] = ['a'.repeat(40), 'b'.repeat(40)];

test('a review wave carries its commits, and never a fix budget', async () => {
  const review = stored('review', { taskProfile: 'review', baseCommit, headCommit });
  const replies = {
    [Methods.EVAL_DATASET_GET]: {
      dataset: { datasetId: 'suite', project: 'shop' },
      cases: [review],
    },
  };
  const client = gateway(replies);
  const arm = ['codex/m1', 'claude/m2'];
  const wave = await evalRun(client, options({ arm, reviewMaxRetries: '2' }));
  assert.equal(wave.trials.length, 2);
  const [created] = client.sent.filter(({ method }) => method === Methods.EVAL_EXPERIMENT_CREATE);
  assert.match(JSON.stringify(created.params), new RegExp(`"baseCommit":"${baseCommit}"`));
  assert.match(JSON.stringify(created.params), new RegExp(`"headCommit":"${headCommit}"`));
  for (const { params } of client.sent.filter(({ method }) => method === Methods.EVAL_TRIAL_START))
    assert.doesNotMatch(JSON.stringify(params), /"reviewMaxRetries"|recipe-harness/);
  await assert.rejects(
    evalRun(gateway(replies), options({ arm: ['codex/m1,recipes=core'] })),
    /not available with review cases/,
  );
  // A reviewer runs no recipe either way, so the baseline would pay for the same review twice.
  await assert.rejects(
    evalRun(gateway(replies), options({ arm: ['codex/m1', 'codex/m1,recipes=none'] })),
    /Two arms are identical/,
  );
});

test('a wave that breaks a guard is refused before any write', async () => {
  const proof = stored('proof', {
    taskProfile: 'proof',
    source: { kind: 'merged-pr', repo: 'acme/shop', prNumber: 9 },
  });
  const suite = (own: EvalDatasetCase[]) => ({
    [Methods.EVAL_DATASET_GET]: { dataset: { datasetId: 'suite', project: 'shop' }, cases: own },
  });
  const fleet = (fields: object) => ({
    [Methods.FLEET_STATUS]: { fleet: { slots: [slot('s1', fields)] } },
  });
  const refusals: Array<[Partial<EvalRunOptions>, RegExp, Record<string, unknown>?]> = [
    [{ slot: ['ghost'] }, /ghost is not in the fleet/],
    [{ slot: ['off'] }, /off is disabled/],
    [{}, /belongs to other, not shop/, fleet({ project: 'other' })],
    [{}, /reserved by an operator/, fleet({ manualReservation: {} })],
    [{ case: ['nope'] }, /Case nope is not in suite/],
    [{ arm: ['codex/m', 'codex/m,label=Twin'] }, /identical/],
    [{ reviewMaxRetries: '6' }, /integer from 0 to 5/],
    [{ reviewMaxRetries: '1.5' }, /integer from 0 to 5/],
    [{ budgetUsd: '0' }, /amount above 0/],
    [{ budgetUsd: '5' }, /no cost is recorded/],
    [{ budgetUsd: '5', arm: ['codex/m,cost-usd=3'] }, /may cost \$6\.00, over the \$5\.00/],
    [{}, /only output of a proof trial/, suite([proof])],
    [{ arm: ['codex/m,skills-ref=main'] }, /always use their own skills/, suite([proof])],
    [{}, /has no cases/, suite([])],
  ];
  for (const [fields, expected, replies] of refusals) {
    const client = gateway(replies);
    await assert.rejects(evalRun(client, options(fields)), expected);
    assert.equal(writes(client), 0, String(expected));
  }
});

test('the budget counts recorded costs with every fix round used', async () => {
  const trial = (costUsd: number | null, runner?: string, harness?: string) => ({
    model: 'M',
    modelId: 'm',
    runner,
    ...(harness ? { harnessProfile: { runner: harness } } : {}),
    usage: { costUsd },
  });
  const replies = {
    [Methods.EVAL_BENCH_GET]: {
      trials: [trial(9), trial(2, 'codex'), trial(1, undefined, 'codex'), trial(9, 'pi')],
    },
  };
  const wave = options({ arm: ['codex/m'], reviewMaxRetries: '1', budgetUsd: '8', dryRun: true });
  // Two cases at the dearest codex trial, each with one fix round.
  assert.equal((await evalRun(gateway(replies), wave)).estimateUsd, 8);
  await assert.rejects(
    evalRun(gateway(replies), { ...wave, budgetUsd: '7.99' }),
    /over the \$7\.99/,
  );
  // Another runner's price for the same model, or one without a runner, is no price.
  for (const other of [trial(1), trial(1, undefined, 'pi'), trial(null, 'codex')])
    await assert.rejects(
      evalRun(gateway({ [Methods.EVAL_BENCH_GET]: { trials: [other] } }), wave),
      /no cost is recorded/,
    );
  const cents = { case: ['cart'], arm: ['codex/a,cost-usd=0.1', 'codex/b,cost-usd=0.2'] };
  assert.equal(
    (await evalRun(gateway(), options({ ...cents, budgetUsd: '0.3' }))).estimateUsd,
    0.3,
  );
  // The total is rounded once: rounding each step would put these a micro-dollar over.
  const parts = ['0.0333336', '0.0333336', '0.0333328'].map(
    (usd, i) => `codex/m${i},cost-usd=${usd}`,
  );
  const tight = options({ case: ['cart'], arm: parts, budgetUsd: '0.1' });
  assert.equal((await evalRun(gateway(), tight)).estimateUsd, 0.1);
});

test('one failed start is reported with the ones that did start', async () => {
  const report = await evalRun(
    gateway({}, (params) => params.includes('"recipeLibraries":[]')),
    options({ case: ['cart'] }),
  );
  assert.deepEqual(
    report.trials.map(({ status, error }) => [status, error]),
    [
      ['started', undefined],
      ['failed', 'refused'],
    ],
  );
  assert.match(evalRunFailure(report)?.message ?? '', /1 of 2 trials did not start/);
  const reused = gateway({ [Methods.EVAL_TRIAL_START]: { deduped: true, run: { id: 'old' } } });
  const again = await evalRun(reused, options({ case: ['cart'] }));
  assert.equal(again.trials[0].status, 'reused');
  assert.equal(evalRunFailure(again), undefined);
});

test('an arm spec keeps slashes in its model and refuses what it cannot read', () => {
  const arm = parseEvalArm('pi/litellm/glm-5,recipes=core+perps,label=GLM,skills-ref=main');
  assert.deepEqual(
    [arm.runner, arm.model, arm.recipeLibraries, arm.label, arm.skillsRef],
    ['pi', 'litellm/glm-5', ['core', 'perps'], 'GLM', 'main'],
  );
  assert.match(parseEvalArm('codex/m,recipes=none').label, /No recipes/);
  for (const spec of ['codex', 'codex/', '/m', 'nope/m', 'codex/m,color=red', 'codex/m,label='])
    assert.throws(() => parseEvalArm(spec), { code: 'EVAL_RUN_USAGE' }, spec);
  assert.throws(() => parseEvalArm('codex/m,template=no-recipes'), /ending in \.md/);
  assert.equal(parseEvalArm('codex/m,template=no-recipes.md').template, 'no-recipes.md');
  assert.notEqual(parseEvalArm('pi/foo/bar').id, parseEvalArm('pi/foo-bar').id);
  assert.throws(() => parseEvalArm('codex/m,recipes=core+'), /joined by \+/);
  assert.throws(() => parseEvalArm('codex/m,label=a,label=b'), /twice/);
});

test('a case comes from a PR and its problem text, or whole from a file', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-eval-case-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const problemFile = path.join(root, 'problem.md');
  writeFileSync(problemFile, 'Totals are wrong\n');
  const flags = { dataset: 'suite', pr: 'acme/shop#7', problemFile, split: 'dev' };
  const params = addCaseParams(flags);
  assert.deepEqual(params, {
    datasetId: 'suite',
    case: {
      source: { kind: 'merged-pr', repo: 'acme/shop', prNumber: 7 },
      taskProfile: 'fix-bug',
      problemStatement: 'Totals are wrong',
      metadata: { split: 'dev' },
    },
  });
  const file = path.join(root, 'case.json');
  writeFileSync(file, JSON.stringify(params.case));
  assert.equal(addCaseParams({ dataset: 'suite', file, caseId: 'mine' }).case.caseId, 'mine');
  assert.throws(() => addCaseParams({ ...flags, file }), /holds the whole case/);
  assert.throws(() => addCaseParams({ ...flags, profile: 'proof' }), /pass it with --file/);
  assert.throws(() => addCaseParams({ ...flags, profile: 'chore' }), /taskProfile/);
  assert.throws(() => addCaseParams({ dataset: 'suite' }), /--file <json>, or with --pr/);
  const review = {
    dataset: 'suite',
    profile: 'review',
    repo: 'acme/shop',
    problemFile,
    baseCommit,
    headCommit,
  };
  assert.deepEqual(addCaseParams(review).case, {
    source: { kind: 'git-ref', ref: headCommit, repository: 'acme/shop' },
    taskProfile: 'review',
    baseCommit,
    headCommit,
    problemStatement: 'Totals are wrong',
  });
  const fromPr = addCaseParams({ ...review, repo: undefined, pr: 'acme/shop#7' });
  assert.equal('source' in fromPr.case && fromPr.case.source.kind, 'merged-pr');
  for (const [fields, expected] of [
    [{ baseCommit: undefined }, /needs baseCommit.*--base-commit/],
    [{ headCommit: undefined }, /needs headCommit/],
    [{ headCommit: 'main' }, /needs headCommit/],
    [{ profile: 'dev' }, /--repo goes with --profile review/],
    [{ profile: 'dev', repo: undefined, pr: 'acme/shop#7' }, /go with --profile review/],
    [{ pr: 'acme/shop#7' }, /not both/],
  ] as const)
    assert.throws(() => addCaseParams({ ...review, ...fields }), expected);
  writeFileSync(file, JSON.stringify({ ...addCaseParams(review).case, headCommit: undefined }));
  assert.throws(() => addCaseParams({ dataset: 'suite', file }), /needs headCommit/);
  writeFileSync(file, '{');
  assert.throws(() => addCaseParams({ dataset: 'suite', file }), /not valid JSON/);
});
