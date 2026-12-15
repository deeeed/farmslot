import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FlowType } from '@farmslot/protocol';

import { makeRun } from '../../run-engine/test-fixtures.js';

import { assertDuplicateRunAllowed } from './create-types.js';

const PROJECT = 'example-farm';
const PR_REF = 'owner/repo#42';

function activeRun(flowType: FlowType, overrides: Parameters<typeof makeRun>[0] = {}) {
  return makeRun({
    project: PROJECT,
    ticketOrPr: PR_REF,
    flowType,
    lane: 'production',
    status: 'monitoring',
    ...overrides,
  });
}

test('allows concurrent review-pr and qa runs on the same PR in either order', () => {
  assert.doesNotThrow(() =>
    assertDuplicateRunAllowed(
      { project: PROJECT, ticketOrPr: PR_REF, flowType: 'qa', lane: 'production' },
      [activeRun('review-pr', { id: 'review-run-1' })],
    ),
  );
  assert.doesNotThrow(() =>
    assertDuplicateRunAllowed(
      { project: PROJECT, ticketOrPr: PR_REF, flowType: 'review-pr', lane: 'production' },
      [activeRun('qa', { id: 'qa-run-1' })],
    ),
  );
});

test('still rejects same-flow duplicates for review-pr and qa', () => {
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        { project: PROJECT, ticketOrPr: PR_REF, flowType: 'review-pr', lane: 'production' },
        [activeRun('qa', { id: 'qa-run-1' }), activeRun('review-pr', { id: 'review-run-1' })],
      ),
    /Active run already exists for owner\/repo#42: review-r/,
  );
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        { project: PROJECT, ticketOrPr: PR_REF, flowType: 'qa', lane: 'production' },
        [activeRun('review-pr', { id: 'review-run-1' }), activeRun('qa', { id: 'qa-run-1' })],
      ),
    /Active run already exists for owner\/repo#42: qa-run-1/,
  );
});

test('still rejects any overlap involving mutating flows', () => {
  const blockedPairs: Array<[FlowType, FlowType]> = [
    ['dev', 'qa'],
    ['qa', 'dev'],
    ['dev', 'review-pr'],
    ['review-pr', 'dev'],
    ['fix-bug', 'qa'],
    ['qa', 'fix-bug'],
    ['fix-bug', 'review-pr'],
    ['review-pr', 'fix-bug'],
    ['pr-complete', 'qa'],
    ['qa', 'pr-complete'],
    ['pr-complete', 'review-pr'],
    ['review-pr', 'pr-complete'],
    ['update-branch', 'qa'],
    ['qa', 'update-branch'],
    ['update-branch', 'review-pr'],
    ['review-pr', 'update-branch'],
    ['dev', 'dev'],
  ];
  for (const [existingFlow, incomingFlow] of blockedPairs) {
    assert.throws(
      () =>
        assertDuplicateRunAllowed(
          { project: PROJECT, ticketOrPr: PR_REF, flowType: incomingFlow, lane: 'production' },
          [activeRun(existingFlow, { id: `${existingFlow}-1` })],
        ),
      /Active run already exists/,
      `expected ${incomingFlow} to be blocked by active ${existingFlow}`,
    );
  }
});

test('comparison lane rules stay intact alongside a concurrent read-only flow', () => {
  const productionReview = activeRun('review-pr', {
    id: 'review-source',
    familyId: 'review-source',
    lane: 'production',
    variant: null,
  });
  const productionQa = activeRun('qa', {
    id: 'qa-sibling',
    familyId: 'qa-sibling',
    lane: 'production',
    variant: null,
  });

  // Comparison review-pr against its production review-pr source is allowed even while QA runs.
  assert.doesNotThrow(() =>
    assertDuplicateRunAllowed(
      {
        project: PROJECT,
        ticketOrPr: PR_REF,
        flowType: 'review-pr',
        lane: 'comparison',
        familyId: 'review-source',
        parentRunId: 'review-source',
        variant: 'alt-model',
      },
      [productionQa, productionReview],
    ),
  );

  // Missing familyId is still rejected against a competing same-flow run.
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        {
          project: PROJECT,
          ticketOrPr: PR_REF,
          flowType: 'review-pr',
          lane: 'comparison',
          familyId: undefined,
          variant: 'alt-model',
        },
        [productionQa, productionReview],
      ),
    /require an explicit familyId/,
  );

  // Variant collision within the same comparison family is still rejected.
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        {
          project: PROJECT,
          ticketOrPr: PR_REF,
          flowType: 'review-pr',
          lane: 'comparison',
          familyId: 'review-source',
          variant: 'alt-model',
        },
        [
          productionQa,
          activeRun('review-pr', {
            id: 'review-cmp-1',
            familyId: 'review-source',
            lane: 'comparison',
            variant: 'alt-model',
          }),
        ],
      ),
    /Comparison duplicate blocked/,
  );

  // An active comparison QA still enforces familyId and variant rules on an incoming comparison review-pr.
  const comparisonQa = activeRun('qa', {
    id: 'qa-cmp-1',
    familyId: 'qa-family',
    lane: 'comparison',
    variant: 'alt-model',
  });
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        {
          project: PROJECT,
          ticketOrPr: PR_REF,
          flowType: 'review-pr',
          lane: 'comparison',
          familyId: undefined,
          variant: 'alt-model',
        },
        [comparisonQa],
      ),
    /require an explicit familyId/,
  );
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        {
          project: PROJECT,
          ticketOrPr: PR_REF,
          flowType: 'review-pr',
          lane: 'comparison',
          familyId: 'qa-family',
          variant: 'alt-model',
        },
        [comparisonQa],
      ),
    /Comparison duplicate blocked/,
  );
});

test('matches GitHub PR refs case-insensitively so casing cannot bypass duplicate guards', () => {
  assert.throws(
    () =>
      assertDuplicateRunAllowed(
        {
          project: PROJECT,
          ticketOrPr: 'Owner/Repo#42',
          flowType: 'review-pr',
          lane: 'production',
        },
        [activeRun('review-pr', { id: 'review-run-1', ticketOrPr: 'owner/repo#42' })],
      ),
    /Active run already exists/,
  );
  assert.doesNotThrow(() =>
    assertDuplicateRunAllowed(
      { project: PROJECT, ticketOrPr: 'Owner/Repo#42', flowType: 'qa', lane: 'production' },
      [activeRun('review-pr', { id: 'review-run-1', ticketOrPr: 'owner/repo#42' })],
    ),
  );
});

test('warm QA retries survive consecutive failures but never displace a live run', () => {
  const params = {
    flowType: 'qa' as const,
    project: PROJECT,
    ticketOrPr: PR_REF,
    priorQaRunId: 'second',
    qaMode: 'warm' as const,
  };
  const history = [
    activeRun('qa', { id: 'first', status: 'failed' }),
    activeRun('qa', { id: 'second', status: 'blocked' }),
  ];
  assert.doesNotThrow(() => assertDuplicateRunAllowed(params, history));
  assert.throws(
    () => assertDuplicateRunAllowed({ ...params, priorQaRunId: undefined }, history),
    /Active run/,
  );
  for (const active of [
    activeRun('qa'),
    activeRun('dev', { status: 'failed' }),
    activeRun('qa', { status: 'blocked', steps: [{ name: 'dispatch', status: 'running' }] }),
  ])
    assert.throws(() => assertDuplicateRunAllowed(params, [...history, active]), /Active run/);
});
