import assert from 'node:assert/strict';
import test from 'node:test';

import { type EvalDatasetCase, Methods } from '@farmslot/protocol';

import {
  type EvalSheetArm,
  evalSheetProblems,
  launchEvalDataset,
  plannedCases,
} from './launch-eval-dataset';

const stored = (caseId: string, prNumber: number): EvalDatasetCase => ({
  version: 1,
  kind: 'eval-case',
  caseId,
  project: 'demo',
  taskProfile: 'fix-bug',
  label: `Case ${prNumber}`,
  source: { kind: 'merged-pr', repo: 'example/shop', prNumber },
  problemStatement: 'The total is stale',
  objectiveHash: `objective-${prNumber}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  candidateStrategies: [],
});
const cases = [stored('case-1', 1), stored('case-2', 2)];
const arms = [
  { id: 'arm-1', runner: 'claude', model: 'opus' },
  { id: 'arm-2', runner: 'codex', model: '' },
];

interface Sent {
  method: string;
  params: unknown;
}

async function launch(
  refuse: (sent: Sent) => boolean = () => false,
  order: readonly EvalSheetArm[] = arms,
  chosen = cases,
  review?: false,
) {
  const sent: Sent[] = [];
  const outcome = await launchEvalDataset({
    datasetId: 'dataset-1',
    cases: chosen,
    arms: order,
    reviewMaxRetries: 2,
    review,
    cap: 3,
    client: {
      request: async <T>(method: string, params: unknown) => {
        sent.push({ method, params });
        if (refuse({ method, params })) throw new Error('refused');
        const reply: unknown =
          method === Methods.EVAL_EXPERIMENT_CREATE
            ? {
                experimentId: `experiment-${sent.length}`,
                experimentKey: `key-${sent.length}`,
                familyId: 'family',
                experimentManifestPath: '/evals/manifest.json',
                referencePackage: {},
              }
            : {};
        return reply as T;
      },
    },
  });
  return { outcome, sent };
}
const of = (sent: Sent[], method: string) => sent.filter((entry) => entry.method === method);
const trialIds = (sent: Sent[]) =>
  of(sent, Methods.DISPATCH_QUEUE_ADD).map(
    ({ params }) => /"trialId":"([^"]+)"/.exec(JSON.stringify(params))?.[1],
  );

test('a launch sets the cap once, then queues every case x arm with its fix budget', async () => {
  const { outcome, sent } = await launch();
  assert.deepEqual(outcome, { queued: 4, failures: [] });
  assert.equal(sent[0].method, Methods.EVAL_SUITE_CAP_UPDATE);
  assert.match(JSON.stringify(sent[0].params), /"cap":3/);
  assert.equal(of(sent, Methods.EVAL_SUITE_CAP_UPDATE).length, 1);
  assert.equal(of(sent, Methods.EVAL_EXPERIMENT_CREATE).length, 2);
  const queued = of(sent, Methods.DISPATCH_QUEUE_ADD);
  assert.equal(queued.length, 4);
  for (const { params } of queued) assert.match(JSON.stringify(params), /"reviewMaxRetries":2/);
  assert.equal(new Set(trialIds(sent)).size, 4);
});

test('a suite without a judge queues unjudged trials that no judged one stands in for', async () => {
  const { sent } = await launch(undefined, arms, cases, false);
  for (const { params } of of(sent, Methods.DISPATCH_QUEUE_ADD)) {
    const text = JSON.stringify(params);
    assert.match(text, /"review":false,"reviewMaxRetries":0/);
    assert.match(text, /"review":\{"name":"unjudged","version":"no-llm-judge"\}/);
    assert.match(text, /Unjudged \(no LLM judge\)/);
    assert.doesNotMatch(text, /reviewRunner|reviewModel/);
  }
  const judged = new Set(trialIds((await launch()).sent));
  assert.ok(trialIds(sent).every((id) => !judged.has(id)));
});

test('a no-recipe arm is sent as an empty selection and is its own trial', async () => {
  const plain = { ...arms[0], id: 'arm' };
  const { sent } = await launch(undefined, [{ ...plain, noRecipes: true }]);
  const [first] = of(sent, Methods.DISPATCH_QUEUE_ADD);
  assert.match(JSON.stringify(first.params), /"recipeLibraries":\[\],"isolation":"capsule"/);
  assert.match(JSON.stringify(first.params), /claude \/ opus · No recipes/);
  assert.doesNotMatch(JSON.stringify(first.params), /noRecipes/);
  const own = await launch(undefined, [plain]);
  assert.doesNotMatch(JSON.stringify(own.sent), /recipeLibraries/);
  assert.notDeepEqual(trialIds(own.sent), trialIds(sent));
});

test('a cap nobody changed here is left to the suite', async () => {
  const sent: string[] = [];
  await launchEvalDataset({
    datasetId: 'dataset-1',
    cases: [],
    arms,
    reviewMaxRetries: 0,
    client: {
      request: async (method: string) => {
        sent.push(method);
        throw new Error('nothing to send');
      },
    },
  });
  assert.deepEqual(sent, []);
});

test('a linked plan keeps its picks, and one this sheet cannot carry is refused', () => {
  const plan = { picked: ['case-2'], arms: [], unsupported: [] };
  assert.deepEqual(plannedCases(cases, plan), [cases[1]]);
  assert.equal(plannedCases(cases, null).length, 2);
  assert.deepEqual(evalSheetProblems(cases, arms, plan), []);
  const refused = { ...plan, unsupported: ['recipe libraries'] };
  assert.match(evalSheetProblems(cases, arms, refused)[0], /recipe libraries.*Command Center/);
});

test('another runner in the same row is another trial; the same one reuses its own', async () => {
  const first = trialIds((await launch()).sent);
  assert.deepEqual(trialIds((await launch()).sent), first);
  const swapped = arms.map((arm, index) => ({ ...arm, id: arms[1 - index].id }));
  const other = trialIds((await launch(undefined, swapped)).sent);
  assert.equal(new Set([...first, ...other]).size, 8);
});

test('a refused case or arm is reported and never stops the rest', async () => {
  const oneArm = await launch(
    ({ method, params }) =>
      method === Methods.DISPATCH_QUEUE_ADD && JSON.stringify(params).includes('codex'),
  );
  assert.equal(oneArm.outcome.queued, 2);
  assert.deepEqual(oneArm.outcome.failures, ['Case 1 / codex: refused', 'Case 2 / codex: refused']);
  const oneCase = await launch(
    ({ method, params }) =>
      method === Methods.EVAL_EXPERIMENT_CREATE && JSON.stringify(params).includes('case-1'),
  );
  assert.deepEqual(oneCase.outcome, { queued: 2, failures: ['Case 1: refused'] });
  await assert.rejects(
    launch(({ method }) => method === Methods.EVAL_SUITE_CAP_UPDATE),
    /refused/,
  );
});

test('the sheet names what blocks a launch', () => {
  assert.deepEqual(evalSheetProblems(cases, arms), []);
  assert.deepEqual(evalSheetProblems([], [arms[0], { ...arms[0], id: 'x' }]), [
    'No case is picked.',
    'Two arms use the same runner and model.',
  ]);
  assert.deepEqual(evalSheetProblems(cases, [{ id: 'x', runner: '', model: '' }]), [
    'Choose a runner for every arm.',
  ]);
  const baseline = { ...arms[0], id: 'baseline', noRecipes: true };
  assert.deepEqual(evalSheetProblems(cases, [arms[0], baseline]), []);
  const proof = { ...cases[0], taskProfile: 'proof' as const };
  assert.match(evalSheetProblems([proof], [baseline])[0], /No recipes is not available with proof/);
});

test('a review case launches with its commits and names a missing one', async () => {
  const [baseCommit, headCommit] = ['a'.repeat(40), 'b'.repeat(40)];
  const review = { ...cases[0], taskProfile: 'review' as const, baseCommit, headCommit };
  assert.deepEqual(evalSheetProblems([review], arms), []);
  const baseline = { ...arms[0], id: 'baseline', noRecipes: true };
  assert.match(evalSheetProblems([review], [arms[0], baseline])[0], /same runner and model/);
  assert.match(evalSheetProblems([{ ...review, headCommit: undefined }], arms)[0], /headCommit/);
  const { sent } = await launch(undefined, arms, [review]);
  const [created] = of(sent, Methods.EVAL_EXPERIMENT_CREATE);
  assert.match(JSON.stringify(created.params), new RegExp(`${baseCommit}.*${headCommit}`));
  const queued = of(sent, Methods.DISPATCH_QUEUE_ADD);
  assert.equal(queued.length, 2);
  for (const { params } of queued) {
    assert.doesNotMatch(JSON.stringify(params), /"reviewMaxRetries"|recipe-harness/);
    assert.match(JSON.stringify(params), /"recipeLibraries":\[\]/);
  }
});
