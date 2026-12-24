import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type {
  RecipeClaimEvidence,
  RecipeClaimLedger,
  RecipeClaimVerdict,
  RecipeEvidenceClass,
} from '@farmslot/protocol';

import { syncTaskAcceptanceLedger } from '../src/core/task-acceptance.js';

// Real retained case packages on disk, synced exactly as the runner does after each
// complete execution. Names are synthetic.

const CRITERIA = [
  'The banner appears after the first tap.',
  'The banner appears again after a second tap.',
  'The banner fits inside every layout.',
];

type Cause = 'subject' | 'harness' | 'environment';

interface CaseSpec {
  /** Criterion id → engine verdict; ids left out are not addressed by this case. */
  verdicts: Record<string, RecipeClaimVerdict>;
  status?: 'pass' | 'fail';
  /** Cause of every failed proving assertion. */
  cause?: Cause;
  /** Run-level cause counts, for a case that stopped before its proving assertion. */
  runCause?: Cause;
  /** Cases of one recipe and parameters are attempts of one case. */
  recipe?: string;
  evidenceClass?: RecipeEvidenceClass;
}

function createTask(t: test.TestContext, flow = 'qa'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-cases-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'inputs'));
  fs.mkdirSync(path.join(root, 'artifacts', 'recipe-runs'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'inputs', 'handoff.json'),
    JSON.stringify({ attemptId: 'attempt-1', flow, task: { acceptanceCriteria: CRITERIA } }),
  );
  return root;
}

/** Write one case package and sync it into the task ledger; returns whether the pointer moved. */
function runCase(taskDir: string, name: string, spec: CaseSpec): boolean {
  const dir = path.join(taskDir, 'artifacts', 'recipe-runs', name);
  fs.mkdirSync(dir, { recursive: true });
  const status = spec.status ?? (Object.values(spec.verdicts).includes('failed') ? 'fail' : 'pass');
  const entries = CRITERIA.map((_, index) => {
    const verdict = spec.verdicts[`AC-${index + 1}`];
    return verdict === 'failed'
      ? { nodeId: `prove-${index}`, ok: false, cause_class: spec.cause ?? 'subject' }
      : { nodeId: `prove-${index}`, ok: true };
  });
  const counts = { subject: 0, harness: 0, environment: 0, unknown: 0 };
  if (spec.runCause) counts[spec.runCause] = 1;
  else if (status === 'fail') counts[spec.cause ?? 'subject'] = 1;
  fs.writeFileSync(path.join(dir, 'trace.json'), JSON.stringify({ metadata: {}, entries }));
  fs.writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({ recipeRunId: name, status, cause_counts: counts }),
  );
  fs.writeFileSync(
    path.join(dir, 'recipe-invocation.json'),
    JSON.stringify({ recipeDigest: `sha256:${spec.recipe ?? name}`, params: {} }),
  );
  const claims: RecipeClaimLedger = {
    schemaVersion: 2,
    recipeRunId: name,
    recording: { status: 'not-required', segments: [] },
    criteria: CRITERIA.map((text, index) => {
      const id = `AC-${index + 1}`;
      const verdict = spec.verdicts[id];
      return {
        id,
        text,
        kind: 'acceptance',
        proofMode: 'state',
        verdict: verdict ?? 'missing',
        ...(spec.evidenceClass ? { evidenceClass: spec.evidenceClass } : {}),
        recipeNodes: verdict ? [`prove-${index}`] : [],
        assertionIndices: verdict && verdict !== 'missing' ? [index] : [],
        evidence: [],
        moments: [],
      };
    }),
  };
  fs.writeFileSync(path.join(dir, 'acceptance-status.json'), JSON.stringify(claims));
  return syncTaskAcceptanceLedger(taskDir, {
    status,
    claims,
    claimsPath: path.join(dir, 'acceptance-status.json'),
    tracePath: path.join(dir, 'trace.json'),
  });
}

type TaskLedger = RecipeClaimLedger & {
  criteria: Array<RecipeClaimEvidence & { recipeRunId?: string }>;
};

function ledger(taskDir: string): TaskLedger {
  return JSON.parse(
    fs.readFileSync(path.join(taskDir, 'artifacts', 'acceptance-status.json'), 'utf8'),
  ) as TaskLedger;
}

function row(taskDir: string, id: string) {
  const found = ledger(taskDir).criteria.find((entry) => entry.id === id);
  assert.ok(found, `${id} has a row`);
  return found;
}

function verdicts(taskDir: string): string[] {
  return ledger(taskDir).criteria.map((entry) => `${entry.id}:${entry.verdict}`);
}

test('a failed case blocks its criterion in either order', async (t) => {
  for (const order of [
    ['passing', 'failing'],
    ['failing', 'passing'],
  ]) {
    await t.test(order.join(' then '), (t: test.TestContext) => {
      const taskDir = createTask(t);
      for (const name of order)
        runCase(taskDir, name, { verdicts: { 'AC-2': name === 'passing' ? 'proven' : 'failed' } });
      const entry = row(taskDir, 'AC-2');
      assert.equal(entry.verdict, 'failed');
      assert.equal(entry.recipeRunId, 'failing');
      // Both cases stay bound to the row for review.
      assert.deepEqual(entry.evidence.filter((file) => file.endsWith('trace.json')).sort(), [
        'artifacts/recipe-runs/failing/trace.json',
        'artifacts/recipe-runs/passing/trace.json',
      ]);
      assert.match(
        entry.note ?? '',
        /^product failure in artifacts\/recipe-runs\/failing \(failed: prove-1\)\./,
      );
      assert.match(entry.note ?? '', /proven in artifacts\/recipe-runs\/passing/);
    });
  }
});

test('a failed case transfers without becoming the selected attempt', (t) => {
  const taskDir = createTask(t);
  assert.equal(runCase(taskDir, 'failing', { verdicts: { 'AC-1': 'failed' } }), false);
  assert.equal(row(taskDir, 'AC-1').verdict, 'failed');
  assert.equal(
    fs.existsSync(path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json')),
    false,
  );
});

test('outside QA a failed execution leaves the ledger alone', (t) => {
  const taskDir = createTask(t, 'fix-bug');
  runCase(taskDir, 'passing', { verdicts: { 'AC-1': 'proven' } });
  runCase(taskDir, 'failing', { verdicts: { 'AC-1': 'failed' } });
  assert.equal(row(taskDir, 'AC-1').verdict, 'proven');
  assert.equal(ledger(taskDir).recipeRunId, 'passing');
});

test('product failure, infrastructure error and incomplete proof stay distinct', (t) => {
  const taskDir = createTask(t);
  runCase(taskDir, 'product', { verdicts: { 'AC-1': 'failed' }, cause: 'subject' });
  runCase(taskDir, 'infra', { verdicts: { 'AC-2': 'failed' }, cause: 'environment' });
  runCase(taskDir, 'stopped', { verdicts: { 'AC-3': 'missing' }, status: 'pass' });
  assert.match(
    row(taskDir, 'AC-1').note ?? '',
    /^product failure in .*product \(failed: prove-0\)\.$/,
  );
  assert.match(
    row(taskDir, 'AC-2').note ?? '',
    /^infrastructure error in .*infra \(failed: prove-1\)\.$/,
  );
  assert.match(row(taskDir, 'AC-3').note ?? '', /incomplete proof in .*stopped\.$/);
  // An infrastructure error never passes: the engine verdict stands.
  assert.deepEqual(verdicts(taskDir), ['AC-1:failed', 'AC-2:failed', 'AC-3:missing']);

  // A case that stopped on a harness error before proving is an infrastructure error.
  runCase(taskDir, 'crashed', {
    verdicts: { 'AC-3': 'missing' },
    status: 'fail',
    runCause: 'harness',
  });
  assert.match(row(taskDir, 'AC-3').note ?? '', /infrastructure error in .*crashed\./);
});

test('the worst case outcome wins: product over infrastructure over incomplete over proven', (t) => {
  const taskDir = createTask(t);
  runCase(taskDir, 'proven', { verdicts: { 'AC-1': 'proven' } });
  runCase(taskDir, 'weak', { verdicts: { 'AC-1': 'weak' }, status: 'pass' });
  assert.equal(row(taskDir, 'AC-1').verdict, 'weak');
  runCase(taskDir, 'infra', { verdicts: { 'AC-1': 'failed' }, cause: 'harness' });
  assert.match(
    row(taskDir, 'AC-1').note ?? '',
    /^infrastructure error in .*infra \(failed: prove-0\)\./,
  );
  runCase(taskDir, 'product', { verdicts: { 'AC-1': 'failed' } });
  runCase(taskDir, 'proven-again', { verdicts: { 'AC-1': 'proven' } });
  const entry = row(taskDir, 'AC-1');
  assert.equal(entry.recipeRunId, 'product');
  assert.match(entry.note ?? '', /^product failure in .*product \(failed: prove-0\)\./);
  assert.equal(entry.evidence.filter((file) => file.endsWith('trace.json')).length, 5);
});

test('a rerun of the same case supersedes its earlier attempt', (t) => {
  const taskDir = createTask(t);
  runCase(taskDir, 'other-case', { verdicts: { 'AC-2': 'proven' } });
  runCase(taskDir, 'attempt-1', { verdicts: { 'AC-2': 'failed' }, recipe: 'case-a' });
  assert.equal(row(taskDir, 'AC-2').verdict, 'failed');
  runCase(taskDir, 'attempt-2', { verdicts: { 'AC-2': 'proven' }, recipe: 'case-a' });
  const entry = row(taskDir, 'AC-2');
  assert.equal(entry.verdict, 'proven');
  assert.equal(entry.note, undefined);
  assert.ok(!entry.evidence.some((file) => file.includes('attempt-1')));
});

test('an infrastructure failure outranks a later stopped case', (t) => {
  const taskDir = createTask(t);
  runCase(taskDir, 'broken', { verdicts: { 'AC-1': 'failed' }, cause: 'harness' });
  runCase(taskDir, 'stopped', {
    verdicts: { 'AC-1': 'missing' },
    status: 'fail',
    runCause: 'harness',
  });
  const entry = row(taskDir, 'AC-1');
  assert.equal(entry.verdict, 'failed');
  assert.match(entry.note ?? '', /^infrastructure error in .*broken \(failed: prove-0\)\./);
});

test('several cases aggregate per criterion', (t) => {
  const taskDir = createTask(t);
  runCase(taskDir, 'smoke', { verdicts: { 'AC-1': 'proven' } });
  runCase(taskDir, 'first-tap', { verdicts: { 'AC-1': 'proven' } });
  runCase(taskDir, 'second-tap-later', { verdicts: { 'AC-2': 'proven' } });
  runCase(taskDir, 'layout-wide', { verdicts: { 'AC-3': 'failed' } });
  runCase(taskDir, 'layout-narrow', { verdicts: { 'AC-3': 'failed' } });
  runCase(taskDir, 'second-tap-quick', { verdicts: { 'AC-2': 'failed' } });
  assert.deepEqual(verdicts(taskDir), ['AC-1:proven', 'AC-2:failed', 'AC-3:failed']);
  assert.equal(row(taskDir, 'AC-1').note, undefined);
  assert.match(
    row(taskDir, 'AC-3').note ?? '',
    /Cases: product failure in .*layout-(wide|narrow) \(failed: prove-2\); product failure in .*layout-(wide|narrow) \(failed: prove-2\)\./,
  );
});

test('a criterion takes the weakest evidence class of its cases until that case is superseded', (t) => {
  const taskDir = createTask(t);
  const prove = (name: string, evidenceClass?: RecipeEvidenceClass, recipe = name) =>
    runCase(taskDir, name, { verdicts: { 'AC-1': 'proven' }, evidenceClass, recipe });
  prove('suite', 'tests_only');
  prove('live', 'observed_behavior');
  assert.equal(row(taskDir, 'AC-1').verdict, 'proven');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'tests_only');
  // The same case rerun on the UI replaces the test-only attempt.
  prove('suite-rerun', 'observed_behavior', 'suite');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'observed_behavior');
  // A case recorded before evidence classes never reads as observed, and hides no weaker class.
  prove('older');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, undefined);
  prove('probe', 'controlled_probe');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'controlled_probe');
});

/** Sync a repair whose own run left AC-1 missing, so the engine kept AC-1 from `original`. */
function runRepair(taskDir: string, original: string): void {
  const runs = path.join(taskDir, 'artifacts', 'recipe-runs');
  const repair = path.join(runs, 'repair');
  const kept = path.join(repair, 'comparison-dependencies', original);
  fs.cpSync(path.join(runs, original), kept, { recursive: true });
  const read = (dir: string) =>
    JSON.parse(
      fs.readFileSync(path.join(dir, 'acceptance-status.json'), 'utf8'),
    ) as RecipeClaimLedger;
  const retained = read(kept).criteria.find(({ id }) => id === 'AC-1')!;
  const claims: RecipeClaimLedger = {
    ...read(kept),
    recipeRunId: 'repair',
    criteria: read(kept).criteria.map((claim) => ({
      ...claim,
      verdict: 'missing',
      evidenceClass: 'unverified',
      recipeNodes: [],
      assertionIndices: [],
    })),
  };
  const files = {
    'acceptance-status.json': claims,
    'trace.json': { metadata: {}, entries: [] },
    'summary.json': { recipeRunId: 'repair', status: 'pass' },
    'recipe-invocation.json': { recipeDigest: 'sha256:repair', params: {} },
    'repair-selection.json': {
      claims: claims.criteria.map(({ id }) =>
        id === 'AC-1'
          ? { claimId: id, source: 'retained', recipeRunId: original }
          : { claimId: id, source: 'fresh' },
      ),
    },
  };
  for (const [file, content] of Object.entries(files))
    fs.writeFileSync(path.join(repair, file), JSON.stringify(content));
  syncTaskAcceptanceLedger(taskDir, {
    status: 'pass',
    claims,
    selectedClaims: claims.criteria.map((claim) =>
      claim.id === 'AC-1' ? { ...retained, retainedFrom: original } : claim,
    ),
    claimsPath: path.join(repair, 'acceptance-status.json'),
    tracePath: path.join(repair, 'trace.json'),
  });
}

test('a repair recovers its retained class once a weaker case is superseded', (t) => {
  const taskDir = createTask(t);
  const prove = (name: string, evidenceClass: RecipeEvidenceClass, recipe = name) =>
    runCase(taskDir, name, { verdicts: { 'AC-1': 'proven' }, evidenceClass, recipe });
  prove('suite', 'tests_only');
  prove('original', 'observed_behavior', 'live');
  runRepair(taskDir, 'original');
  assert.equal(row(taskDir, 'AC-1').retainedFrom, 'original');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'tests_only');
  prove('suite-rerun', 'observed_behavior', 'suite');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'observed_behavior');
});

test('test evidence a repair retained still counts after other cases become representative', (t) => {
  const taskDir = createTask(t);
  const prove = (name: string, evidenceClass: RecipeEvidenceClass, recipe = name) =>
    runCase(taskDir, name, { verdicts: { 'AC-1': 'proven' }, evidenceClass, recipe });
  prove('original', 'tests_only', 'suite');
  runRepair(taskDir, 'original');
  // The original's own case is superseded, so only the repair still holds its test evidence.
  prove('suite-rerun', 'observed_behavior', 'suite');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'tests_only');
  prove('live', 'observed_behavior');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'tests_only');
  prove('live-too', 'observed_behavior');
  assert.equal(row(taskDir, 'AC-1').evidenceClass, 'tests_only');
});
