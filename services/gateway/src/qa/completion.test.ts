import assert from 'node:assert/strict';
import test from 'node:test';

import {
  digestRecipeDocument,
  type QaResult,
  type RecipeResolutionDocument,
  type Run,
} from '@farmslot/protocol';

import { provedQaCases } from './carried-forward.js';
import {
  parseQaResult,
  type QaPackage,
  requireSuiteCoverage,
  validateQaPackage,
  validateQaScope,
  validateQaSuite,
} from './completion.js';
import { proofTextDigest } from './prior-artifacts.js';

const startedAt = '2026-09-15T01:00:00.000Z';
const qa = {
  profile: { id: 'changes', title: 'Changed behavior', template_id: 'validation/shared' },
  inputs: { scope: 'pr' },
};
const run = {
  id: 'qa-run',
  flowType: 'qa',
  qa,
  prWork: { headSha: 'a'.repeat(40) },
} as unknown as Run;
const envelope: QaResult = {
  version: 1,
  runId: run.id,
  qa,
  source: { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) },
  suitePath: 'qa-suite',
  scope: {
    path: 'qa-scope.json',
    digest: 'sha256:' + 'a'.repeat(64),
    suiteDigest: 'sha256:' + 'b'.repeat(64),
  },
  packages: { smoke: 'qa-suite/smoke' },
  smoke: { caseId: 'smoke', proofTarget: 'behavior' },
};
function bundle(): QaPackage {
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Controller smoke',
    proofTargets: [{ id: 'behavior', claim: 'Controller returns the requested computed state' }],
    workflow: {
      entry: 'request',
      nodes: {
        request: { action: 'command', cmd: 'controller compute 2 3', next: 'check' },
        check: {
          action: 'assert_output',
          source: 'request',
          contains: '5',
          proves: ['behavior'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  const trace = [
    { nodeId: 'request', action: 'command', ok: true, output: { stdout: '5', exitCode: 0 } },
    {
      nodeId: 'check',
      action: 'assert_output',
      ok: true,
      proves: ['behavior'],
      output: { source: 'request', stream: 'stdout', assertion: { actual: '5' } },
    },
    { nodeId: 'done', action: 'end', ok: true, status: 'pass' },
  ];
  const summary = {
    status: 'pass',
    total: 3,
    passed: 3,
    failed: 0,
    cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
    startedAt,
    endedAt: '2026-09-15T01:00:01.000Z',
  };
  return redigest({
    recipe,
    trace,
    summary,
    manifest: {
      version: 1,
      runStatus: 'pass',
      artifacts: [
        { path: 'recipe.json', type: 'recipe' },
        { path: 'trace.json', type: 'trace' },
        { path: 'summary.json', type: 'summary' },
      ],
    },
    recipeResolution: {
      schema_version: 1,
      root: { ref: 'smoke', digest: digestRecipeDocument(recipe) },
      dependencies: [],
      edges: [],
    },
    resolvedRecipes: {},
    artifactPaths: [
      'recipe.json',
      'trace.json',
      'summary.json',
      'artifact-manifest.json',
      'recipe-resolution.json',
    ],
  });
}
function redigest(value: QaPackage) {
  for (const [id, node] of Object.entries((value.recipe as any).workflow.nodes) as Array<
    [string, any]
  >)
    if (node.action !== 'end') {
      node.intent = `Verify ${id} behavior.`;
      const entry = (value.trace as any[]).find((step) => step.nodeId === id);
      if (entry) entry.intent = node.intent;
    }
  (value.recipeResolution as RecipeResolutionDocument).root.digest = digestRecipeDocument(
    value.recipe,
  );
  return value;
}

test('QA result is bound to the admitted run, preset, inputs and prepared source', () => {
  assert.deepEqual(parseQaResult(envelope, run, 'a'.repeat(40)), envelope);
  for (const patch of [
    { version: 2 },
    { runId: 'old-run' },
    { qa: { ...qa, inputs: { scope: 'release' } } },
    { source: { ...envelope.source, headSha: 'c'.repeat(40) } },
    { suitePath: '../other-task' },
    { suitePath: '/tmp/old' },
    { packages: undefined },
    { packages: { smoke: '../other-task' } },
    { smoke: { caseId: '', proofTarget: 'behavior' } },
  ])
    assert.throws(
      () => parseQaResult({ ...envelope, ...patch }, run, 'a'.repeat(40)),
      /QA evidence incomplete/,
    );
  assert.throws(
    () =>
      parseQaResult(
        envelope,
        { ...run, prWork: { ...run.prWork!, headSha: 'c'.repeat(40) } },
        'a'.repeat(40),
      ),
    /admitted target/,
  );
});

test('a passing recorded controller action and behavioral assertion can prove smoke', () => {
  const value = bundle();
  assert.equal(validateQaPackage(value, startedAt, 'behavior'), digestRecipeDocument(value.recipe));
});

test('health/launch/prose without an executed assertion cannot satisfy smoke', () => {
  const value = bundle();
  const recipe = value.recipe as any;
  recipe.workflow.nodes.check = { action: 'app.status', proves: ['behavior'], next: 'done' };
  (value.trace as any[])[1] = {
    nodeId: 'check',
    action: 'app.status',
    ok: true,
    output: { healthy: true },
  };
  assert.throws(
    () => validateQaPackage(redigest(value), startedAt, 'behavior'),
    /no executed runtime assertion/,
  );
  const empty = bundle();
  (empty.recipe as any).proofTargets = [];
  delete (empty.recipe as any).workflow.nodes.check.proves;
  assert.throws(
    () => validateQaPackage(redigest(empty), startedAt),
    /no declared behavioral proof/,
  );
});

test('stale, failed, skipped, corrupted and missing-smoke packages fail closed', () => {
  const stale = bundle();
  assert.throws(() => validateQaPackage(stale, '2026-09-15T02:00:00Z', 'behavior'), /predates/);
  const failed = bundle();
  (failed.trace as any[])[1].ok = false;
  assert.throws(() => validateQaPackage(failed, startedAt), /QA evidence incomplete/);
  const skipped = bundle();
  (skipped.trace as any[]).splice(1, 1);
  Object.assign(skipped.summary as object, { total: 2, passed: 2 });
  assert.throws(() => validateQaPackage(skipped, startedAt), /no executed runtime assertion/);
  const partial = bundle();
  Object.assign(partial.summary as object, { stopAfterNode: 'check' });
  assert.throws(() => validateQaPackage(partial, startedAt), /ran partially/);
  const changed = bundle();
  (changed.recipe as any).title = 'Changed after execution';
  assert.throws(() => validateQaPackage(changed, startedAt), /digest/);
  assert.throws(
    () => validateQaPackage(bundle(), startedAt, 'not-executed'),
    /smoke proof target is absent/,
  );
  const exitOnly = bundle();
  (exitOnly.recipe as any).workflow.nodes.check.action = 'assert_exit_code';
  (exitOnly.trace as any[])[1].action = 'assert_exit_code';
  assert.throws(
    () => validateQaPackage(redigest(exitOnly), startedAt),
    /no executed runtime assertion/,
  );
});

test('runtime UI smoke needs interaction before the state assertion', () => {
  const value = bundle();
  const recipe = value.recipe as any;
  recipe.workflow.nodes.request = { action: 'app.lifecycle', next: 'check' };
  recipe.workflow.nodes.check = {
    action: 'ui.wait_for',
    selector: '#result',
    proves: ['behavior'],
    next: 'done',
  };
  (value.trace as any[])[0] = {
    nodeId: 'request',
    action: 'app.lifecycle',
    ok: true,
    output: { started: true },
  };
  (value.trace as any[])[1] = {
    nodeId: 'check',
    action: 'ui.wait_for',
    ok: true,
    output: { visible: true },
  };
  assert.throws(
    () => validateQaPackage(redigest(value), startedAt, 'behavior'),
    /no executed runtime assertion/,
  );
  recipe.workflow.nodes.request = { action: 'ui.press', selector: '#calculate', next: 'check' };
  (value.trace as any[])[0] = {
    nodeId: 'request',
    action: 'ui.press',
    ok: true,
    output: { pressed: true },
  };
  assert.doesNotThrow(() => validateQaPackage(redigest(value), startedAt, 'behavior'));
});

test('dynamic suite coverage cannot drop cases, hide nonexecution or substitute summary results', () => {
  const scope = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-scope-v1.schema.json',
    suite_id: 'changes',
    cases: [{ id: 'smoke' }, { id: 'changed-case' }],
  };
  const summaries = {
    'smoke/summary.json': bundle().summary,
    'changed/summary.json': {
      ...(bundle().summary as object),
      endedAt: '2026-09-15T01:00:02.000Z',
    },
  };
  const result = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-result-v1.schema.json',
    suite_id: 'changes',
    scope_digest: digestRecipeDocument(scope),
    totals: { declared: 2, executed: 2, not_executed: 0 },
    resolutions: [
      {
        id: 'smoke',
        kind: 'verdict',
        status: 'pass',
        summary_path: 'smoke/summary.json',
        summary_digest: digestRecipeDocument(summaries['smoke/summary.json']),
      },
      {
        id: 'changed-case',
        kind: 'verdict',
        status: 'pass',
        summary_path: 'changed/summary.json',
        summary_digest: digestRecipeDocument(summaries['changed/summary.json']),
      },
    ],
  };
  assert.doesNotThrow(() => validateQaSuite(scope, result, summaries, envelope.smoke));
  assert.throws(
    () =>
      validateQaSuite(
        scope,
        { ...result, resolutions: result.resolutions.slice(0, 1) },
        summaries,
        envelope.smoke,
      ),
    /QA evidence incomplete/,
  );
  assert.throws(
    () =>
      validateQaSuite(
        scope,
        { ...result, scope_digest: 'sha256:' + 'f'.repeat(64) },
        summaries,
        envelope.smoke,
      ),
    /scope_digest/,
  );
  const omitted = {
    ...result,
    totals: { declared: 2, executed: 1, not_executed: 1 },
    resolutions: [
      result.resolutions[0],
      {
        id: 'changed-case',
        kind: 'not_executed',
        reason_class: 'prerequisite_missing',
        detail: 'Device offline',
      },
    ],
  };
  assert.throws(
    () =>
      validateQaSuite(
        scope,
        omitted,
        { 'smoke/summary.json': summaries['smoke/summary.json'] },
        envelope.smoke,
      ),
    /unexecuted coverage/,
  );
  assert.throws(
    () =>
      validateQaSuite(
        scope,
        result,
        {
          'smoke/summary.json': { ...(bundle().summary as object), status: 'unknown' },
          'changed/summary.json': bundle().summary,
        },
        envelope.smoke,
      ),
    /QA evidence incomplete/,
  );
});

test('a case failed only by an interrupted recording blocks QA as incomplete evidence, naming its video', () => {
  const scope = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-scope-v1.schema.json',
    suite_id: 'changes',
    cases: [{ id: 'smoke' }, { id: 'changed-case' }],
  };
  const failed = {
    ...(bundle().summary as object),
    status: 'fail',
    endedAt: '2026-09-15T01:00:02.000Z',
  };
  const summaries = { 'smoke/summary.json': bundle().summary, 'changed/summary.json': failed };
  const verdict = (id: string, path: string, status: string, extra = {}) => ({
    id,
    kind: 'verdict',
    status,
    summary_path: path,
    summary_digest: digestRecipeDocument(summaries[path as keyof typeof summaries]),
    ...extra,
  });
  const incomplete = {
    evidence_incomplete: {
      reason: 'capture_interrupted',
      detail: 'CAPTURE_INTERRUPTED: the recording stream stopped after 12 frames (0.4 s): -3805.',
      evidence_path: 'videos/recipe-run.mp4',
    },
  };
  const result = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-result-v1.schema.json',
    suite_id: 'changes',
    scope_digest: digestRecipeDocument(scope),
    totals: { declared: 2, executed: 2, not_executed: 0 },
    resolutions: [
      verdict('smoke', 'smoke/summary.json', 'pass'),
      verdict('changed-case', 'changed/summary.json', 'fail', incomplete),
    ],
  };
  assert.throws(
    () => validateQaSuite(scope, result, summaries, envelope.smoke),
    /^BlockedRunError: QA evidence incomplete \(capture interrupted\): rerun those cases\. case changed-case: CAPTURE_INTERRUPTED: .* Partial video: videos\/recipe-run\.mp4$/u,
  );
  // Any other failing case keeps the generic block, so incomplete evidence never hides a failure.
  const smokeFail = { ...failed, endedAt: '2026-09-15T01:00:03.000Z' };
  const smokeFailed = { 'smoke/summary.json': smokeFail, 'changed/summary.json': failed };
  assert.throws(
    () =>
      validateQaSuite(
        scope,
        {
          ...result,
          resolutions: [
            {
              ...result.resolutions[0],
              status: 'fail',
              summary_digest: digestRecipeDocument(smokeFail),
            },
            result.resolutions[1],
          ],
        },
        smokeFailed,
        envelope.smoke,
      ),
    /QA evidence incomplete: suite has failing, unknown or unexecuted coverage/u,
  );
});

test('the incomplete-evidence block gives each video under its case package', () => {
  const resolutions = [
    { id: 'smoke', kind: 'verdict', status: 'pass' },
    {
      id: 'changed-case',
      kind: 'verdict',
      status: 'fail',
      evidence_incomplete: {
        reason: 'capture_interrupted',
        detail: 'd.',
        evidence_path: 'videos/recipe-run.mp4',
      },
    },
  ];
  assert.throws(
    () =>
      requireSuiteCoverage(resolutions, { smoke: 'cases/smoke', 'changed-case': 'cases/changed' }),
    /Partial video: cases\/changed\/videos\/recipe-run\.mp4$/u,
  );
  // A marker on anything but a failed verdict is not trusted.
  assert.throws(
    () => requireSuiteCoverage([{ ...resolutions[1], status: 'unknown' }]),
    /suite has failing, unknown or unexecuted coverage/u,
  );
});

test('QA keeps the frozen target while the skill selects its scope baseline', () => {
  assert.doesNotThrow(() =>
    parseQaResult(envelope, { ...run, qaSource: envelope.source }, envelope.source.headSha),
  );
  assert.doesNotThrow(() =>
    parseQaResult(
      envelope,
      { ...run, qaSource: { ...envelope.source, baseSha: 'c'.repeat(40) } },
      envelope.source.headSha,
    ),
  );
  assert.throws(
    () =>
      parseQaResult(
        envelope,
        { ...run, qaSource: { ...envelope.source, headSha: 'c'.repeat(40) } },
        envelope.source.headSha,
      ),
    /frozen QA target/,
  );
});

test('a composed smoke case validates its exact retained dependency and nested runtime assertion', () => {
  const value = bundle();
  const child = structuredClone(value.recipe);
  const digest = digestRecipeDocument(child);
  const artifact = `resolved-recipes/${digest.slice(7)}.recipe.json`;
  value.recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Selected library smoke',
    proofTargets: [{ id: 'behavior', claim: 'Controller returns the requested computed state' }],
    workflow: {
      entry: 'smoke',
      nodes: {
        smoke: {
          action: 'call',
          ref: 'team/smoke',
          intent: 'Run the selected controller smoke.',
          proves: ['behavior'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  value.trace = [
    { nodeId: 'smoke', action: 'call', intent: 'Run the selected controller smoke.', ok: true },
    ...(value.trace as any[]).map((entry) => ({ ...entry, nodeId: `smoke/${entry.nodeId}` })),
    { nodeId: 'done', action: 'end', ok: true, status: 'pass' },
  ];
  Object.assign(value.summary as object, { total: 5, passed: 5 });
  value.recipeResolution = {
    schema_version: 1,
    root: { ref: 'root', digest: digestRecipeDocument(value.recipe) },
    dependencies: [
      { ref: 'team/smoke', source: 'farm-library', file: 'smoke.recipe.json', digest, artifact },
    ],
    edges: [{ from: 'root', to: 'team/smoke' }],
  };
  value.resolvedRecipes = { [digest]: child };
  value.artifactPaths.push(artifact);
  assert.doesNotThrow(() => validateQaPackage(value, startedAt, 'behavior'));
  delete value.resolvedRecipes[digest];
  assert.throws(() => validateQaPackage(value, startedAt, 'behavior'), /Missing resolved recipe/);
});

test('QA binds retained change scope, reported revisions and declared suite', () => {
  const source = { ...envelope.source, kind: 'range', files: ['changed.ts'] };
  const suite = { suite_id: 'qa', cases: [{ id: 'smoke' }] };
  const result = {
    ...envelope,
    scope: {
      path: 'qa-scope.json',
      digest: digestRecipeDocument(source),
      suiteDigest: digestRecipeDocument(suite),
    },
  };
  assert.doesNotThrow(() => validateQaScope(result, source, suite));
  assert.throws(
    () => validateQaScope(result, { ...source, baseSha: 'c'.repeat(40) }, suite),
    /reported source/,
  );
  // A scope that nests its revisions under `source` does not bind them.
  const { baseSha, headSha, ...rest } = source;
  assert.throws(
    () => validateQaScope(result, { ...rest, source: { baseSha, headSha } }, suite),
    /top-level baseSha and headSha/,
  );
  assert.throws(() => validateQaScope(result, { ...source, files: [] }, suite), /scope digest/);
  assert.throws(() => validateQaScope(result, source, { ...suite, cases: [] }), /suite differs/);
});

test('proof measurements retain valid failed attempts without granting passing QA', () => {
  const value = bundle();
  assert.ok(value.summary && typeof value.summary === 'object' && !Array.isArray(value.summary));
  Object.assign(value.summary, {
    status: 'fail',
    passed: 2,
    failed: 1,
    cause_counts: { subject: 1, harness: 0, environment: 0, unknown: 0 },
  });
  assert.ok(value.manifest && typeof value.manifest === 'object' && !Array.isArray(value.manifest));
  Object.assign(value.manifest, { runStatus: 'fail' });
  assert.ok(Array.isArray(value.trace));
  Object.assign(value.trace[1], {
    ok: false,
    cause_class: 'subject',
    error: 'Observed behavior differed',
  });
  assert.throws(() => validateQaPackage(value, startedAt), /recipe did not pass/);
  assert.equal(
    validateQaPackage(value, startedAt, undefined, true),
    digestRecipeDocument(value.recipe),
  );
  assert.ok(
    value.recipeResolution &&
      typeof value.recipeResolution === 'object' &&
      !Array.isArray(value.recipeResolution),
  );
  Object.assign(value.recipeResolution, {
    root: { ref: 'smoke', digest: 'sha256:' + 'f'.repeat(64) },
  });
  assert.throws(() => validateQaPackage(value, startedAt, undefined, true), /digest/);
});

test('retained QA accepts additive priorQa only alongside a fresh complete package', async (t) => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { createRun, updateRun, deleteRun } = await import('../runs/store.js');
  const { retainRunFixture } = await import('../run-engine/test-fixtures.js');
  const { assertQaCompletion } = await import('./completion.js');
  const root = await mkdtemp(path.join(tmpdir(), 'fresh-qa-'));
  const created = createRun(
    { flowType: 'qa', project: 'qa-farm', ticketOrPr: 'example/app#42', slotId: 'slot-1' },
    { reviewQa: { flowType: 'qa', contract: { version: 1 }, qa } },
  );
  t.after(async () => {
    updateRun(created.id, { status: 'done' });
    await deleteRun(created.id);
    await rm(root, { recursive: true, force: true });
  });
  const fresh = updateRun(created.id, {
    taskFile: path.join(root, 'TASK.md'),
    qaSource: envelope.source,
    startedAt,
    status: 'completing',
  });
  const priorQa = { runId: 'previous', headSha: 'c'.repeat(40) };
  const scope = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-scope-v1.schema.json',
    suite_id: 'changes',
    cases: [{ id: 'smoke' }],
  };
  const result = {
    ...envelope,
    priorQa,
    runId: fresh.id,
    scope: {
      ...envelope.scope,
      digest: digestRecipeDocument(envelope.source),
      suiteDigest: digestRecipeDocument(scope),
    },
  };
  assert.equal(parseQaResult(result, fresh, envelope.source.headSha).runId, fresh.id);
  assert.throws(() => parseQaResult(result, fresh, priorQa.headSha), /checkout HEAD/);
  const pkg = bundle();
  const suite = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-result-v1.schema.json',
    suite_id: 'changes',
    scope_digest: result.scope.suiteDigest,
    totals: { declared: 1, executed: 1, not_executed: 0 },
    resolutions: [
      {
        id: 'smoke',
        kind: 'verdict',
        status: 'pass',
        summary_path: 'smoke/summary.json',
        summary_digest: digestRecipeDocument(pkg.summary),
      },
    ],
  };
  await writeFile(fresh.taskFile!, '# QA');
  await mkdir(path.join(root, 'artifacts/qa-suite/smoke'), { recursive: true });
  for (const [name, value] of Object.entries({
    'qa-result.json': result,
    'qa-proof.json': { priorQa },
    'qa-scope.json': result.source,
    'qa-suite/suite-scope.json': scope,
    'qa-suite/suite-result.json': suite,
    'qa-suite/smoke/recipe.json': pkg.recipe,
    'qa-suite/smoke/summary.json': pkg.summary,
    'qa-suite/smoke/trace.json': pkg.trace,
    'qa-suite/smoke/artifact-manifest.json': pkg.manifest,
    'qa-suite/smoke/recipe-resolution.json': pkg.recipeResolution,
  }))
    await writeFile(path.join(root, 'artifacts', name), JSON.stringify(value));
  await retainRunFixture(fresh);
  const checked = await assertQaCompletion(fresh, { retained: true });
  assert.equal(checked.headSha, envelope.source.headSha);
  assert.equal(checked.packages.length, 1);
  assert.equal(checked.carriedForward, undefined);
  assert.equal(checked.verdicts, undefined);
  // This proof document describes no result, so nothing here may be carried forward later.
  assert.equal(checked.proofDigest, undefined);

  const deltaScope = { ...scope, cases: [...scope.cases, { id: 'settled' }] };
  const suiteDigest = digestRecipeDocument(deltaScope);
  const settled = { id: 'settled', kind: 'not_executed', reason_class: 'carried_forward' };
  const deltaResult = {
    ...result,
    scope: { ...result.scope, suiteDigest },
    carriedForward: [carried],
  };
  const { runId: _runId, qa: _qa, ...proof } = deltaResult;
  for (const [name, value] of Object.entries({
    'qa-result.json': deltaResult,
    'qa-proof.json': proof,
    'qa-suite/suite-scope.json': deltaScope,
    'qa-suite/suite-result.json': {
      ...suite,
      scope_digest: suiteDigest,
      totals: { declared: 2, executed: 1, not_executed: 1 },
      resolutions: [...suite.resolutions, { ...settled, detail: 'Delta only edits orders' }],
    },
  }))
    await writeFile(path.join(root, 'artifacts', name), JSON.stringify(value));
  const delta = updateRun(fresh.id, { priorQa: deltaRun.priorQa });
  await retainRunFixture(delta);
  const receipt = await assertQaCompletion(delta, { retained: true });
  assert.equal(receipt.packages.length, 1);
  assert.equal(receipt.proofDigest, proofTextDigest(JSON.stringify(proof)));
  // Only the case executed here can be carried again; `settled` was proved elsewhere.
  const settledRun = structuredClone(delta);
  settledRun.status = 'done';
  settledRun.steps = settledRun.steps.map((step) =>
    step.name === 'monitor'
      ? { ...step, status: 'done', outputs: { qaEvidence: { ...receipt } } }
      : step,
  );
  assert.deepEqual(provedQaCases(settledRun, receipt.headSha, receipt.proofDigest!), [
    { caseId: 'smoke', recipeDigest: digestRecipeDocument(pkg.recipe) },
  ]);
  assert.deepEqual(provedQaCases(settledRun, receipt.headSha, carriedDigest), []);
  assert.deepEqual(receipt.carriedForward, [carried]);
  assert.equal(
    receipt.verdicts,
    'QA: 1 PASS at aaaaaaaaa; 1 CARRIED_FORWARD, not rerun: settled (proved at ccccccccc by run prior-ru)',
  );
});

const carriedSha = 'c'.repeat(40);
const carriedDigest = 'sha256:' + 'd'.repeat(64);
const deltaRun = {
  ...run,
  priorQa: {
    version: 1,
    runId: 'prior-run',
    headSha: carriedSha,
    baseSha: 'b'.repeat(40),
    proofDigest: carriedDigest,
    stagedDir: 'inputs/prior-qa',
    draftsDigest: 'sha256:' + 'e'.repeat(64),
    priorStatus: 'done',
    requestedDeltaPolicy: 'delta-only',
    delta: {
      policy: 'delta-only',
      deltaRelation: 'fast-forward',
      headSha: 'a'.repeat(40),
      carryForwardCases: [
        { caseId: 'settled', recipeDigest: 'sha256:' + '2'.repeat(64) },
        { caseId: 'smoke', recipeDigest: 'sha256:' + '1'.repeat(64) },
      ],
    },
  },
} satisfies Run;
const carried = {
  caseId: 'settled',
  verdict: 'CARRIED_FORWARD' as const,
  recipeDigest: 'sha256:' + '2'.repeat(64),
  provedAtSha: carriedSha,
  priorProofDigest: carriedDigest,
  priorRunId: 'prior-run',
};

test('a carried case parses only as CARRIED_FORWARD bound to the admitted prior proof', () => {
  const parse = (carriedForward: unknown, target: Run = deltaRun, extra: object = {}) =>
    parseQaResult({ ...envelope, ...extra, carriedForward }, target, 'a'.repeat(40));
  assert.deepEqual(parse([carried]).carriedForward, [carried]);
  for (const [value, message] of [
    [[{ ...carried, verdict: 'PASS' }], /CARRIED_FORWARD verdict/],
    [[{ ...carried, status: 'pass' }], /CARRIED_FORWARD verdict/],
    [[{ ...carried, provedAtSha: 'a'.repeat(40) }], /admitted prior run/],
    [[{ ...carried, priorProofDigest: 'sha256:' + 'f'.repeat(64) }], /admitted prior run/],
    [[{ ...carried, priorRunId: 'other' }], /admitted prior run/],
    [[{ ...carried, caseId: 'never-passed' }], /not proved by the prior run/],
    [[{ ...carried, recipeDigest: 'sha256:' + '3'.repeat(64) }], /another recipe/],
    [
      [{ ...carried, caseId: 'smoke', recipeDigest: 'sha256:' + '1'.repeat(64) }],
      /both executed and carried/,
    ],
    [[carried, carried], /twice/],
    [[], /non-empty/],
  ] as const)
    assert.throws(() => parse(value), message);
  assert.throws(() => parse([carried], run), /only an admitted delta-only/);
  const upgraded: Run = {
    ...deltaRun,
    priorQa: {
      ...deltaRun.priorQa,
      delta: { ...deltaRun.priorQa.delta, policy: 'replay-all', carryForwardCases: [] },
    },
  };
  assert.throws(() => parse([carried], upgraded), /only an admitted delta-only/);
});

test('a suite passes with a carried case only when both documents name it', () => {
  const scope = {
    $schema: 'https://farmslot.io/schemas/recipe-suite-scope-v1.schema.json',
    suite_id: 'changes',
    cases: [{ id: 'smoke' }, { id: 'settled' }],
  };
  const summaries = { 'smoke/summary.json': bundle().summary };
  const suite = (reason_class: string) => ({
    $schema: 'https://farmslot.io/schemas/recipe-suite-result-v1.schema.json',
    suite_id: 'changes',
    scope_digest: digestRecipeDocument(scope),
    totals: { declared: 2, executed: 1, not_executed: 1 },
    resolutions: [
      {
        id: 'smoke',
        kind: 'verdict',
        status: 'pass',
        summary_path: 'smoke/summary.json',
        summary_digest: digestRecipeDocument(bundle().summary),
      },
      { id: 'settled', kind: 'not_executed', reason_class, detail: 'Delta only edits orders' },
    ],
  });
  const check = (reason: string, entries?: QaResult['carriedForward']) =>
    validateQaSuite(scope, suite(reason), summaries, envelope.smoke, false, entries);
  assert.doesNotThrow(() => check('carried_forward', [carried]));
  assert.throws(() => check('carried_forward'), /without a bound prior proof/);
  assert.throws(() => check('needs_manual', [carried]), /absent from the suite result/);
  assert.throws(() => check('needs_manual'), /unexecuted coverage/);
});
