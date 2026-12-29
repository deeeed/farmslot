import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { validateRecordedEvidencePackage } from '@farmslot/adapter-sdk/evidence';
import {
  deriveRunLifecycleView,
  HUMAN_GATE_DECISION_TYPE,
  reasonWithoutRemedy,
  type RecipeClaimEvidence,
  type RecipeVisualJudgmentReceipt,
  recordedEvidenceClosureIdentity,
  type RecordedEvidencePackageInput,
  type RecordedEvidenceState,
  reviewedVisualFiles,
} from '@farmslot/protocol';

import { writeAcceptanceVisualPackage } from './acceptance-package.test-support.js';
import {
  assessRecordedAcceptance,
  describeUnsatisfiedClaimVerdictPolicy,
} from './acceptance-proof.js';
import { runScreenshotProof, UNSUPPORTED_REASON } from './screenshot-proof.test-support.js';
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

type ScreenshotProof = Awaited<ReturnType<typeof runScreenshotProof>>;

function assessProof(
  { input, claims }: ScreenshotProof,
  receipts: RecipeVisualJudgmentReceipt[] = [],
) {
  return assessRecordedAcceptance({
    run: { ...makeRun({ status: 'blocked' }), visualJudgmentReceipts: receipts },
    acceptance: {
      criteria: claims.criteria.map(({ id, text, proofMode }) => ({ id, text, proofMode })),
      ledger: claims,
      issues: [],
    },
    inputs: [input],
    visualJudgmentReceiptIds: receipts.map(({ id }) => id),
  });
}

const personReceipt = (
  { input, claims }: ScreenshotProof,
  reviewedFiles?: RecipeVisualJudgmentReceipt['reviewedFiles'],
): RecipeVisualJudgmentReceipt => ({
  id: 'review-1',
  runId: 'run-1',
  claimId: 'AC-1',
  recipeRunId: claims.recipeRunId,
  closureIdentity: recordedEvidenceClosureIdentity(input),
  snapshotIdentity: 'captured',
  verdict: 'confirmed',
  moments: claims.criteria[0]!.moments,
  approver: { principalId: 'person', credentialId: 'credential', displayName: 'Reviewer' },
  judgedAt: '2026-12-29T00:00:00Z',
  ...(reviewedFiles ? { reviewedFiles } : {}),
});

const claimVerdictMessages = (reasons: ReturnType<typeof assessProof>['reasons']) =>
  reasons.map(({ code, evidencePolicy, message }) => [code, evidencePolicy, message]);

test('a screenshot-backed visual claim publishes after review on a target that cannot record', async (t) => {
  const proof = await runScreenshotProof(t, { unsupportedReason: UNSUPPORTED_REASON });
  assert.equal(proof.result.status, 'pass');
  assert.deepEqual(proof.claims.recording, {
    status: 'not-required',
    reason: UNSUPPORTED_REASON,
    segments: [],
  });
  const [claim] = proof.claims.criteria;
  assert.deepEqual(
    [claim?.proofMode, claim?.verdict, claim?.evidence, claim?.moments],
    ['visual', 'awaiting-review', ['market.png'], []],
  );
  const validation = validateRecordedEvidencePackage(proof.input);
  assert.equal(validation.status, 'valid', JSON.stringify(validation.findings));

  // The screenshot makes the claim reviewable. It never proves it.
  assert.deepEqual(claimVerdictMessages(assessProof(proof).reasons), [
    [
      'evidence-policy-unsatisfied',
      'claim-verdict',
      '1 visual claim awaiting human or vision review (AC-1).',
    ],
  ]);

  const files = reviewedVisualFiles(proof.input, 'AC-1');
  assert.deepEqual(
    files.map((file) => file.path),
    ['market.png'],
  );
  const reviewed = assessProof(proof, [personReceipt(proof, files)]);
  assert.deepEqual(reviewed.reasons, []);
  assert.equal(reviewed.acceptance.ledger?.criteria[0]?.verdict, 'proven');

  // The package cannot swap the file under review, or carry its own confirmation of it.
  const swapped = structuredClone(proof.input);
  swapped.claims!.criteria[0]!.evidence = ['summary.json'];
  const judged = structuredClone(proof.input);
  judged.claims!.judgments = [
    {
      claimId: 'AC-1',
      recipeRunId: proof.claims.recipeRunId,
      verdict: 'confirmed',
      moments: [],
      actor: 'worker',
      reason: 'Looks right.',
      judgedAt: '2026-12-29T00:00:00Z',
    },
  ];
  judged.claims!.criteria[0]!.verdict = 'proven';
  for (const [forged, message] of [
    [swapped, /Stored evidence files differ/u],
    [judged, /does not bind these retained moments/u],
  ] as const) {
    const result = validateRecordedEvidencePackage(forged);
    assert.equal(result.status, 'invalid');
    assert.match(JSON.stringify(result.findings), message);
  }

  // A receipt that names no media promotes nothing.
  for (const reviewedFiles of [undefined, []]) {
    const blind = assessProof(proof, [personReceipt(proof, reviewedFiles)]);
    assert.equal(blind.acceptance.ledger?.criteria[0]?.verdict, 'awaiting-review');
    assert.notDeepEqual(blind.reasons, []);
  }
});

test('a state claim publishes without review on a target that cannot record', async (t) => {
  const proof = await runScreenshotProof(t, {
    unsupportedReason: UNSUPPORTED_REASON,
    proofMode: 'state',
  });
  assert.deepEqual(assessProof(proof).reasons, []);
});

test('a visual claim without a screenshot stays weak on a target that cannot record', async (t) => {
  const proof = await runScreenshotProof(t, {
    unsupportedReason: UNSUPPORTED_REASON,
    screenshot: false,
  });
  assert.equal(proof.claims.recording.status, 'not-required');
  assert.equal(proof.claims.criteria[0]?.verdict, 'weak');
  assert.equal(validateRecordedEvidencePackage(proof.input).status, 'valid');
  assert.deepEqual(claimVerdictMessages(assessProof(proof).reasons), [
    ['evidence-policy-unsatisfied', 'claim-verdict', '1 recorded claim has weak evidence (AC-1).'],
  ]);
});

test('recording turned off on a recordable target stays weak and blocked despite a screenshot', async (t) => {
  const proof = await runScreenshotProof(t, {});
  assert.equal(proof.claims.recording.status, 'explicit-off');
  assert.ok(proof.input.artifactDigests['market.png']);
  assert.equal(proof.claims.criteria[0]?.verdict, 'weak');
  assert.equal(validateRecordedEvidencePackage(proof.input).status, 'valid');
  // Relabelling the ledger does not make the target unsupported: the run's inputs say otherwise.
  const relabelled = structuredClone(proof.input);
  relabelled.claims!.recording.status = 'not-required';
  Object.assign(relabelled.claims!.criteria[0]!, {
    verdict: 'awaiting-review',
    evidence: ['market.png'],
  });
  assert.equal(validateRecordedEvidencePackage(relabelled).status, 'invalid');
  assert.deepEqual(claimVerdictMessages(assessProof(proof).reasons), [
    [
      'evidence-policy-unsatisfied',
      'claim-verdict',
      '1 recorded claim has weak evidence (AC-1); video recording was turned off (explicit-off).',
    ],
  ]);
});
