import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  benchPatchSha256,
  createBenchPatchDiff,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_TAB,
  EVAL_COMPARE_NO_METRICS,
  EVAL_COMPARE_PICKS,
  EVAL_DATASET_VIEW,
  EVAL_SCORECARD_VIEW,
  evalComparePatches,
  evalCompareScope,
  evalCompareScorecard,
  type EvalCompareSubject,
  type EvalCompareWorkbench,
  evalTotalInputTokens,
  openEvalLiveComparison,
  openEvalsResults,
  readBenchPatch,
  type ViewStateField,
} from '../src/index.js';
import { validViewRoute } from '../src/surfaces/view-links-schema.js';

const BASE = 'a'.repeat(40);
const patchOf = (path: string, added: string) =>
  readBenchPatch(
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${added}\n`,
    null,
  );

function subject(id: string, fields: Partial<EvalCompareSubject> = {}): EvalCompareSubject {
  return {
    id,
    kind: 'live',
    label: id,
    arm: '',
    status: 'done',
    done: true,
    settled: true,
    patch: patchOf('src/cart.ts', id),
    patchNote: null,
    baseSha: BASE,
    headSha: null,
    metrics: EVAL_COMPARE_NO_METRICS,
    costNote: null,
    firstVerdict: null,
    finalVerdict: null,
    vsMerged: null,
    mergeable: null,
    eligibility: null,
    fixRounds: null,
    reviews: [],
    criteria: [],
    criteriaNote: null,
    recipeSteps: null,
    harness: null,
    runner: null,
    model: null,
    effort: null,
    libraries: null,
    slot: null,
    host: null,
    media: [],
    ...fields,
  };
}

const workbench = (...subjects: EvalCompareSubject[]): EvalCompareWorkbench => ({
  kind: 'live',
  title: 'case',
  repo: null,
  capturedAt: '2026-01-01T00:00:00Z',
  dataset: null,
  baselineId: subjects[0].id,
  subjects,
  patchDiffs: [],
});

const row = (data: EvalCompareWorkbench, key: string) => {
  const found = evalCompareScorecard(data)
    .flatMap(({ rows }) => rows)
    .find((entry) => entry.key === key);
  assert.ok(found, key);
  return found.cells;
};

const metrics = (fields: Partial<EvalCompareSubject['metrics']>) => ({
  metrics: { ...EVAL_COMPARE_NO_METRICS, ...fields },
});

test('less is better only between trials that finished, and running totals are not subtracted', () => {
  const data = workbench(
    subject('base', metrics({ turns: 20 })),
    subject('fewer', metrics({ turns: 15 })),
    subject('failed', { ...metrics({ turns: 5 }), status: 'failed', done: false }),
    subject('running', {
      ...metrics({ turns: 3 }),
      status: 'monitoring',
      done: false,
      settled: false,
    }),
  );
  assert.deepEqual(row(data, 'turns'), [
    { text: '20' },
    { text: '15', delta: '−5 (−25%)', tone: 'better' },
    { text: '5', delta: '−15 (−75%)' },
    { text: '3' },
  ]);
});

test('a provider charge and the value at list prices stay apart, and neither is read as zero', () => {
  const data = workbench(
    subject('metered', metrics({ meteredUsd: 0.5, apiValueUsd: 0.5 })),
    subject('subscription', metrics({ apiValueUsd: 0.75 })),
    subject('unknown'),
  );
  assert.deepEqual(
    row(data, 'meteredUsd').map(({ text }) => text),
    ['$0.5000', 'Unmetered', 'Unmetered'],
  );
  assert.deepEqual(row(data, 'apiValueUsd')[1], {
    text: '$0.7500',
    delta: '+$0.2500 (+50%)',
    tone: 'worse',
  });
  assert.deepEqual(row(data, 'apiValueUsd')[2], { text: 'Not priced' });
  assert.deepEqual(row(data, 'toolErrors')[0], { text: 'Not recorded' });
});

test('more cache reads and more proof are better; a bigger patch is neither', () => {
  const proof = (proven: number) =>
    Array.from({ length: 2 }, (_, index) => ({
      id: `AC-${index + 1}`,
      text: 'shown',
      verdict: index < proven ? 'proven' : 'missing',
      proof: index < proven ? ('proven' as const) : ('missing' as const),
      proofMode: 'visual',
      timing: null,
      evidence: [],
      steps: [],
    }));
  const cached = (cacheReadTokens: number) => metrics({ cacheReadTokens, totalInputTokens: 1000 });
  const data = workbench(
    subject('a', { ...cached(500), criteria: proof(1) }),
    subject('b', {
      ...cached(900),
      criteria: proof(2),
      patch: readBenchPatch(
        patchOf('a.ts', 'x').text! + patchOf('test/a.test.ts', 'y').text!,
        null,
      ),
    }),
  );
  assert.deepEqual(row(data, 'cache-hit-rate')[1], {
    text: '90.0%',
    delta: '+40.0%',
    tone: 'better',
  });
  assert.deepEqual(row(data, 'ui-proof')[1], { text: '2/2', delta: '+50.0%', tone: 'better' });
  assert.deepEqual(row(data, 'files')[1], { text: '2', delta: '+1' });
  assert.deepEqual(row(data, 'test-lines')[1], { text: '2', delta: '+2' });
});

test('issue counts are those of the last review and name the first', () => {
  const finding = (severity: string) => ({
    severity,
    text: 'x',
    cause: null,
    evidence: null,
    sharedWithOriginal: null,
  });
  const data = workbench(
    subject('one', {
      reviews: [{ label: 'First output', verdict: 'issues', findings: [finding('blocker')] }],
    }),
    subject('two', {
      reviews: [
        {
          label: 'First output',
          verdict: 'issues',
          findings: [finding('blocker'), finding('blocker')],
        },
        { label: 'Re-review 1', verdict: 'pass', findings: [] },
      ],
    }),
    subject('none'),
  );
  assert.deepEqual(row(data, 'issues-blocker'), [
    { text: '1' },
    { text: '0 (first 2)', delta: '−1', tone: 'better' },
    { text: 'Not recorded' },
  ]);
});

test('prompt tokens are the same whether a runner counts cache reads in its input or beside it', () => {
  assert.equal(evalTotalInputTokens({ totalTokens: 1100, outputTokens: 100 }), 1000);
  assert.equal(evalTotalInputTokens({ totalTokens: null, outputTokens: 100 }), null);
  const data = workbench(
    subject('inside', metrics({ inputTokens: 1000, totalInputTokens: 1000 })),
    subject('beside', metrics({ inputTokens: 100, totalInputTokens: 1000 })),
  );
  assert.deepEqual(row(data, 'inputTokens'), [{ text: '1,000' }, { text: '100' }]);
  assert.deepEqual(row(data, 'totalInputTokens')[1], { text: '1,000', delta: 'same' });
});

test('patches are compared only when both trials start from one verified commit', async () => {
  const same = await evalComparePatches(subject('left'), subject('right'));
  assert.match(same.text ?? '', /^-\+left$/m);
  assert.match(same.text ?? '', /^\+\+right$/m);
  assert.deepEqual(
    same.files.map(({ path }) => path),
    ['src/cart.ts'],
  );
  for (const baseSha of ['b'.repeat(40), 'main', null]) {
    const other = await evalComparePatches(subject('left'), subject('right', { baseSha }));
    assert.equal(other.text, null);
    assert.match(other.note, /do not share one verified base commit/);
  }
  assert.equal(await createBenchPatchDiff('a', 'b', 'x', 'y', 0), null);
  assert.deepEqual(
    evalCompareScope(subject('left'), subject('right', { patch: patchOf('src/other.ts', 'z') })),
    { extra: ['src/other.ts'], missing: ['src/cart.ts'] },
  );
});

test('an output without a change is an empty patch, not a missing one', async () => {
  const empty = readBenchPatch('', null);
  assert.deepEqual([empty.files, empty.totals?.additions, empty.missingReason], [[], 0, null]);
  const diff = await evalComparePatches(subject('left'), subject('right', { patch: empty }));
  assert.match(diff.text ?? '', /^-\+left$/m);
  assert.equal(
    benchPatchSha256(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('compare links: old tabs open, live picks are shareable, and a mode change drops both', () => {
  const params = new URLSearchParams('view=results&compare=one&tab=acceptance');
  assert.equal(EVAL_BENCH_TAB.read(params), 'evidence');
  const values = {
    get: <T>(field: ViewStateField<T>) => field.read(params),
    set: <T>(field: ViewStateField<T>, value: T) => field.write(params, value),
  };
  EVAL_COMPARE_PICKS.write(params, ['r1', 'r2']);
  assert.equal(validViewRoute(`#evals?${params}&evalDiff=split`), true);
  openEvalLiveComparison(values, ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(EVAL_BENCH_COMPARE.read(params), ['r1', 'r2', 'r3']);
  assert.deepEqual(EVAL_COMPARE_PICKS.read(params), []);
  assert.equal(EVAL_DATASET_VIEW.mode.read(params), 'live');
  assert.equal(EVAL_BENCH_TAB.read(params), 'scorecard');
  openEvalsResults(values, 'eval');
  assert.deepEqual(EVAL_BENCH_COMPARE.read(params), []);
  // The open scorecard has parameters of its own, and is left with its tab.
  EVAL_SCORECARD_VIEW.arm.write(params, '["fix-bug","with","pi","","local/m1"]');
  EVAL_SCORECARD_VIEW.compare.write(params, ['r1', 'r2']);
  assert.equal(validViewRoute(`#evals?${params}`), true);
  assert.deepEqual(EVAL_BENCH_COMPARE.read(params), []);
  openEvalsResults(values, 'live');
  assert.equal(EVAL_SCORECARD_VIEW.arm.read(params), '');
  assert.deepEqual(EVAL_SCORECARD_VIEW.compare.read(params), []);
});
