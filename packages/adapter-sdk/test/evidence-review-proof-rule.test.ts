// The review model plans a saved package under the proof rule its run was recorded with.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  digestRecipeDocument,
  type RecipeClaimEvidence,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';

import { createEvidenceReviewModel } from '../src/evidence-review-model.js';

const press = { action: 'ui.press', test_id: 'open', intent: 'Open the row.' };
const check = {
  action: 'ui.wait_for',
  test_id: 'row',
  proves: ['AC-1'],
  intent: 'The row shows.',
};

/** A UI check that ran before the only input, or after a navigation in `anchored` packages. */
function savedPackage(version: 2 | 3 | undefined, anchored: boolean): RecordedEvidencePackageInput {
  const recipeRunId = 'saved';
  const steps = [
    ...(anchored
      ? [{ id: 'open', action: 'ui.navigate', target: 'home', intent: 'Open the page.' }]
      : []),
    { id: 'ac1', ...check },
    { id: 'press', ...press },
  ];
  const nodes = Object.fromEntries([
    ...steps.map(({ id, ...node }, index) => [
      id,
      { ...node, next: steps[index + 1]?.id ?? 'done' },
    ]),
    ['done', { action: 'end', status: 'pass' }],
  ]);
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    title: 'Saved proof',
    proofTargets: [{ id: 'AC-1', claim: 'The row shows.', proofMode: 'state' }],
    workflow: { entry: steps[0]!.id, nodes },
  };
  const digest = digestRecipeDocument(recipe);
  const invocation = {
    version: 1,
    ...(version ? { proofInferenceVersion: version } : {}),
    recipeRunId,
    recipeDigest: digest,
    startedAt: '2026-01-01T00:00:00Z',
    params: {},
    redactedPaths: [],
  };
  const trace = [...steps, { id: 'done', action: 'end', status: 'pass' }].map(
    ({ id, ...node }) => ({ nodeId: id, ok: true, output: {}, ...node }),
  );
  const proven = version === 3;
  const claim: RecipeClaimEvidence = {
    id: 'AC-1',
    kind: 'acceptance',
    text: 'The row shows.',
    proofMode: 'state',
    verdict: proven ? 'proven' : 'missing',
    recipeNodes: ['ac1'],
    assertionIndices: proven ? [1] : [],
    evidence: [],
    timing: 'outside-recording',
    moments: [],
    ...(proven ? {} : { note: 'A required executed expectation is missing.' }),
  };
  return {
    recipe,
    invocation,
    recipeRunId,
    trace,
    manifest: { version: 1, artifacts: [] },
    artifactDigests: {},
    timelines: {},
    recipeResolution: {
      schema_version: 1,
      root: { ref: '$root', digest },
      dependencies: [],
      edges: [],
    },
    resolvedRecipes: {},
    summary: {
      recipeRunId,
      invocationDigest: digestRecipeDocument(invocation),
      status: 'pass',
      total: trace.length,
      passed: trace.length,
      failed: 0,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
    },
    claims: {
      schemaVersion: 2,
      recipeRunId,
      criteria: [claim],
      recording: { status: 'not-required', segments: [] },
    },
  };
}

for (const [version, anchored, verdict] of [
  [undefined, false, 'missing'],
  [2, false, 'missing'],
  [2, true, 'missing'],
  [3, true, 'proven'],
] as const)
  test(`review opens a ${version ? `v${version}` : 'versionless'} package whose check ran ${
    anchored ? 'after navigation' : 'before its only input'
  }`, () => {
    const model = createEvidenceReviewModel({ package: savedPackage(version, anchored) });
    assert.equal(model.packageStatus?.status, 'Valid', JSON.stringify(model.packageStatus));
    assert.equal(model.claims[0]?.status?.verdict, verdict);
  });
