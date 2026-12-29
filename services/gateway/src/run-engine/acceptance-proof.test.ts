import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  deriveRunLifecycleView,
  HUMAN_GATE_DECISION_TYPE,
  reasonWithoutRemedy,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeClaimEvidence,
  type RecordedEvidencePackageInput,
  type RecordedEvidenceState,
} from '@farmslot/protocol';
import {
  createRecipeRunner,
  createStandardCoreAdapters,
  createStandardUiAdapters,
  readRecordedEvidencePackage,
} from '@farmslot/recipe-runner';

import { writeAcceptanceVisualPackage } from './acceptance-package.test-support.js';
import {
  assessRecordedAcceptance,
  describeUnsatisfiedClaimVerdictPolicy,
} from './acceptance-proof.js';
import { makeRun } from './test-fixtures.js';

function makeClaim(
  id: string,
  verdict: RecipeClaimEvidence['verdict'],
  proofMode: RecipeClaimEvidence['proofMode'] = 'state',
): RecipeClaimEvidence {
  return {
    id,
    text: `Criterion ${id}`,
    kind: 'acceptance',
    proofMode,
    verdict,
    recipeNodes: [],
    assertionIndices: [],
    evidence: [],
    moments: [],
  };
}

function makeEvidenceInput(
  claims: RecipeClaimEvidence[],
  recordingStatus: RecordedEvidenceState['status'] = 'complete',
  recipeRunId = 'recipe-run-1',
): RecordedEvidencePackageInput {
  return {
    summary: { status: 'pass' },
    recipeRunId,
    artifactDigests: {},
    timelines: {},
    claims: {
      schemaVersion: 2,
      recipeRunId,
      criteria: claims,
      recording: {
        status: recordingStatus,
        segments: [],
      },
    },
  };
}

test('Case A: visual and mixed awaiting-review claims with singular/plural and ID cap', () => {
  const one = [makeClaim('AC-1', 'awaiting-review', 'visual')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(one)],
      reviewed: [one],
    }),
    '1 visual claim awaiting human or vision review (AC-1).',
  );

  const three = [
    makeClaim('AC-1', 'awaiting-review', 'visual'),
    makeClaim('AC-2', 'awaiting-review', 'mixed'),
    makeClaim('AC-3', 'awaiting-review', 'visual'),
    makeClaim('AC-4', 'proven', 'state'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(three)],
      reviewed: [three],
    }),
    '3 visual claims awaiting human or vision review (AC-1, AC-2, AC-3).',
  );

  const four = [
    makeClaim('AC-1', 'awaiting-review', 'visual'),
    makeClaim('AC-2', 'awaiting-review', 'visual'),
    makeClaim('AC-3', 'awaiting-review', 'mixed'),
    makeClaim('AC-4', 'awaiting-review', 'visual'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(four)],
      reviewed: [four],
    }),
    '4 visual claims awaiting human or vision review (AC-1, AC-2, AC-3, AC-4).',
  );

  const six = [
    ...four,
    makeClaim('AC-5', 'awaiting-review', 'visual'),
    makeClaim('AC-6', 'awaiting-review', 'mixed'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(six)],
      reviewed: [six],
    }),
    '6 visual claims awaiting human or vision review (AC-1, AC-2, AC-3, AC-4, +2 more).',
  );
});

test('Case B: review claims awaiting code review with singular and plural', () => {
  const one = [makeClaim('AC-4', 'awaiting-review', 'review')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(one, 'not-required')],
      reviewed: [one],
    }),
    '1 review claim awaiting code review (AC-4).',
  );

  const two = [
    makeClaim('AC-4', 'awaiting-review', 'review'),
    makeClaim('AC-5', 'awaiting-review', 'review'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(two, 'not-required')],
      reviewed: [two],
    }),
    '2 review claims awaiting code review (AC-4, AC-5).',
  );
});

test('Case C: only recording unsatisfied reports explicit-off and non-complete statuses', () => {
  const proven = [makeClaim('AC-1', 'proven', 'state')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(proven, 'explicit-off')],
      reviewed: [proven],
    }),
    'Video recording was turned off (explicit-off); recording is required for publication.',
  );

  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(proven, 'failed')],
      reviewed: [proven],
    }),
    'Video recording is failed; complete recording is required for publication.',
  );

  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(proven, 'incomplete')],
      reviewed: [proven],
    }),
    'Video recording is incomplete; complete recording is required for publication.',
  );

  const retained = makeEvidenceInput(proven, 'explicit-off', 'recipe-run-orig');
  const fresh = makeEvidenceInput(proven, 'complete', 'recipe-run-repair');
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [fresh],
      reviewed: [proven],
      sources: () => [fresh, retained],
    }),
    'Video recording was turned off (explicit-off); recording is required for publication.',
  );
});

test('Case D: failed, missing, weak, and untestable claims are clearly named', () => {
  const oneFailed = [makeClaim('AC-1', 'failed', 'state')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(oneFailed)],
      reviewed: [oneFailed],
    }),
    '1 recorded claim failed (AC-1).',
  );

  const twoMissing = [makeClaim('AC-2', 'missing', 'state'), makeClaim('AC-3', 'missing', 'state')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(twoMissing)],
      reviewed: [twoMissing],
    }),
    '2 recorded claims missing (AC-2, AC-3).',
  );

  const failedAndMissing = [
    makeClaim('AC-1', 'failed', 'state'),
    makeClaim('AC-2', 'missing', 'state'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(failedAndMissing)],
      reviewed: [failedAndMissing],
    }),
    '1 recorded claim failed (AC-1); 1 recorded claim missing (AC-2).',
  );

  const weakClaims = [makeClaim('AC-1', 'weak', 'visual'), makeClaim('AC-2', 'weak', 'visual')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(weakClaims, 'not-required')],
      reviewed: [weakClaims],
    }),
    '2 recorded claims have weak evidence (AC-1, AC-2).',
  );

  const untestable = [makeClaim('AC-1', 'untestable', 'state')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(untestable)],
      reviewed: [untestable],
    }),
    '1 untestable claim lacks an override (AC-1).',
  );
});

test('Case E: mixed causes join cleanly with semicolons and respect satisfaction predicate', () => {
  const visualAndOff = [
    makeClaim('AC-1', 'awaiting-review', 'visual'),
    makeClaim('AC-2', 'awaiting-review', 'visual'),
    makeClaim('AC-3', 'awaiting-review', 'mixed'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(visualAndOff, 'explicit-off')],
      reviewed: [visualAndOff],
    }),
    '3 visual claims awaiting human or vision review (AC-1, AC-2, AC-3); video recording was turned off (explicit-off).',
  );

  const failedAndReview = [
    makeClaim('AC-1', 'failed', 'state'),
    makeClaim('AC-2', 'awaiting-review', 'visual'),
    makeClaim('AC-3', 'awaiting-review', 'review'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(failedAndReview, 'failed')],
      reviewed: [failedAndReview],
    }),
    '1 recorded claim failed (AC-1); 1 visual claim awaiting human or vision review (AC-2); 1 review claim awaiting code review (AC-3); video recording is failed.',
  );

  // Overridden or exempt claims are excluded by `isClaimSatisfied`.
  const withExempt = [
    makeClaim('AC-1', 'untestable', 'state'),
    makeClaim('AC-2', 'awaiting-review', 'visual'),
  ];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(withExempt)],
      reviewed: [withExempt],
      isClaimSatisfied: (_input, claim) => claim.id === 'AC-1',
    }),
    '1 visual claim awaiting human or vision review (AC-2).',
  );
});

test('Fallback returns the generic message when claims ledger is missing or no bucket matched', () => {
  const fallback = 'Recorded claim verdicts do not satisfy publication policy.';

  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [],
      reviewed: [],
    }),
    fallback,
  );

  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [{ summary: { status: 'pass' }, artifactDigests: {}, timelines: {} }],
      reviewed: [[]],
    }),
    fallback,
  );

  const proven = [makeClaim('AC-1', 'proven', 'state')];
  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(proven, 'complete')],
      reviewed: [proven],
      sources: () => [{ summary: { status: 'pass' }, artifactDigests: {}, timelines: {} }],
    }),
    fallback,
  );

  assert.equal(
    describeUnsatisfiedClaimVerdictPolicy({
      inputs: [makeEvidenceInput(proven, 'complete')],
      reviewed: [proven],
    }),
    fallback,
  );
});

test('assessRecordedAcceptance emits structured claim-verdict reason with specific copy and renders cleanly in lifecycle view', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'acceptance-proof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { input, claims } = await writeAcceptanceVisualPackage(dir, undefined, true);
  const run = makeRun({ status: 'blocked' });
  const acceptance = {
    criteria: claims.criteria.map(({ id, text, proofMode }) => ({ id, text, proofMode })),
    ledger: claims,
    issues: [],
  };

  const uncertified = assessRecordedAcceptance({
    run,
    acceptance,
    inputs: [input],
    codeReviewCertified: false,
  });
  assert.deepEqual(uncertified.reasons, [
    {
      code: 'evidence-policy-unsatisfied',
      prerequisite: 'evidence',
      evidencePolicy: 'claim-verdict',
      message:
        '1 visual claim awaiting human or vision review (AC-2); 1 review claim awaiting code review (AC-1).',
      actionId: 'hold',
    },
  ]);

  const certified = assessRecordedAcceptance({
    run,
    acceptance,
    inputs: [input],
    codeReviewCertified: true,
  });
  assert.deepEqual(certified.reasons, [
    {
      code: 'evidence-policy-unsatisfied',
      prerequisite: 'evidence',
      evidencePolicy: 'claim-verdict',
      message: '1 visual claim awaiting human or vision review (AC-2).',
      actionId: 'hold',
    },
  ]);

  // Verify the single-sentence message survives `reasonWithoutRemedy` and `deriveRunLifecycleView`.
  const reasonMessage = certified.reasons[0]!.message;
  assert.equal(reasonWithoutRemedy(reasonMessage, false), reasonMessage);
  const lifecycle = deriveRunLifecycleView({
    status: 'blocked',
    decisions: [
      {
        type: HUMAN_GATE_DECISION_TYPE,
        actions: [{ id: 'approve-publish' }],
        payload: {
          gateReadiness: {
            state: 'not-ready',
            identity: { runId: run.id, generation: 1 },
            reasons: certified.reasons,
          },
        },
      },
    ],
  });
  assert.equal(
    lifecycle.activityLabel,
    'Needs your decision: 1 visual claim awaiting human or vision review (AC-2).',
  );
});

test('a UI package from a target that cannot record satisfies publication; explicit-off does not', async (t) => {
  const unsupportedReason = 'Physical iOS video capture is not supported.';
  const press = { action: 'ui.press', intent: 'Open the market', selector: '#open', next: 'shown' };
  const shown = {
    action: 'ui.wait_for',
    intent: 'The market is shown',
    selector: '#market',
    proves: ['AC-1'],
    next: 'done',
  };
  const end = { action: 'end', status: 'pass' };
  const schema = {
    type: 'object',
    properties: { selector: { type: 'string' } },
    additionalProperties: false,
  };
  const assess = async (recording: { unsupportedReason?: string }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'acceptance-unsupported-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const runner = createRecipeRunner({
      actionManifest: {
        $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
        actions: {
          end: { description: 'Finish.', examples: [end] },
          'ui.press': { description: 'Tap the app.', schema, examples: [press] },
          'ui.wait_for': { description: 'Check the app.', schema, examples: [shown] },
        },
      },
      hud: false,
      defaultSource: { kind: 'operator', trust: 'trusted' },
      adapters: [
        ...createStandardCoreAdapters({ actions: ['end'] }),
        ...createStandardUiAdapters({
          actions: ['ui.press', 'ui.wait_for'],
          transport: { execute: async () => ({ found: true }) },
        }),
      ],
      recording,
    });
    const artifactsDir = path.join(root, 'artifacts');
    await runner.run({
      recipeDocument: {
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        title: 'Open a market',
        proofTargets: [{ id: 'AC-1', claim: 'The market opens.', proofMode: 'state' }],
        workflow: { entry: 'open', nodes: { open: press, shown, done: end } },
      },
      projectRoot: root,
      artifactsDir,
      recordVideo: 'off',
      ...(recording.unsupportedReason ? {} : { recordingReason: 'Operator turned it off.' }),
    });
    const { input } = await readRecordedEvidencePackage(artifactsDir);
    assert.ok(input.claims);
    const { reasons } = assessRecordedAcceptance({
      run: makeRun({ status: 'blocked' }),
      acceptance: {
        criteria: input.claims.criteria.map(({ id, text, proofMode }) => ({ id, text, proofMode })),
        ledger: input.claims,
        issues: [],
      },
      inputs: [input],
    });
    return { recording: input.claims.recording, reasons };
  };

  const unsupported = await assess({ unsupportedReason });
  assert.deepEqual(unsupported.recording, {
    status: 'not-required',
    reason: unsupportedReason,
    segments: [],
  });
  assert.deepEqual(unsupported.reasons, []);

  const off = await assess({});
  assert.equal(off.recording.status, 'explicit-off');
  assert.deepEqual(off.reasons, [
    {
      code: 'evidence-policy-unsatisfied',
      prerequisite: 'evidence',
      evidencePolicy: 'claim-verdict',
      message:
        'Video recording was turned off (explicit-off); recording is required for publication.',
      actionId: 'hold',
    },
  ]);
});
